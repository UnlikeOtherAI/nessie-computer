import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { ensureCodingStateDir, readJsonFile, writeJsonAtomic } from './session-files.js'

/**
 * Whether a session host may put a provider's prompt to its owner, as the
 * daemon last said: written into the bridge's state directory, renewed with
 * every heartbeat while it holds, and read by every host before it opens a
 * request. A lease nobody renews lapses within a minute, so a host whose
 * daemon stopped turns prompts down again rather than leaving them waiting on
 * nobody.
 *
 * The daemon grants it only while Nessie has shown, on the current
 * connection, that it reads requests (`owner-requests-gate.ts`), and the
 * reviewed facts say the owner answers prompts (`ownerAnswers`). Without it a
 * host turns every prompt down at once — the stance before a prompt could
 * reach the owner. It grants nothing: the owner still decides every request.
 */

const LEASE_MS = 60_000

type Lease = { expiresAt: number; withdrawal?: string; revoked?: true; digest?: string }

const pathOf = (stateDir: string): string => join(stateDir, 'owner-requests.json')

export const readOwnerRequestsLease = async (stateDir: string): Promise<Lease | undefined> => {
  const read = await readJsonFile<Lease>(pathOf(stateDir))
  if (read.found === 'no') return undefined
  if (read.found !== 'yes' || typeof read.value?.expiresAt !== 'number'
    || (read.value.withdrawal !== undefined && typeof read.value.withdrawal !== 'string')) {
    throw new Error('The owner-request lease could not be read.')
  }
  return read.value
}

export const ownerRequestsLeaseIsLive = async (stateDir: string, now = Date.now()): Promise<boolean> => {
  const lease = await readOwnerRequestsLease(stateDir).catch(() => undefined)
  return !!lease && !lease.revoked && lease.expiresAt > now
}

/** A permanent withdrawal follows old waiters even if a new review is granted before a host reads again. */
export const ownerRequestsLeaseWriter = (stateDir: string) => {
  let writes: Promise<void> = Promise.resolve()
  return (live: boolean | 'revoked', digest?: string, observedAt = Date.now()): Promise<void> => {
    const expiresAt = live === true ? observedAt + LEASE_MS : 0
    writes = writes.catch(() => undefined).then(async () => {
      const previous = await readOwnerRequestsLease(stateDir)
      if (!previous && live === false) return
      if (previous?.revoked && live === 'revoked' && previous.digest === digest) return
      const changed = previous?.digest !== undefined && digest !== undefined && previous.digest !== digest
      const withdrawal = changed || (live === 'revoked' && !previous?.revoked) ? randomUUID() : previous?.withdrawal
      const revoked = live === 'revoked' || (live === false && previous?.revoked)
      const lease: Lease = { expiresAt, withdrawal, digest: digest ?? previous?.digest,
        ...(revoked ? { revoked: true } : {}) }
      if (!previous && live === true) await ensureCodingStateDir(stateDir)
      try {
        await writeJsonAtomic(pathOf(stateDir), lease)
      } catch (error) {
        if (live !== 'revoked' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    })
    return writes
  }
}
