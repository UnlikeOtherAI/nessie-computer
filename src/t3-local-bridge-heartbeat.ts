import { T3LocalBridgeRequestSchema, type T3LocalBridgeReply, type T3LocalBridgeReport } from '@nessie/executor-protocol'
import { t3AppAllowed } from './t3-connect-heartbeat.js'
import { mayOrganizeT3 } from './t3-code-owner-client.js'
import type { LocalCommandPolicy } from './command-policy.js'
import type { LocalMcpPolicy } from './mcp-policy.js'
import { createLocalT3BridgeClient, type LocalT3BridgeClient } from './t3-local-bridge.js'

export type T3LocalBridgeHeartbeat = {
  report?: T3LocalBridgeReport
  accepted: (supported: boolean, requests?: unknown) => void
}

const PROBE_INTERVAL_MS = 15_000
const READY_TTL_MS = 45_000
const MAX_IN_FLIGHT = 24

export function createT3LocalBridgeHeartbeat(
  wake: () => void,
  client: LocalT3BridgeClient = createLocalT3BridgeClient(),
) {
  const serviceOnly = process.platform === 'win32' && process.env.NESSIE_EXECUTOR_SUPERVISOR === 'service'
  let epoch: string | undefined
  let generation = 0
  let supportedByServer = false
  let nextProbe = 0
  let ready: { environmentId: string; until: number } | undefined
  const seen = new Map<string, number>()
  const replies: T3LocalBridgeReply[] = []
  let pending = 0

  const reset = () => {
    generation++
    supportedByServer = false
    nextProbe = 0
    ready = undefined
    seen.clear()
    replies.length = 0
    pending = 0
    void client.dispose()
  }

  const handler = (
    connectionEpoch: string | undefined,
    paused: boolean,
    apps: LocalMcpPolicy,
    rules: LocalCommandPolicy,
    named: readonly string[] = [],
  ): T3LocalBridgeHeartbeat | undefined => {
    if (epoch !== connectionEpoch) {
      reset()
      epoch = connectionEpoch
    }
    if (!epoch || paused || serviceOnly || !t3AppAllowed(apps, named) || !mayOrganizeT3(rules)) {
      reset()
      return undefined
    }
    if (ready && ready.until <= Date.now()) ready = undefined
    const cycle = generation
    const sent = replies[0]
    const report: T3LocalBridgeReport | undefined = supportedByServer && (ready || sent)
      ? {
          ready: Boolean(ready),
          ...(ready ? { environmentId: ready.environmentId } : {}),
          ...(sent ? { reply: sent } : {}),
        }
      : undefined

    return {
      report,
      accepted: (supported, requests) => {
        if (cycle !== generation) return
        if (!supported) {
          reset()
          return
        }
        const becameSupported = !supportedByServer
        supportedByServer = true
        if (sent) replies.shift()
        if (replies.length) wake()
        if (becameSupported || Date.now() >= nextProbe) {
          nextProbe = Date.now() + PROBE_INTERVAL_MS
          void client.probe().catch(() => undefined).then(found => {
            if (cycle !== generation) return
            const prevEnv = ready?.environmentId
            ready = found ? { environmentId: found.environmentId, until: Date.now() + READY_TTL_MS } : undefined
            if (found && found.environmentId !== prevEnv) wake()
          })
        }
        const now = Date.now()
        for (const [id, expiry] of seen) if (expiry <= now) seen.delete(id)
        const batch = T3LocalBridgeRequestSchema.array().max(8).safeParse(requests)
        if (!batch.success) return
        for (const request of batch.data) {
          if (request.environmentId !== ready?.environmentId || request.expiresAt <= now
            || request.expiresAt > now + 60_000
            || seen.has(request.id) || pending + replies.length >= MAX_IN_FLIGHT) {
            continue
          }
          seen.set(request.id, request.expiresAt)
          pending++
          const current = () => cycle === generation && request.expiresAt > Date.now()
            && request.environmentId === ready?.environmentId
          void client.execute(request, current, rules).then(reply => {
            if (!current()) return
            replies.push(reply)
            wake()
          }).catch(() => undefined).finally(() => { if (cycle === generation) pending-- })
        }
      },
    }
  }

  return Object.assign(handler, { dispose: () => {
    generation++
    return client.dispose()
  } })
}
