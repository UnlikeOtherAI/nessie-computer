import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import type { ExecutorCodingSessionAuthority, PersonalInferenceAuthority } from '@nessie/executor-protocol'
import type { LocalCommandPolicy } from '../command-policy.js'
import { claimManagedStart, recordManagedStartOutcome, reconcileManagedStart } from './managed-session-start.js'
import { managedSessionEvidence } from './session-authority.js'
import type { SessionEffectAuthority } from './session-effect-authority.js'
import { startProfileChoice, type CodingProfilePin } from './profile-choice.js'
import { argumentsFor, CodingBridgeError, invalidArguments, requiredText } from './bridge-tools.js'
import { offeredCodingAgents, type LoadedCodingSessionsConfig } from './config.js'
import { findCodingRoot, normalizeCodingPath, resolveCodingFolder, type CodingRootSet } from './roots.js'
import { codingSessionPaths, createJsonExclusive, type CodingSessionPaths } from './session-files.js'
import { claimCommand, listSessionMetas, writeRequest, type CommandRecord } from './session-requests.js'
import { deriveCodingStatus } from './status.js'
import { terminalLaunch } from './terminal-launch.js'
import { startChoice, startDiscoveredChoice, type CodingSessionChoice } from './session-choice.js'
import { codingSessionIsLive, type CodingAgentName, type CodingSessionMeta, type CodingSessionState,
  type StructuredCodingAgentName } from './types.js'
import type { createCodingModelCatalog } from './model-catalog.js'
import { ticketIsolation, type TicketIsolation } from './ticket-sandbox.js'

const titleFrom = (prompt: string): string => {
  const first = prompt.split(/\r?\n/u).find((line) => line.trim())?.trim() ?? 'Coding session'
  return first.length > 80 ? `${first.slice(0, 79)}…` : first
}

/** Where a new session runs, what it is first given, and the model and effort it chose. */
type StartTarget = {
  isolation?: TicketIsolation
  rootName: string; path: string; title: string; prompt: string; command?: string[]; cwd?: string
  selectionReason?: string; profilePin?: CodingProfilePin; connectionSelection?: CodingProfilePin['selection']
} & CodingSessionChoice

