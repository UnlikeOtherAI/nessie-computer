import { localTerminalCommandRefusal, type LocalCommandPolicy } from './command-policy.js'
import type { LocalMcpPolicy } from './mcp-policy.js'
import type { T3SessionsReport } from '@nessie/executor-protocol'
import { createT3SessionSampler } from './t3-session-sampler.js'
import { discoverT3Connect } from './t3-connect-discovery.js'

export type T3ConnectHeartbeat = { host?: string; sessions?: T3SessionsReport
  accepted: (enabled: boolean, request?: unknown) => void }

/** Start a sample only after this connection has negotiated support. Discovery
 * never holds up a heartbeat or survives a pause, loss of access or new claim. */
export function createT3ConnectHeartbeat(discover = discoverT3Connect, wake: () => void = () => undefined) {
  const sessions = createT3SessionSampler(wake)
  let epoch: string | undefined
  let enabled = false
  let generation = 0
  let next = 0
  let sample: { host: string; until: number } | undefined
  const clear = () => {
    sessions.clear()
    generation++
    next = 0
    enabled = false
    sample = undefined
  }
  return (connectionEpoch: string | undefined, paused: boolean, rules: LocalCommandPolicy,
    apps: LocalMcpPolicy): T3ConnectHeartbeat | undefined => {
    if (connectionEpoch !== epoch) {
      clear()
      epoch = connectionEpoch
    }
    if (!epoch || paused || apps.mode !== 'installed' || apps.disabled.some(name => name === 't3' || name === 't3-code')
      || localTerminalCommandRefusal(rules, ['t3', 'status', '--json'])) {
      clear()
      return undefined
    }
    const mayList = !localTerminalCommandRefusal(rules, ['t3', 'thread', 'list', '--json'])
    if (!mayList) sessions.clear()
    const current = generation
    return {
      ...(enabled && sample && sample.until > Date.now() ? { host: sample.host } : {}),
      sessions: sessions.report(),
      accepted: (allowed, request) => {
        if (current !== generation) return
        if (!allowed) return clear()
        sessions.accept(mayList ? request : undefined)
        enabled = true
        if (Date.now() < next) return
        next = Date.now() + 20_000
        void discover().catch(() => undefined).then(host => {
          if (current === generation) sample = host ? { host, until: Date.now() + 45_000 } : undefined
        })
      },
    }
  }
}
