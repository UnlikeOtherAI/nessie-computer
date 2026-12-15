import { stat } from 'node:fs/promises'
import { join } from 'node:path'

import type { LocalCliWithdrawReason } from '@nessie/executor-protocol'

import { readTeamCodexGrant } from './local-cli-engine-settings.js'
import { runsUnderWindowsService } from './coding-session/self-check.js'
import type { LocalInferenceHostSession } from './local-inference-host-session.js'
import type { ExecutorLocalState } from './state-store.js'
import { readLocalCliAccounts, localCliAccountsRoot, type LocalCliAccount } from './local-cli-engine-accounts.js'
import { createLocalCliEngineBackend, type LocalCliSessionGate } from './local-cli-engine-backend.js'
import { detectLocalCliEngines, type LocalCliDetection } from './local-cli-engine-detect.js'
import { connectLocalCliHost, registerLocalCliHost, type LocalCliRegistration } from './local-cli-engine-host.js'
import {
  LOCAL_CLI_SETTINGS_FILE, localCliEngineKey, parseLocalCliEngineKey, readLocalCliStatus, readLocalCliSwitchedOff,
  writeLocalCliStatus,
  type LocalCliEngineKey,
} from './local-cli-engine-settings.js'

/**
 * Keeps one `local_cli` host per installed, signed-in engine connection the
 * owner has not switched off for this team (contract §12), beside the team's
 * local-weights host. Switched off, signed out or gone, it is withdrawn from
 * Nessie with the reason. Switch and account changes apply within a second or
 * two, a sign-in or sign-out within a minute, without restarting the team.
 */
type Entry = {
  key: LocalCliEngineKey
  session?: LocalInferenceHostSession
  stopRuns?: (runIds: readonly string[]) => void
}

export type LocalCliEngineManager = {
  reconcile: (state?: ExecutorLocalState) => Promise<void>
  heartbeat: () => Promise<void>
  drain: () => Promise<void>
  resume: () => void
  isIdle: () => boolean
  stopRuns: (runIds: readonly string[]) => void
  setSessionGate: (gate: LocalCliSessionGate) => void
  stop: () => Promise<void>
}

const RETRY_UNSUPPORTED_MS = 60 * 60_000
/** How often a sign-in or sign-out, which no file announces, is noticed. */
const DETECT_MS = 60_000
const WATCH_MS = 1_500
/** Bounded backoff after a live CLI host socket is refused, instead of waiting 60 s for DETECT_MS. */
const REFUSED_RETRY_INITIAL_MS = 1_500
const REFUSED_RETRY_MAX_MS = 30_000

