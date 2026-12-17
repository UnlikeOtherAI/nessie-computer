import { createHash } from 'node:crypto'
import { canonicalExecutorJson, T3LocalSnapshotSchema, T3SessionsRequestSchema,
  type T3LocalOrganizeReceipt, type T3LocalSnapshot, type T3SessionsReport } from '@nessie/executor-protocol'
import { organizeLocalT3Thread } from './t3-code-organize.js'
import { readLocalT3Sessions } from './t3-local-sessions.js'

// A new opt-in gets a new key. No cached result crosses that boundary, even
// if an earlier query finishes after a pause, disconnect or change of policy.
export const createT3SessionSampler = (wake: () => void, read = readLocalT3Sessions,
  organize = organizeLocalT3Thread) => {
  let active: { key: string; next: number; until: number; acknowledged?: string; reading?: boolean
    operationId?: string; organized?: T3LocalOrganizeReceipt
    sample?: { digest: string; snapshot: T3LocalSnapshot } } | undefined
  const clear = () => { active = undefined }
  const report = (): T3SessionsReport | undefined => {
    if (!active?.sample || active.until <= Date.now()) return undefined
    const { key, sample, acknowledged, organized } = active
    return { key, digest: sample.digest, ...(acknowledged === sample.digest ? {} : { snapshot: sample.snapshot }),
      ...(organized ? { organized } : {}) }
  }
  const accept = (request: unknown, mayOrganize = false) => {
    const parsed = T3SessionsRequestSchema.safeParse(request)
    if (!parsed.success) return clear()
    const { key, digest } = parsed.data
    if (active?.key !== key) active = { key, next: 0, until: 0 }
    const state = active
    state.acknowledged = digest
    const writable = mayOrganize
    const command = parsed.data.organize
    if (mayOrganize && command && state.sample?.snapshot.environmentId === command.environmentId
      && command.id !== state.operationId) {
      state.operationId = command.id
      state.organized = undefined
      void organize(command, { current: () => active === state && state.operationId === command.id }).then(result => {
        if (active !== state || state.operationId !== command.id) return
        state.organized = { id: command.id, result }
        state.next = 0
        wake()
      }).catch(() => {
        if (active !== state || state.operationId !== command.id) return
        state.organized = { id: command.id, result: { ok: false, code: 'unknown' } }
        wake()
      })
    } else if (!command || !mayOrganize) {
      state.operationId = undefined
      state.organized = undefined
    }
    if (state.reading || Date.now() < state.next) return
    state.reading = true
    state.next = Date.now() + 15_000
    void read().catch(() => undefined).then(result => {
      state.reading = false
      if (active !== state || result === 'busy') return
      const snapshot = T3LocalSnapshotSchema.safeParse(result && result.supportsOrganize
        ? { ...result, supportsOrganize: writable } : result)
      state.sample = snapshot.success ? { snapshot: snapshot.data,
        digest: 'sha256:' + createHash('sha256').update(canonicalExecutorJson(snapshot.data)).digest('hex') } : undefined
      state.until = Date.now() + 45_000
      if (state.sample?.digest !== state.acknowledged) wake()
    })
  }
  return { clear, report, accept }
}
