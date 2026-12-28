import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { EXECUTOR_MONITOR_VIEW_TTL_MS, type T3PlacementAllowance } from '@nessie/executor-protocol'
import { z } from 'zod'
import { localTerminalCommandRefusal, type LocalCommandPolicy } from './command-policy.js'
import { existingSessionsEnabled } from './existing-session/settings.js'
import { locateT3Cli } from './local-app-discovery.js'
import type { LocalMcpPolicy } from './mcp-policy.js'
import { resolveT3CliLaunch, runT3Launch } from './t3-code-cli.js'
import { t3DataDir } from './t3-connect-discovery.js'
import { t3AppAllowed } from './t3-connect-heartbeat.js'
import { verifiedT3Runtime } from './t3-local-sessions.js'

const limits = z.object({ accounts: z.array(z.unknown()).max(256) })
const timestamp = z.string().datetime({ offset: true })
const account = z.object({
  id: z.string().min(1).max(512),
  driver: z.enum(['codex', 'claudeAgent']),
  sourceLabel: z.null(),
  plan: z.string().max(160).nullish(),
  limits: z.object({
    checkedAt: timestamp,
    windows: z.array(z.object({
      id: z.string().max(80),
      kind: z.string().max(30),
      remainingPercent: z.number().finite().min(0).max(100),
      resetsAt: timestamp,
      windowDurationMins: z.number().int().positive().nullish(),
    })).min(1).max(16),
  }),
})

// T3's native account key is environmentId:providerInstanceId. A named
// external source, missing account or duplicate key is never a substitute.
export function placementAllowances(value: unknown, environmentId: string, now: number): T3PlacementAllowance[] {
  const input = limits.safeParse(value)
  if (!input.success || !environmentId) return []
  const seen = new Set<string>()
  const prefix = environmentId + ':'
  const groups = new Map<string, number>()
  const result: T3PlacementAllowance[] = []
  for (const raw of input.data.accounts) {
    const parsed = account.safeParse(raw)
    if (!parsed.success) continue
    const { id, driver, plan, limits: { checkedAt, windows } } = parsed.data
    if (!id.startsWith(prefix) || id.length === prefix.length) continue
    if (seen.has(id) || seen.size >= 64) return []
    seen.add(id)
    const accepted = driver === 'codex' ? ['primary', 'secondary'] : ['five_hour', 'seven_day']
    if (windows.some(w => !accepted.includes(w.id))
      || new Set(windows.map(w => w.id)).size !== windows.length) continue
    const at = Date.parse(checkedAt)
    const until = Math.min(at + 300_000, ...windows.map(w => Date.parse(w.resetsAt)))
    if (!(at <= now && now < until)) continue
    const shape = windows.map(w => [w.id, w.kind, w.windowDurationMins]).sort(([a], [b]) =>
      String(a).localeCompare(String(b)))
    const group = JSON.stringify([driver, plan, shape])
    if (!groups.has(group)) groups.set(group, groups.size)
    result.push({
      providerKey: createHash('sha256').update(JSON.stringify([driver, id])).digest('hex'),
      comparableGroup: plan?.trim() && windows.every(w => w.windowDurationMins) ? groups.get(group)! : null,
      remainingPercent: Math.min(...windows.map(w => w.remainingPercent)),
      checkedAt: new Date(at).toISOString(), expiresAt: new Date(until).toISOString(),
    })
  }
  return result
}

type Policy = { apps: LocalMcpPolicy; named: readonly string[]; rules: LocalCommandPolicy }
type Access = () => Policy | undefined
type Launch = ReturnType<typeof resolveT3CliLaunch>
type Sample = { launch: Launch; rows: T3PlacementAllowance[] }
const args = () => ['usage', 'limits', '--base-dir', dirname(t3DataDir())]

function permitted(access: Access, launch?: Launch) {
  const gate = access()
  return !!gate && t3AppAllowed(gate.apps, gate.named)
    && !localTerminalCommandRefusal(gate.rules, ['t3', ...args()])
    && (!launch || !localTerminalCommandRefusal({ ...gate.rules, mode: 'all' },
      [launch.program, ...launch.prefix, ...args()]))
}

async function sample(allowed: (launch: Launch) => Promise<boolean>): Promise<Sample | undefined> {
  const before = await verifiedT3Runtime()
  if (!before) return
  const cli = await locateT3Cli()
  if (!cli) return
  const launch = resolveT3CliLaunch(cli)
  if (!await allowed(launch)) return
  const value = await runT3Launch(launch, args(), 5_000)
  const after = await verifiedT3Runtime()
  if (after?.environmentId !== before.environmentId || after.file !== before.file) return
  return { launch, rows: placementAllowances(value, before.environmentId, Date.now()) }
}

export type PlacementHeartbeat = {
  read: () => Promise<T3PlacementAllowance[] | undefined>
  accepted: (until: string | undefined) => void
}

// Refresh off the heartbeat path. Only a current server lease may start a
// probe. Discard work from the previous connection even on a same-epoch retry.
export function createPlacementMonitor(stateDir: string, dependencies = {
  sample, enabled: existingSessionsEnabled, now: Date.now,
  service: process.platform === 'win32' && process.env.NESSIE_EXECUTOR_SUPERVISOR === 'service',
}) {
  let generation = 0
  let lease: { epoch: string; until: number; access: Access } | undefined
  let cached: Sample | undefined
  let next = 0
  let probing = false
  const stop = () => { generation++; cached = undefined; lease = undefined; next = 0 }
  const live = (launch?: Launch) => lease && lease.until > dependencies.now() && permitted(lease.access, launch)
  const heartbeat = (epoch: string | undefined, access: Access): PlacementHeartbeat | undefined => {
    if (dependencies.service || !epoch || !permitted(access)) { stop(); return }
    if (lease && (lease.epoch !== epoch || !live())) stop()
    const cycle = generation
    const allowed = async (launch: Launch) => {
      const enabled = await dependencies.enabled(stateDir)
      if (cycle !== generation) return false
      if (!enabled || !live(launch) || !permitted(access, launch)) { stop(); return false }
      return true
    }
    return {
      async read() {
        const result = cached
        if (result && await allowed(result.launch) && result === cached) return result.rows
        return undefined
      },
      accepted(expiry) {
        if (generation !== cycle) return
        const now = dependencies.now()
        const until = Math.min(Date.parse(expiry ?? ''), now + EXECUTOR_MONITOR_VIEW_TTL_MS)
        if (!(until > now) || !permitted(access) || lease && !live()) { stop(); return }
        lease = { epoch, until, access }
        if (probing || now < next) return
        next = now + 30_000
        probing = true
        void dependencies.sample(allowed).then(value => {
          if (cycle === generation && live() && permitted(access)) cached = value
        }, () => { if (cycle === generation) cached = undefined }).finally(() => { probing = false })
      },
    }
  }
  return { heartbeat, stop }
}
