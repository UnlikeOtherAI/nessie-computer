import { localTerminalCommandRefusal, type LocalCommandPolicy } from './command-policy.js'
import type { LocalMcpPolicy } from './mcp-policy.js'
import type { T3SessionsReport } from '@nessie/executor-protocol'
import { createT3SessionSampler } from './t3-session-sampler.js'
import { discoverT3Connect } from './t3-connect-discovery.js'
import { mayOrganizeT3 } from './t3-code-owner-client.js'
import type { ExecutorLocalMcpServer } from './mcp-servers.js'

export type T3ConnectHeartbeat = { host?: string; sessions?: T3SessionsReport
  legacySessions?: () => T3SessionsReport | undefined
  serviceOnly?: true
  accepted: (enabled: boolean, request?: unknown, canReportSupport?: boolean, canOrganize?: boolean) => void }

const isT3App = (name: string) => name === 't3' || name === 't3-code'

/** T3 Code is one of the team's local apps: every installed app under `installed`,
 * or one the owner named under `listed` (what every older connection reads as).
 * Both the session list and the T3 Connect host need it. */
export const t3AppAllowed = (apps: LocalMcpPolicy, named: readonly string[]) =>
  !apps.disabled.some(isT3App) && (apps.mode === 'installed' || named.some(isT3App))

/** The apps the owner listed; discovered ones carry the `source` that found them. */
export const ownerNamedApps = (servers: readonly Pick<ExecutorLocalMcpServer, 'name' | 'source'>[] = []) =>
  servers.filter(server => server.source === undefined).map(server => server.name)

/** Start a sample only after this connection has negotiated support. Discovery
 * never holds up a heartbeat or survives a pause, loss of access or new claim. */
export function createT3ConnectHeartbeat(discover = discoverT3Connect, wake: () => void = () => undefined) {
  const sessions = createT3SessionSampler(wake)
  const serviceOnly = process.platform === 'win32' && process.env.NESSIE_EXECUTOR_SUPERVISOR === 'service'
  let supportsStatus = false
  let epoch: string | undefined
  let enabled = false
  let generation = 0
  let next = 0
  let sample: { host: string; until: number } | undefined
  const clear = () => {
    sessions.clear()
    supportsStatus = false
    generation++
    next = 0
    enabled = false
    sample = undefined
  }
  return (connectionEpoch: string | undefined, paused: boolean, rules: LocalCommandPolicy,
    apps: LocalMcpPolicy, named: readonly string[] = []): T3ConnectHeartbeat | undefined => {
    if (connectionEpoch !== epoch) {
      clear()
      epoch = connectionEpoch
    }
    if (!epoch || paused) {
      clear()
      return undefined
    }
    if (serviceOnly) return {
      serviceOnly: supportsStatus ? true : undefined,
      accepted: (_, _request, canReportSupport) => { supportsStatus = canReportSupport === true },
    }
    const allowed = t3AppAllowed(apps, named)
    const mayList = allowed && !localTerminalCommandRefusal(rules, ['t3', 'thread', 'list', '--json'])
    const maySuggest = allowed && !localTerminalCommandRefusal(rules, ['t3', 'status', '--json'])
    const mayOrganize = mayList && mayOrganizeT3(rules)
    if (!mayList && !maySuggest) {
      clear()
      return undefined
    }
    if (!mayList) sessions.clear()
    if (!mayOrganize) sessions.suspendWrites()
    if (!maySuggest) sample = undefined
    const current = generation
    return {
      ...(maySuggest && enabled && sample && sample.until > Date.now() ? { host: sample.host } : {}),
      sessions: sessions.report(mayList),
      legacySessions: () => sessions.report(mayList, true),
      accepted: (allowed, request, _, canOrganize) => {
        if (current !== generation) return
        if (!allowed) return clear()
        sessions.accept(request, mayOrganize, canOrganize === true, rules, mayList)
        enabled = true
        if (!maySuggest || Date.now() < next) return
        next = Date.now() + 20_000
        void discover().catch(() => undefined).then(host => {
          if (current !== generation) return
          const previous = sample?.host
          sample = host ? { host, until: Date.now() + 120_000 } : undefined
          if (host && host !== previous) wake()
        })
      },
    }
  }
}