export const createLocalCliEngineManager = (stateDir: string, initial: ExecutorLocalState, options: {
  accountsRoot?: string
  register?: typeof registerLocalCliHost
  connect?: typeof connectLocalCliHost
  log?: (message: string) => void
  watch?: boolean
  underService?: () => Promise<boolean>
  /** What is installed and signed in; the CLIs' own status probes outside tests. */
  detect?: () => Promise<LocalCliDetection[]>
} = {}): LocalCliEngineManager => {
  const accountsRoot = options.accountsRoot ?? localCliAccountsRoot()
  const register = options.register ?? registerLocalCliHost
  const connect = options.connect ?? connectLocalCliHost
  const log = options.log ?? ((message: string) => { console.error(`[nessie-executor] ${message}`) })
  let state = initial
  let draining = false
  let gate: LocalCliSessionGate | undefined
  const entries = new Map<string, Entry>()
  /** Keys this daemon registered as available, so turning one off withdraws exactly those. */
  const offered = new Map<string, 'yes' | 'not_yet'>()
  let unsupportedAt = 0
  let checkedAt = 0
  let seeded = false
  let written = '[]'
  let fingerprint = ''
  let stopped = false
  let refusedRetryMs = REFUSED_RETRY_INITIAL_MS
  let refusedTimer: NodeJS.Timeout | null = null

  const clearRefusedTimer = (): void => {
    if (refusedTimer) clearTimeout(refusedTimer)
    refusedTimer = null
  }
  const scheduleRefusedReconcile = (): void => {
    if (stopped || refusedTimer) return
    const delayMs = Math.round(refusedRetryMs * (0.8 + Math.random() * 0.4))
    refusedRetryMs = Math.min(refusedRetryMs * 2, REFUSED_RETRY_MAX_MS)
    refusedTimer = setTimeout(() => {
      refusedTimer = null
      if (!stopped) void reconcile().catch(() => undefined)
    }, delayMs)
    refusedTimer.unref()
  }

  const close = async (name: string): Promise<void> => {
    const entry = entries.get(name)
    entries.delete(name)
    entry?.session?.loop.stop()
    await entry?.session?.stop()
  }

  const open = async (
    key: LocalCliEngineKey, account: LocalCliAccount | undefined, initialDetection?: LocalCliDetection,
  ): Promise<'yes' | 'not_yet'> => {
    // A team the Windows service runs is under the service's account, which has no sign-in of the owner's.
    if (await (options.underService ?? (() => runsUnderWindowsService({ received: process.env })))()) return 'not_yet'
    const registration: LocalCliRegistration = await register(state, key.engine, key.profileId, true)
    if (registration.kind !== 'host') {
      if (registration.kind === 'unsupported') unsupportedAt = Date.now()
      return 'not_yet'
    }
    const profile = key.engine === 'codex' && account?.engine === 'codex' ? account.id : null
    const pairing = state.executorId
    const backend = createLocalCliEngineBackend({ ...key, name: account?.name ?? null,
      ...(profile ? { teamGrant: () => readTeamCodexGrant(stateDir, pairing, profile) } : {}),
      detect: async () => (await detectLocalCliEngines({ accounts: [], accountsRoot, only: key }))[0]!,
    }, {
      sessions: { refused: (sessionId) => gate?.refused(sessionId) ?? false },
      ...(initialDetection ? { initialDetection } : {}),
    })
    const session = await connect({ stateDir, state, engine: key.engine, profileId: key.profileId,
      host: registration, backend, isPaused: () => draining })
    const name = localCliEngineKey(key)
    entries.set(name, { key, session, stopRuns: backend.stopRuns })
    void session.connected.then(() => { refusedRetryMs = REFUSED_RETRY_INITIAL_MS })
    void session.refused.then(() => {
      if (entries.get(name)?.session === session) {
        void close(name).then(() => scheduleRefusedReconcile())
      }
    })
    return 'yes'
  }

  /**
   * Every engine connection is wanted unless its owner switched it off for
   * this team, and only while its CLI is installed and signed in. Anything
   * offered earlier that is no longer wanted is withdrawn, naming why.
   */
  const apply = async (): Promise<void> => {
    const accounts = await readLocalCliAccounts(accountsRoot).catch(() => [])
    const off = await readLocalCliSwitchedOff(stateDir).catch(() => new Set<string>())
    const found = await (options.detect ?? (() => detectLocalCliEngines({ accounts, accountsRoot })))()
    const wanted = new Map<string, { key: LocalCliEngineKey; detection: LocalCliDetection }>()
    const why = new Map<string, LocalCliWithdrawReason>()
    for (const row of found) {
      const name = localCliEngineKey(row)
      const reason = off.has(name) ? 'switched_off' : !row.installed ? 'not_installed' : !row.signedIn ? 'signed_out' : null
      if (reason) why.set(name, reason)
      else wanted.set(name, { key: { engine: row.engine, profileId: row.profileId }, detection: row })
    }
    for (const name of [...offered.keys()]) {
      if (wanted.has(name)) continue
      await close(name)
      const key = parseLocalCliEngineKey(name)
      // An account removed from this computer is withdrawn as not installed: its program has no such account any more.
      await register(state, key.engine, key.profileId, why.get(name) ?? 'not_installed').catch((error: unknown) => {
        log(`${name} was not withdrawn: ${error instanceof Error ? error.message : String(error)}`)
      })
      offered.delete(name)
    }
    for (const [name, { key, detection }] of wanted) {
      if (entries.has(name)) continue
      if (offered.get(name) === 'not_yet' && Date.now() - unsupportedAt < RETRY_UNSUPPORTED_MS) continue
      try {
        offered.set(name, await open(key, accounts.find((account) => account.id === key.profileId), detection))
      } catch (error) {
        offered.set(name, 'not_yet')
        log(`${name} was not offered: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    checkedAt = Date.now()
    const report = JSON.stringify([...offered].sort())
    if (report !== written) {
      written = report
      await writeLocalCliStatus(stateDir, Object.fromEntries(offered)).catch(() => undefined)
    }
  }

  /** One reconciliation at a time, in order; each sees the switches as they are when it starts. */
  let chain: Promise<void> = Promise.resolve()
  const reconcile = (next?: ExecutorLocalState): Promise<void> => {
    const run = chain.then(async () => {
      if (stopped) return
      if (!seeded) {
        seeded = true
        // Hosts offered before this daemon started can be withdrawn while it was not running.
        const saved = await readLocalCliStatus(stateDir).catch(() => null)
        for (const [name, value] of Object.entries(saved?.offered ?? {})) if (value === 'yes') offered.set(name, 'yes')
      }
      if (next && next.connectionEpoch !== state.connectionEpoch) {
        // A new executor claim fences every host of the old epoch; they claim afresh.
        state = next
        unsupportedAt = 0
        for (const name of [...entries.keys()]) await close(name)
        for (const [name, value] of offered) if (value === 'not_yet') offered.delete(name)
      } else if (next) state = next
      await apply()
    })
    chain = run.catch(() => undefined)
    return run
  }

  const files = [join(stateDir, LOCAL_CLI_SETTINGS_FILE), join(accountsRoot, 'accounts.json')]
  const watcher = options.watch === false ? undefined : setInterval(() => {
    void Promise.all(files.map((path) => stat(path).then((info) => `${info.mtimeMs}:${info.size}`, () => '-')))
      .then((marks) => {
        const next = marks.join('|')
        if (next === fingerprint) return
        fingerprint = next
        void reconcile().catch(() => undefined)
      })
  }, WATCH_MS)
  watcher?.unref()

  return {
    reconcile,
    heartbeat: async () => {
      const needsReconcile = Date.now() - checkedAt >= DETECT_MS
        || Date.now() - unsupportedAt >= RETRY_UNSUPPORTED_MS && [...offered.values()].includes('not_yet')
      // Send active heartbeats immediately without waiting on periodic CLI detection probes.
      const activeHeartbeats = Promise.all(
        [...entries.values()].map((entry) => entry.session?.heartbeat().catch(() => undefined)),
      )
      if (needsReconcile) {
        const before = new Set(entries.keys())
        await Promise.all([activeHeartbeats, reconcile().catch(() => undefined)])
        await Promise.all([...entries.entries()]
          .filter(([name]) => !before.has(name))
          .map(([, entry]) => entry.session?.heartbeat().catch(() => undefined)))
      } else {
        await activeHeartbeats
      }
    },
    drain: async () => {
      draining = true
      await Promise.all([...entries.values()].map((entry) => entry.session?.loop.drain()))
    },
    resume: () => {
      draining = false
      for (const entry of entries.values()) entry.session?.loop.resume()
    },
    isIdle: () => [...entries.values()].every((entry) => entry.session?.loop.isIdle() ?? true),
    stopRuns: (runIds) => { for (const entry of entries.values()) entry.stopRuns?.(runIds) },
    setSessionGate: (next) => { gate = next },
    stop: async () => {
      stopped = true
      clearRefusedTimer()
      if (watcher) clearInterval(watcher)
      await chain
      for (const name of [...entries.keys()]) await close(name)
    },
  }
}
