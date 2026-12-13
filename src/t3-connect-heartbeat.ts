import { localTerminalCommandRefusal, type LocalCommandPolicy } from './command-policy.js'
import type { LocalMcpPolicy } from './mcp-policy.js'
import { discoverT3Connect } from './t3-connect-discovery.js'

export type T3ConnectHeartbeat = { host?: string; accepted: (enabled: boolean) => void }

/** Start a sample only after this connection has negotiated support. Discovery
 * never holds up a heartbeat or survives a pause, loss of access or new claim. */
export function createT3ConnectHeartbeat(discover = discoverT3Connect) {
  let epoch: string | undefined
  let enabled = false
  let generation = 0
  let next = 0
  let sample: { host: string; until: number } | undefined
  const clear = () => {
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
    const current = generation
    return {
      ...(enabled && sample && sample.until > Date.now() ? { host: sample.host } : {}),
      accepted: (allowed) => {
        if (current !== generation) return
        if (!allowed) return clear()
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
