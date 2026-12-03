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
  const withdrawals = new Map<string, Target>()
  let writes = Promise.resolve()
  const now = input.now ?? Date.now
  const queue = (write: () => Promise<void>): Promise<void> => {
    writes = writes.then(write).catch(() => { input.log('could not update the coding-session connection lease') })
    return writes
  }
  // Keep failed withdrawals across replacement and regrant. A later write to the same folder must follow them.
  const withdraw = async (target: Target): Promise<void> => {
    if (!target.directory) return
    withdrawals.set(target.directory, target)
    await target.owners?.('revoked', target.digest)
    withdrawals.delete(target.directory)
  }
  const retryWithdrawals = async (directory?: string): Promise<void> => {
    for (const pending of withdrawals.values()) {
      try { await withdraw(pending) } catch (error) {
        if (pending.directory === directory) throw error
        input.log('could not withdraw the retired coding-session lease')
      }
    }
  }
  const publish = (target: Target): Promise<void> => {
    const live = !revoked && input.readsRequests?.() === true
      && (failedSince === undefined || failedEpoch !== input.epoch?.())
    const status = !target.ownerAnswers || revoked ? 'revoked' : live
    const observedAt = Date.now()
    return queue(async () => {
      if (status === true && target !== current) return
      await retryWithdrawals(target.directory)
      if (status === 'revoked') await withdraw(target)
      else await target.owners?.(status, target.digest, observedAt)
    })
  }
  const stop = (): Promise<void> => {
    stopped = true
    const target = current
    current = undefined
    return queue(async () => {
      // The two receipts are separate files. A failed owner write must not keep existing sessions live.
      const existing = target?.existing?.(false).catch(() => input.log('could not withdraw existing-session access'))
      try {
        await retryWithdrawals(target?.directory)
        await target?.owners?.(false, target.digest)
      } finally {
        await existing
      }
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
          void queue(() => withdraw(previous))
        }
        if (previous?.existing && (!target.existing || previous.directory !== directory
          || previous.digest !== target.digest)) {
          void queue(() => previous.existing!(false))
        }
        void publish(target)
      }
      const active = () => current === target
      return {
        active,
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
