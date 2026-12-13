import { createHash } from 'node:crypto'
import { canonicalExecutorJson, T3LocalSnapshotSchema, T3SessionsRequestSchema,
  type T3LocalSnapshot, type T3SessionsReport } from '@nessie/executor-protocol'
import { readLocalT3Sessions } from './t3-local-sessions.js'

// A new opt-in gets a new key. No cached result crosses that boundary, even
// if an earlier query finishes after a pause, disconnect or change of policy.
export const createT3SessionSampler = (wake: () => void, read = readLocalT3Sessions) => {
  let active: { key: string; next: number; until: number; acknowledged?: string; reading?: boolean
    sample?: { digest: string; snapshot: T3LocalSnapshot } } | undefined
  const clear = () => { active = undefined }
  const report = (): T3SessionsReport | undefined => {
    if (!active?.sample || active.until <= Date.now()) return undefined
    const { key, sample, acknowledged } = active
    return { key, digest: sample.digest, ...(acknowledged === sample.digest ? {} : { snapshot: sample.snapshot }) }
  }
  const accept = (request: unknown) => {
    const parsed = T3SessionsRequestSchema.safeParse(request)
    if (!parsed.success) return clear()
    const { key, digest } = parsed.data
    if (active?.key !== key) active = { key, next: 0, until: 0 }
    const state = active
    state.acknowledged = digest
    if (state.reading || Date.now() < state.next) return
    state.reading = true
    state.next = Date.now() + 15_000
    void read().catch(() => undefined).then(result => {
      state.reading = false
      if (active !== state || result === 'busy') return
      const snapshot = T3LocalSnapshotSchema.safeParse(result)
      state.sample = snapshot.success ? { snapshot: snapshot.data,
        digest: 'sha256:' + createHash('sha256').update(canonicalExecutorJson(snapshot.data)).digest('hex') } : undefined
      state.until = Date.now() + 45_000
      if (state.sample?.digest !== state.acknowledged) wake()
    })
  }
  return { clear, report, accept }
}
