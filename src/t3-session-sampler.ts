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
  acknowledged?: string; reading?: boolean; pending?: boolean; observation: number
  operationId?: string; organized?: T3LocalOrganizeReceipt; sample?: Sample }

export const createT3SessionSampler = (wake: () => void, read = readLocalT3Sessions,
  organize = organizeLocalT3Thread) => {
  let active: Lease | undefined
  const clear = () => { active = undefined }
  const report = (mayRead = true, legacy = false): T3SessionsReport | undefined => {
    if (!active || active.until <= Date.now()) return undefined
    const { key, sample, acknowledged, organized } = active
    const extended = !legacy && active.extended
    const readable = mayRead ? sample?.snapshot : undefined
    const snapshot = readable && (extended ? readable : legacyT3LocalSnapshot(readable))
    if (!snapshot && !(extended && organized)) return undefined
    const digest = snapshot ? (extended ? sample!.digest : digestOf(snapshot)) : acknowledged ?? digestOf(null)
    return { key, digest,
      ...(snapshot && (legacy || acknowledged !== digest) ? { snapshot } : {}),
      ...(extended && organized ? { organized } : {}) }
  }
  const accept = (
    request: unknown, mayOrganize = false, extended = false, policy?: LocalCommandPolicy, mayRead = true,
  ) => {
    const parsed = T3SessionsRequestSchema.safeParse(request)
    if (!parsed.success) {
      // An older replica can omit the lease during fallback. A capable
      // response or a local access change can still invalidate it.
      if (!extended && active && (active.pending || active.organized)) return
      return clear()
    }
    const { key, digest } = parsed.data
    if (active?.key !== key) {
      active = { key, extended, writable: false, next: 0, until: 0, observation: 0 }
    }
    const state = active
    // An old replica can acknowledge the legacy projection while another still owes this receipt.
    state.extended = extended
    state.writable = mayOrganize
    if (digest === undefined && state.acknowledged !== undefined && !state.pending) {
      state.sample = undefined
      state.observation++
      state.next = 0
    }
    state.acknowledged = digest
    const command = extended ? parsed.data.organize : undefined
    if (command && command.id !== state.operationId) {
      state.operationId = command.id
      state.organized = undefined
      state.observation++
      const complete = (result: T3ThreadOrganizeResult) => {
        if (active !== state || state.operationId !== command.id) return
        state.pending = false
        if (result.ok || result.row || result.code === 'unknown') state.sample = undefined
        state.organized = { id: command.id, result }
        state.until = Math.max(state.until, Date.now() + 45_000)
        state.next = 0
        wake()
      }
      if (!mayOrganize) complete({ ok: false, code: 'denied' })
      else if (state.sample && state.sample.snapshot.environmentId !== command.environmentId) {
        complete({ ok: false, code: 'gone' })
      }
      else {
        state.pending = true
        const deadline = performance.now() + (command.remainingMs ?? 25_000)
        const current = () => active === state && state.writable
          && state.operationId === command.id && performance.now() < deadline
        void organize(command, { current, policy }).then(complete).catch(() => complete({ ok: false, code: 'unknown' }))
      }
    } else if (extended && !command && state.organized) {
      state.operationId = undefined
      state.organized = undefined
    }
    if (!mayRead || state.pending || state.reading || Date.now() < state.next) return
    state.reading = true
    const observation = state.observation
    state.next = Date.now() + 15_000
    void read().catch(() => undefined).then(result => {
      state.reading = false
      if (active !== state || state.observation !== observation) return
      if (!result || result === 'busy') { state.next = Date.now() + 3_000; return }
      const snapshot = T3LocalSnapshotSchema.safeParse(
        { ...result, ...(result.supportsOrganize === undefined ? {} : {
          supportsOrganize: result.supportsOrganize && mayOrganize,
        }) })
      if (!snapshot.success) return
      state.sample = { snapshot: snapshot.data,
        digest: digestOf(t3LocalSnapshotContents(snapshot.data)) }
      state.until = Date.now() + 45_000
      if (state.sample?.digest !== state.acknowledged) wake()
    })
  }
  const suspendWrites = () => { if (active) active.writable = false }
  return { clear, report, accept, suspendWrites }
}
