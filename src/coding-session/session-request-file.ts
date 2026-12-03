import {
  ExecutorSessionRequestSchema, summarizePendingRequests,
  type ExecutorSessionPendingSummary, type ExecutorSessionRequest,
} from '@nessie/executor-protocol'

import { readOwnerRequestsLease } from './owner-requests-lease.js'
import { readJsonPatiently, writeJsonAtomic, type CodingSessionPaths } from './session-files.js'

/**
 * `requests.json`, which only the session's host writes. A reader takes it as
 * the host last wrote it, except that a request still pending when no host is
 * alive to answer it reads as expired (`executor_restarted`): its provider
 * went with that host, and the next host settles it the same way on disk.
 */
export const readSessionRequests = async (
  paths: CodingSessionPaths, hostLive: boolean,
): Promise<ExecutorSessionRequest[]> => {
  const file = await readJsonPatiently<{ requests?: unknown; withdrawal?: string }>(paths.requests)
  const entries = Array.isArray(file?.requests) ? file.requests : []
  const lease = hostLive && entries.some(entry => entry?.status === 'pending')
    ? await readOwnerRequestsLease(paths.stateDir).catch(() => null) : undefined
  const revoked = lease && (lease.revoked || file?.withdrawal !== lease.withdrawal)
  return entries.flatMap((entry) => {
    const parsed = ExecutorSessionRequestSchema.safeParse(entry)
    if (!parsed.success) return []
    const request = parsed.data
    if (request.status !== 'pending') return [request]
    if (!hostLive || revoked) return [{ ...request, status: 'expired' as const,
      reason: hostLive ? 'owner_access_revoked' : 'executor_restarted' }]
    if (lease === null || (!lease && file?.withdrawal)) return [{ ...request, answerable: false }]
    return [request]
  })
}

/** The host's list, and the public key the bridge seals what the owner typed in secret to (`answer-seal.ts`). */
export const writeSessionRequests = (
  paths: CodingSessionPaths, requests: readonly ExecutorSessionRequest[], answerKey?: string, withdrawal?: string,
): Promise<void> => (
  writeJsonAtomic(paths.requests, { version: 1, requests, withdrawal, ...(answerKey ? { answerKey } : {}) })
)

/** The live host's answer key, or undefined from a host too old to have one. */
export const readSessionAnswerKey = async (paths: CodingSessionPaths): Promise<string | undefined> => {
  const file = await readJsonPatiently<{ answerKey?: unknown }>(paths.requests)
  return typeof file?.answerKey === 'string' && file.answerKey.length <= 200 ? file.answerKey : undefined
}

/** A list row's `pending`, or nothing to spread when nothing waits. */
export const pendingOf = (requests: readonly ExecutorSessionRequest[]): { pending?: ExecutorSessionPendingSummary } => {
  const pending = summarizePendingRequests(requests)
  return pending ? { pending } : {}
}
