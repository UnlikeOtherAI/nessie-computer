import { createHash } from 'node:crypto'
import { canonicalExecutorJson, legacyT3LocalSnapshot, t3LocalSnapshotContents, T3LocalSnapshotSchema,
  T3SessionsRequestSchema, type T3LocalOrganizeReceipt, type T3LocalSnapshot, type T3SessionsReport,
  type T3ThreadOrganizeResult } from '@nessie/executor-protocol'
import type { LocalCommandPolicy } from './command-policy.js'
import { organizeLocalT3Thread } from './t3-code-organize.js'
import { readLocalT3Sessions } from './t3-local-sessions.js'

const digestOf = (value: unknown) => 'sha256:' + createHash('sha256').update(canonicalExecutorJson(value)).digest('hex')

type Sample = { digest: string; snapshot: T3LocalSnapshot }
type Lease = { key: string; extended: boolean; writable: boolean; next: number; until: number
  acknowledged?: string; reading?: boolean
  operationId?: string; organized?: T3LocalOrganizeReceipt; sample?: Sample }

export const createT3SessionSampler = (wake: () => void, read = readLocalT3Sessions,
  organize = organizeLocalT3Thread) => {
  let active: Lease | undefined
  const clear = () => { active = undefined }
  const report = (mayRead = true): T3SessionsReport | undefined => {
    if (!active || active.until <= Date.now() || !(mayRead && active.sample) && !active.organized) return undefined
    const { key, sample, acknowledged, organized, extended } = active
    return { key, digest: (mayRead ? sample?.digest : undefined) ?? acknowledged ?? digestOf(null),
      ...(mayRead && sample && acknowledged !== sample.digest ? { snapshot: sample.snapshot } : {}),
      ...(extended && organized ? { organized } : {}) }
  }
  const accept = (
    request: unknown, mayOrganize = false, extended = false, policy?: LocalCommandPolicy, mayRead = true,
  ) => {
    const parsed = T3SessionsRequestSchema.safeParse(request)
    if (!parsed.success) return clear()
    const { key, digest } = parsed.data
    if (active?.key !== key || active.extended !== extended) {
      active = { key, extended, writable: false, next: 0, until: 0 }
    }
    const state = active
    state.writable = mayOrganize
    state.acknowledged = digest
    const command = extended ? parsed.data.organize : undefined
    if (command && command.id !== state.operationId) {
      state.operationId = command.id
      state.organized = undefined
      const complete = (result: T3ThreadOrganizeResult) => {
        if (active !== state || state.operationId !== command.id) return
        state.organized = { id: command.id, result }
        state.until = Math.max(state.until, Date.now() + 45_000)
        state.next = 0
        wake()
      }
      if (!mayOrganize) complete({ ok: false, code: 'denied' })
      else if (state.sample?.snapshot.environmentId !== command.environmentId) complete({ ok: false, code: 'gone' })
      else {
        const deadline = performance.now() + (command.remainingMs ?? 25_000)
        const current = () => active === state && state.writable
          && state.operationId === command.id && performance.now() < deadline
        void organize(command, { current, policy }).then(complete).catch(() => complete({ ok: false, code: 'unknown' }))
      }
    } else if (!command) {
      state.operationId = undefined
      state.organized = undefined
    }
    if (!mayRead || state.reading || Date.now() < state.next) return
    state.reading = true
    state.next = Date.now() + 15_000
    void read().catch(() => undefined).then(result => {
      state.reading = false
      if (active !== state || result === 'busy') return
      const snapshot = result && T3LocalSnapshotSchema.safeParse(extended
        ? { ...result, ...(result.supportsOrganize === undefined ? {} : {
          supportsOrganize: result.supportsOrganize && mayOrganize,
        }) } : legacyT3LocalSnapshot(result))
      state.sample = snapshot?.success ? { snapshot: snapshot.data,
        digest: digestOf(t3LocalSnapshotContents(snapshot.data)) } : undefined
      state.until = Date.now() + 45_000
      if (state.sample?.digest !== state.acknowledged) wake()
    })
  }
  const suspendWrites = () => { if (active) active.writable = false }
  return { clear, report, accept, suspendWrites }
}