export function managedStarter(input: {
  loaded: LoadedCodingSessionsConfig; rootSet: CodingRootSet; modelCatalog: ReturnType<typeof createCodingModelCatalog>
  readState: (paths: CodingSessionPaths) => Promise<CodingSessionState | undefined>
  requireReviewedConfig: () => void
  ensureHost: (paths: CodingSessionPaths, id: string, fresh: boolean,
    effect?: SessionEffectAuthority) => Promise<unknown>
  replayed: (id: string, owner: string) => Promise<CommandRecord | undefined>
  briefStatus: (paths: CodingSessionPaths) => Promise<Record<string, unknown>>
}) {
  const { loaded, rootSet, modelCatalog, readState, requireReviewedConfig, ensureHost, replayed, briefStatus } = input
  const { stateDir } = loaded
  /** Claude Code and Codex: a task, in a folder inside one of the reviewed roots, with a model and effort allowed. */
  const structuredTarget = async (value: unknown, agent: StructuredCodingAgentName): Promise<StartTarget> => {
    const args = argumentsFor(value, ['agent', 'root', 'path', 'prompt', 'title', 'model', 'effort', 'selectionReason', 'ticketIsolation'])
    const root = findCodingRoot(rootSet, args.root)
    const path = normalizeCodingPath(args.path)
    await resolveCodingFolder(root, path)
    const prompt = requiredText(args.prompt, 'prompt', 32_000)
    const title = args.title === undefined ? titleFrom(prompt) : requiredText(args.title, 'title', 120).trim()
    const selectionReason = args.selectionReason === undefined ? undefined
      : rootSet.rewriter.rewrite(requiredText(args.selectionReason, 'selectionReason', 500))
    const configured = loaded.config.agents[agent]!
    let isolation: TicketIsolation | undefined
    try {
      isolation = ticketIsolation(loaded, root.name, path, agent, args.ticketIsolation)
    } catch { return invalidArguments('Invalid coding root.') }
    const target = { isolation, rootName: root.name, path, title, prompt,
      ...(selectionReason ? { selectionReason } : {}) }
    if (isolation) return { ...target, ...startChoice(agent, configured, args) }
    if (configured.accountProfiles) {
      const choice = await startProfileChoice(agent, loaded, configured, args)
      return { ...target, ...choice, connectionSelection: choice.profilePin.selection }
    }
    let listed = false
    const choice = await startDiscoveredChoice(agent, configured, args, async refresh => {
      const catalog = await modelCatalog(refresh)
      listed = catalog.providers[agent]?.status === 'listed'
      return catalog
    })
    return { ...target, ...choice, connectionSelection: listed ? 'only_eligible' : 'unknown' }
  }

  /** A terminal: the program the agent names, when this computer's command rules permit it, in any folder. */
  const terminalTarget = async (value: unknown, commandRules: LocalCommandPolicy | undefined): Promise<StartTarget> => {
    const launch = await terminalLaunch(value, commandRules)
    return { rootName: 'terminal', path: '.', title: launch.title, prompt: '', command: launch.command, cwd: launch.cwd }
  }

  const start = async (
    value: unknown, ownerKey: string, commandId: string, commandRules: LocalCommandPolicy | undefined,
    personalAuthority?: PersonalInferenceAuthority,
    authority?: ExecutorCodingSessionAuthority, effect?: SessionEffectAuthority, localTranscriptExecutorId?: string,
  ): Promise<Record<string, unknown>> => {
    // A command already acted on answers with its first outcome, before anything is checked again: rules
    // tightened or a folder removed since then must not turn the retry of a start that happened into a refusal.
    if (authority) {
      await effect!.consume()
      const accepted = await reconcileManagedStart(stateDir, authority)
      if (accepted) { await effect!.consume(); return accepted.replay }
    }
    const previous = authority ? undefined : await replayed(commandId, ownerKey)
    if (previous) {
      const paths = codingSessionPaths(stateDir, previous.sessionId)
      return { sessionId: previous.sessionId, ...await briefStatus(paths), replayed: true }
    }
    requireReviewedConfig()
    const agent = (value && typeof value === 'object' ? (value as Record<string, unknown>).agent : undefined) as CodingAgentName
    const offered = offeredCodingAgents(loaded.config)
    if (typeof agent !== 'string' || !offered.includes(agent)) invalidArguments(`agent must be one of: ${offered.join(', ')}.`)
    const target = agent === 'terminal' ? await terminalTarget(value, commandRules) : await structuredTarget(value, agent)
    if (loaded.config.maxLiveSessionsPerOwner !== null) {
      let live = 0
      for (const meta of await listSessionMetas(stateDir)) {
        if (meta.ownerKey !== ownerKey) continue
        const paths = codingSessionPaths(stateDir, meta.sessionId)
        if (codingSessionIsLive((await deriveCodingStatus(paths, await readState(paths))).status)) live += 1
      }
      if (live >= loaded.config.maxLiveSessionsPerOwner) {
        throw new CodingBridgeError(
          'coding_session_quota_exceeded',
          `You already have ${live} open coding sessions on this machine, the most it allows. Close one first.`,
        )
      }
    }
    const original = authority ? await claimManagedStart(stateDir, authority, effect) : undefined
    if (original?.replay) { await effect?.consume(); return original.replay }
    const sessionId = original?.sessionId ?? randomUUID()
    const claimed = authority ? undefined : await claimCommand(stateDir,
      { commandId, ownerKey, tool: 'session_start', sessionId, at: new Date().toISOString() })
    if (claimed) {
      const paths = codingSessionPaths(stateDir, claimed.sessionId)
      return { sessionId: claimed.sessionId, ...await briefStatus(paths), replayed: true }
    }
    const paths = codingSessionPaths(stateDir, sessionId)
    effect?.assertLive()
    await mkdir(paths.inbox, { recursive: true, mode: 0o700 })
    const { rootName, path, title } = target
    const meta: CodingSessionMeta = {
      version: 1, sessionId, ownerKey, agent, rootName, path, title, createdAt: new Date().toISOString(),
      localTranscriptExecutorId,
      ...(target.isolation ? { isolation: target.isolation } : {}),
      ...(authority ? { originalManagedStart: { executorId: authority.executorId,
        originalOwnerGeneration: authority.originalOwnerGeneration, startCommandId: commandId } } : {}),
      ...(personalAuthority ? { personalAuthority } : {}),
      ...(target.command ? { command: target.command, cwd: target.cwd! } : {}),
      ...(target.profilePin ? { profilePin: target.profilePin } : {}),
      ...(target.model === undefined ? {} : { model: target.model }),
      ...(target.effort === undefined ? {} : { effort: target.effort }),
      ...(target.selectionReason ? { selectionReason: target.selectionReason } : {}),
    }
    const created = await createJsonExclusive(paths.meta, meta, effect)
    if (authority && !created) throw new CodingBridgeError('coding_session_start_outcome_unknown',
      'The original start metadata conflicts. Reconcile the original command before starting again.')
    effect?.assertLive()
    const written = await writeRequest(paths, { id: commandId, kind: 'start', text: target.prompt, at: meta.createdAt }, effect)
    if (authority && !written) throw new CodingBridgeError('coding_session_start_outcome_unknown',
      'The original start request conflicts. Reconcile the original command before starting again.')
    const host = await ensureHost(paths, sessionId, true, effect)
    if (authority && host !== 'spawned' && host !== 'live') throw new CodingBridgeError('coding_session_start_outcome_unknown',
      'The original host creation is unconfirmed. Reconcile the original command before starting again.')
    const result = { sessionId, status: 'starting', agent, ...(target.command ? {} : { root: rootName, path }), title,
      ...(target.model === undefined ? {} : { model: target.model }),
      ...(target.effort === undefined ? {} : { effort: target.effort }),
      ...(target.selectionReason ? { selectionReason: target.selectionReason } : {}),
      ...(target.connectionSelection ? { connectionSelection: target.connectionSelection } : {}),
      ...(authority ? { startPhase: 'request_and_host_created' } : {}),
      ...(meta.originalManagedStart
        ? { startEvidence: managedSessionEvidence(meta.originalManagedStart, sessionId, ownerKey) } : {}) }
    if (authority) await recordManagedStartOutcome(stateDir, authority, result)
    return result
  }

  return start
}
