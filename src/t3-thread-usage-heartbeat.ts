import {
  T3ThreadUsageRequestSchema, type T3RunUsage, type T3ThreadUsageChild, type T3ThreadUsageReport,
  type T3ThreadUsageRequest,
} from '@nessie/executor-protocol'
import { t3AppAllowed } from './t3-connect-heartbeat.js'
import { mayOrganizeT3 } from './t3-code-owner-client.js'
import type { LocalCommandPolicy } from './command-policy.js'
import type { LocalMcpPolicy } from './mcp-policy.js'
import { createLocalT3BridgeClient, type LocalT3BridgeClient } from './t3-local-bridge.js'

export type T3ThreadUsageHeartbeat = {
  report?: T3ThreadUsageReport
  /** The answer to a heartbeat: the threads Nessie wants next, when it wants any. */
  accepted: (request?: unknown) => void
}

/**
 * Reads what the ticket threads Nessie asks about have used. It sends nothing
 * until Nessie asks, so an older Nessie never sees the field, and it answers
 * only for the threads in the request.
 */
export function createT3ThreadUsageHeartbeat(
  wake: () => void,
  client: Pick<LocalT3BridgeClient, 'usage' | 'dispose'> = createLocalT3BridgeClient(),
) {
  const serviceOnly = process.platform === 'win32' && process.env.NESSIE_EXECUTOR_SUPERVISOR === 'service'
  let epoch: string | undefined
  let generation = 0
  let reading = false
  let ready: T3ThreadUsageReport | undefined

  const reset = () => {
    generation++
    reading = false
    ready = undefined
  }

  const read = async (request: T3ThreadUsageRequest, rules: LocalCommandPolicy, current: () => boolean) => {
    const threads: { threadId: string; runs: T3RunUsage[]; childThreads?: T3ThreadUsageChild[] }[] = []
    try {
      for (const threadId of new Set(request.threadIds)) {
        if (!current()) return
        // One unreadable thread is left out and asked for again; the others still answer.
        const detail = await client.usage(request.environmentId, threadId, rules, current).catch(() => undefined)
        if (detail) {
          threads.push({
            threadId, runs: detail.runs,
            ...(detail.childThreads.length ? { childThreads: detail.childThreads } : {}),
          })
        }
      }
    } finally {
      // Reads are minutes apart, so the short-lived T3 sign-in does not wait for the next one.
      await client.dispose()
    }
    if (!current()) return
    reading = false
    if (!threads.length) return
    ready = { environmentId: request.environmentId, threads }
    wake()
  }

  return (
    connectionEpoch: string | undefined, paused: boolean, apps: LocalMcpPolicy, rules: LocalCommandPolicy,
    named: readonly string[] = [],
  ): T3ThreadUsageHeartbeat | undefined => {
    if (epoch !== connectionEpoch) {
      reset()
      epoch = connectionEpoch
    }
    if (!epoch || paused || serviceOnly || !t3AppAllowed(apps, named) || !mayOrganizeT3(rules)) {
      reset()
      return undefined
    }
    const cycle = generation
    const sent = ready
    return {
      ...(sent ? { report: sent } : {}),
      accepted: value => {
        if (cycle !== generation) return
        if (sent && ready === sent) ready = undefined
        const request = T3ThreadUsageRequestSchema.safeParse(value)
        if (!request.success || reading || ready) return
        reading = true
        const current = () => cycle === generation
        void read(request.data, rules, current).catch(() => { if (current()) reading = false })
      },
    }
  }
}
