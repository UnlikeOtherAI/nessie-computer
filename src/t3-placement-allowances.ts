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
  sourceLabel: z.null().optional(),
  plan: z.string().max(160).nullish(),
  limits: z.object({
    checkedAt: timestamp,
    windows: z.array(z.object({
      id: z.string().max(80),
      kind: z.enum(['session', 'weekly', 'monthly', 'other']),
      remainingPercent: z.number().finite().min(0).max(100),
      resetsAt: timestamp.nullish(),
      windowDurationMins: z.number().int().nonnegative().nullish(),
      overageAllowed: z.boolean().optional(),
      modelIds: z.array(z.string()).optional(),
      providerIds: z.array(z.string()).optional(),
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
    if (!raw || typeof raw !== 'object' || !('id' in raw) || typeof raw.id !== 'string'
      || !raw.id.startsWith(prefix) || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u.test(raw.id.slice(prefix.length))) continue
    if (seen.has(raw.id) || seen.size >= 64) return []
    seen.add(raw.id)
    const parsed = account.safeParse(raw)
    if (!parsed.success) continue
    const { id, driver, plan, limits: { checkedAt, windows } } = parsed.data
    // T3 spends additional credits only after rolling allowances. A model's
    // own weekly limit is not the general allowance of the whole account.
    const rolling = driver === 'codex' ? ['primary', 'secondary'] : ['five_hour', 'seven_day']
    const extra = driver === 'codex' ? 'individual' : 'monthly_spend'
    if (windows.some(w => !rolling.includes(w.id) && w.id !== extra
      && !(driver === 'claudeAgent' && w.id.startsWith('seven_day_')))
      || new Set(windows.map(w => w.id)).size !== windows.length) continue
    const hasRolling = windows.some(w => rolling.includes(w.id))
    const general = windows.filter(w => hasRolling ? rolling.includes(w.id) : w.id === extra)
    if (!general.length || general.some(w => w.overageAllowed || w.modelIds || w.providerIds)) continue
    const at = Date.parse(checkedAt)
    const until = Math.min(at + 300_000, ...general.flatMap(w => w.resetsAt ? [Date.parse(w.resetsAt)] : []))
    if (!(at <= now && now < until)) continue
    let comparableGroup: number | null = null
    const planKey = plan?.trim().toLowerCase()
    if (planKey && planKey !== 'unknown' && general.every(w => w.windowDurationMins)) {
      const shape = general.map(w => [w.id, w.kind, w.windowDurationMins]).sort(([a], [b]) =>
        String(a).localeCompare(String(b)))
      const group = JSON.stringify([driver, planKey, shape])
      comparableGroup = groups.get(group) ?? groups.size
      groups.set(group, comparableGroup)
    }
    result.push({
      providerKey: createHash('sha256').update(JSON.stringify([driver, id])).digest('hex'),
      comparableGroup,
      remainingPercent: Math.min(...general.map(w => w.remainingPercent)),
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

async function sample(
  allowed: (launch?: Launch) => Promise<boolean>, signal: AbortSignal, now: () => number,
): Promise<Sample | undefined> {
  const budget = { until: now() + 10_000, signal }
  const before = await verifiedT3Runtime(undefined, false, budget)
  if (!before || !await allowed()) return
  const cli = await locateT3Cli()
  if (!cli || signal.aborted) return
  const launch = resolveT3CliLaunch(cli)
  if (!await allowed(launch)) return
  const value = await runT3Launch(launch, args(), 5_000, signal)
  if (!limits.safeParse(value).success || !await allowed(launch)) return
  const after = await verifiedT3Runtime(undefined, false, budget)
  if (after?.environmentId !== before.environmentId || after.file !== before.file
    || after.pid !== before.pid || after.port !== before.port) return
  return { launch, rows: placementAllowances(value, before.environmentId, now()) }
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
  let issued = 0
  let lease: { epoch: string; until: number; access: Access } | undefined
  let cached: Sample | undefined
  let next = 0
  let probe: AbortController | undefined
  let expiryTimer: ReturnType<typeof setTimeout> | undefined
  const clearLease = () => {
    clearTimeout(expiryTimer)
    probe?.abort()
    probe = undefined
    cached = undefined
    lease = undefined
    next = 0
  }
  const stop = () => { issued++; clearLease() }
  const live = (launch?: Launch) => lease && lease.until > dependencies.now() && permitted(lease.access, launch)
  const start = (now: number) => {
    if (probe || now < next) return
    const controller = new AbortController()
    probe = controller
    next = now + 30_000
    const allowed = async (launch?: Launch) => {
      if (controller.signal.aborted) return false
      const enabled = await dependencies.enabled(stateDir)
      if (controller.signal.aborted) return false
      if (!enabled || !live(launch)) { clearLease(); return false }
      return true
    }
    const refresh = async () => {
      if (!await allowed()) return
      const value = await dependencies.sample(allowed, controller.signal, dependencies.now)
      if (controller.signal.aborted || (value && !await allowed(value.launch))) return
      if (probe !== controller) return
      cached = value
      if (value) next = Math.max(now + 5_000,
        Math.min(next, ...value.rows.map(row => Date.parse(row.expiresAt))))
    }
    void refresh().catch(() => {
      if (probe === controller) cached = undefined
    }).finally(() => {
      if (probe === controller) probe = undefined
    })
  }
  const heartbeat = (epoch: string | undefined, access: Access): PlacementHeartbeat | undefined => {
    if (dependencies.service || !epoch || !permitted(access)) { stop(); return }
    if (lease && (lease.epoch !== epoch || !live(cached?.launch))) clearLease()
    const attempt = ++issued
    let accepted = false
    return {
      async read() {
        const result = cached
        if (attempt !== issued || !result) return
        const enabled = await dependencies.enabled(stateDir)
        if (attempt !== issued || result !== cached) return
        if (!enabled || !live(result.launch) || !permitted(access, result.launch)) { clearLease(); return }
        const now = dependencies.now()
        return result.rows.filter(row => Date.parse(row.checkedAt) <= now && now < Date.parse(row.expiresAt))
      },
      accepted(expiry) {
        if (attempt !== issued || accepted) return
        accepted = true
        const now = dependencies.now()
        const until = Math.min(Date.parse(expiry ?? ''), now + EXECUTOR_MONITOR_VIEW_TTL_MS)
        if (!(until > now) || !permitted(access)) { stop(); return }
        if (lease && (!live(cached?.launch) || !permitted(access, cached?.launch))) clearLease()
        lease = { epoch, until, access }
        clearTimeout(expiryTimer)
        expiryTimer = setTimeout(clearLease, until - now)
        expiryTimer.unref()
        start(now)
      },
    }
  }
  return { heartbeat, stop }
}
