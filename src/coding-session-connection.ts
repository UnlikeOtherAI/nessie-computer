import { join } from 'node:path'

import { ownerRequestsLeaseWriter } from './coding-session/owner-requests-lease.js'
import { existingAuthorityWriter } from './existing-session/authority.js'

export const DISCONNECT_CLOSE_MS = 10 * 60_000
const DEFINITIVE_FAILURES = new Set(['EXECUTOR_NOT_FOUND', 'EXECUTOR_DAEMON_PROOF_INVALID'])

type Review = { directory?: string; digest?: string; ownerAnswers: boolean; existingSessions: boolean }
type Target = Review & {
  owners?: ReturnType<typeof ownerRequestsLeaseWriter>
  existing?: ReturnType<typeof existingAuthorityWriter>
}

/** One connection and one publication order for all bridge generations during this daemon's life. */
export const createCodingSessionConnection = (input: {
  epoch?: () => string | undefined
  readsRequests?: () => boolean
  now?: () => number
  log: (message: string) => void
  defaultDirectory?: string
}) => {
  let current: Target | undefined
  let stopped = false
  let failedSince: number | undefined
  let failedEpoch: string | undefined
  let revoked = false
  let revocations = 0
  let writes = Promise.resolve()
  const now = input.now ?? Date.now
  const queue = (write: () => Promise<void>): Promise<void> => {
    writes = writes.then(write).catch(() => { input.log('could not update the coding-session connection lease') })
    return writes
  }
  const publish = (target: Target): Promise<void> => {
    const live = !revoked && input.readsRequests?.() === true
      && (failedSince === undefined || failedEpoch !== input.epoch?.())
    const status = !target.ownerAnswers || revoked ? 'revoked' : live
    const observedAt = Date.now()
    return queue(async () => {
      if (status === true && target !== current) return
      await target.owners?.(status, target.digest, observedAt)
    })
  }
  const stop = (): Promise<void> => {
    stopped = true
    const target = current
    current = undefined
    return queue(async () => {
      await target?.owners?.(false, target.digest)
      await target?.existing?.(false)
    })
  }
  return {
    stop,
    settled: () => writes,
    bind(review: Review, closeAll: (reason: string) => Promise<void>) {
      const previous = current
      const directory = review.directory ?? input.defaultDirectory
      const target: Target = { ...review, directory,
        owners: directory ? ownerRequestsLeaseWriter(join(directory, 'coding-sessions')) : undefined,
        existing: directory && review.existingSessions ? existingAuthorityWriter(directory) : undefined }
      if (!stopped) {
        current = target
        // Anything queued by the retired bridge runs before withdrawal. Later callbacks see the new target.
        if (previous?.directory && previous.directory !== directory) {
          void queue(async () => { await previous.owners?.('revoked', previous.digest) })
        }
        if (previous?.existing && (!target.existing || previous.directory !== directory
          || previous.digest !== target.digest)) {
          void queue(() => previous.existing!(false))
        }
        void publish(target)
      }
      const active = () => current === target
      return {
        heartbeatGuard: () => {
          const before = revocations
          return () => active() && revocations === before
        },
        ownerRequestsChanged: () => active() ? publish(target) : writes,
        connectionHealthy: (allowed = false) => {
          if (!active()) return writes
          failedSince = undefined
          revoked = false
          const ownerLease = publish(target)
          return target.existing ? queue(() => target.existing!(allowed)) : ownerLease
        },
        connectionFailed: async (reason: string, error: unknown) => {
          if (!active()) return
          const code = (error as { code?: unknown } | undefined)?.code
          const definitive = typeof code === 'string' && DEFINITIVE_FAILURES.has(code)
          failedSince ??= now()
          failedEpoch = input.epoch?.()
          if (definitive) { revoked = true; revocations += 1 }
          const ownerLease = publish(target)
          if (definitive) {
            await queue(async () => { await target.existing?.(false) })
            if (active()) await closeAll(reason)
          } else if (now() - failedSince >= DISCONNECT_CLOSE_MS) {
            await closeAll('connection_lost')
          }
          await ownerLease
        },
        stop: () => active() ? stop() : writes,
      }
    },
  }
}

export type CodingSessionConnection = ReturnType<typeof createCodingSessionConnection>
