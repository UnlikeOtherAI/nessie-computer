import { createHash } from 'node:crypto'
import { maxCursorLength, type Position, type Resume } from './t3-session-cursor.js'
import { fits, invalid, maxLinkedSources, T3CodeMcpError,
  type Coverage, type Query, type Row, type Source } from './t3-session-model.js'

export type Batch = {
  source: Source
  state: Coverage['state']
  rows: Row[]
  start?: number
  next?: number
  stalled?: boolean
  deferred?: boolean
  attempted?: boolean
  waiting?: boolean
  removed?: boolean
  head?: string
  changed?: boolean
}

// Match T3 v0.1.16's listProjectThreads ordering, including a tie that
// straddles two native pages. Use the source id as the final tie breaker.
const compare = (a: string, b: string) => b.localeCompare(a)
const byActivity = (a: Row, b: Row) =>
  Date.parse(b.activityAt) - Date.parse(a.activityAt)
  || compare(a.id, b.id) || compare(a.environmentId, b.environmentId)

export function eligible(query: Query, position: Position, row: Row, retired?: ReadonlySet<string>) {
  if (query.section !== 'all' && query.section !== row.section) return false
  if (position.seen?.has(anchorOf(row.id))) return false
  if (retired?.size && retired.has(retiredKey(row.environmentId, anchorOf(row.id)))) return false
  if (!position.after) return true
  const [time, id] = position.after
  const when = Date.parse(row.activityAt)
  return when < time || (when === time && compare(row.id, id) > 0)
}

export const anchorOf = (id: string) => createHash('sha256').update(id).digest('base64url').slice(0, 16)
export const boundaryOf = (id: string, time: string) => anchorOf(JSON.stringify([id, time]))
const retiredKey = (id: string, fingerprint: string) => anchorOf(JSON.stringify([id, fingerprint]))

function advance(batch: Batch, scan: Resume, query: Query, emitted: Row[], pending: boolean): Position {
  const { state, rows, start } = batch
  const before = scan.at(batch.source.environmentId)
  const changed = before.changed || batch.changed
  // Don't carry offsets, labels, totals, errors or response data from a blocked
  // source. Keep its previous boundary for a fresh scan after reconnection.
  if (before.done) return before
  if (batch.stalled || before.stalled) return { stalled: true, changed, seen: before.seen }
  if (state !== 'complete' && state !== 'partial') return {
    after: before.after, seen: before.seen, head: before.head, deferred: batch.deferred, attempted: batch.attempted,
    waiting: batch.waiting, turn: batch.deferred ? scan.round + 1 : before.turn, changed,
  }
  const last = emitted.at(-1)
  const seen = new Set(before.seen)
  for (const row of emitted) seen.add(anchorOf(row.id))
  if (state === 'complete' && batch.next === undefined && !pending) return { done: true, seen, changed }
  const pos: Position = { after: last ? [Date.parse(last.activityAt), last.id] : before.after, seen,
    head: batch.head, changed }
  if (start === undefined) return pos
  // A byte-trimmed row must be fetched again. Only pass rows actually emitted,
  // rows already covered by the watermark, and rows outside this filter.
  const first = rows.findIndex(row => eligible(query, pos, row, scan.retired))
  const consumed = first < 0 ? rows.length : first
  if (consumed) {
    pos.offset = start + consumed
    const boundary = rows[consumed - 1]!
    pos.anchor = boundaryOf(boundary.id, boundary.updatedAt)
  }
  return pos
}

export async function sessionPage(query: Query, scan: Resume, local: string, batches: Batch[], limit: number,
  signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (scan.local && scan.local !== local) invalid('cursor')
  const candidates = new Map<string, Row>()
  for (const { source, rows } of batches) {
    const position = scan.at(source.environmentId)
    for (const row of rows) {
      if (eligible(query, position, row, scan.retired)) candidates.set(source.environmentId + ':' + row.id, row)
    }
  }
  const sorted = [...candidates.values()].sort(byActivity)
  const rotate = batches.some(b => b.deferred || b.waiting)
  // Once a source's fetched rows run out its next unseen match could
  // precede any other source's head. Stop the merge there. An empty filtered
  // batch still advances its native scan without skipping another source's row.
  let available = sorted.length
  for (const batch of batches) {
    if (batch.next === undefined) continue
    let last = sorted.length - 1
    while (last >= 0 && sorted[last]!.environmentId !== batch.source.environmentId) last--
    available = Math.min(available, last + 1)
  }
  const render = async (size: number) => {
    const rows = sorted.slice(0, size)
    const pending = new Set(sorted.slice(size).map(row => row.environmentId))
    const advanced = batches.some(b => {
      const id = b.source.environmentId
      const before = scan.at(id)
      // An unconsumed matching head holds the offset back even when the
      // upstream fetch returned many more rows.
      return (!pending.has(id) && b.next !== undefined && b.next > (before.offset ?? 0))
        || (!before.done && b.state === 'complete' && b.next === undefined && !pending.has(id))
        || (b.stalled && !before.stalled)
        || (b.attempted && !before.attempted)
    })
    const idle = rotate && !size && !advanced ? scan.idle + 1 : 0
    const deadline = idle >= 3
    const all: Coverage[] = batches.map(({ source, state, next, changed, deferred, waiting }) => {
      if (deadline && (deferred || waiting)) return { ...source, state: 'partial', reason: 'deadline' }
      if ((state === 'complete' || state === 'partial') && (changed || scan.at(source.environmentId).changed)) {
        return { ...source, state: 'partial', reason: 'changed_during_scan' }
      }
      return { ...source, state: state === 'complete' && (next !== undefined || pending.has(source.environmentId)
        || scan.limited.has(source.environmentId)) ? 'partial' : state }
    })
    const more = rotate || pending.size > 0 || batches.some(batch => batch.next !== undefined)
    const complete = !scan.omitted && all.every(item => item.state === 'complete')
    const reason = deadline ? 'deadline' : all.some(c => c.reason === 'changed_during_scan')
      ? 'changed_during_scan' : scan.limited.size ? 'history_limit' : undefined
    const sidebar = query.tool === 't3_list_sessions'
    const total = sidebar && !query.environmentId && batches.every(b => b.state === 'complete')
      ? new Set(batches.flatMap(b => b.rows.map(row => row.id))).size : undefined
    const result = {
      complete, coverage: all, nextCursor: null as string | null,
      ...(reason ? { reason } : {}),
      environmentId: query.environmentId ?? local, ...(total === undefined ? {} : { total }),
      ...(sidebar ? { rows } : { threads: rows }),
    }
    // Try the full directory first. If necessary paginate coverage, leaving
    // enough space for at least one compact row and the continuation handle.
    const covered = new Map(scan.covered)
    let continues = false
    if (covered.size || !fits({ ...result, nextCursor: more ? 'x'.repeat(80) : null,
      reason: more ? 'changed_during_scan' : result.reason })) {
      if (size > 1) return undefined
      result.coverage = []
      for (const entry of all) {
        const report = entry.reason ?? entry.state
        if (covered.get(entry.environmentId) === report) continue
        result.coverage.push(entry)
        if (!fits({ ...result, nextCursor: 'x'.repeat(80), coverageContinues: true, reason: 'changed_during_scan' })) {
          result.coverage.pop()
          continues = true
          break
        }
        covered.set(entry.environmentId, report)
      }
    }
    if (deadline && continues) result.reason = 'coverage_limit'
    if (deadline || (!more && !continues)) return { result }
    result.complete = false
    const positions = new Map<string, Position>()
    const retired = new Set(scan.retired)
    let omitted = scan.omitted
    for (const batch of batches) {
      const id = batch.source.environmentId
      if (batch.removed && (covered.get(id) === 'restricted' ||
        result.coverage.some(entry => entry.environmentId === id && entry.state === 'restricted'))) {
        // Drop the computer after reporting its removal. Keep only opaque
        // fingerprints of emitted rows so a relink cannot replay them.
        covered.delete(id)
        omitted = true
        for (const fingerprint of scan.at(id).seen ?? []) retired.add(retiredKey(id, fingerprint))
        continue
      }
      const emitted = rows.filter(row => row.environmentId === id)
      positions.set(id, advance(batch, scan, query, emitted, pending.has(id)))
    }
    const token = await scan.encode(local, positions, covered, {
      idle, round: scan.round + 1, retired: [...retired], omitted,
    })
    // One current directory plus a full prior directory is the maximum
    // backlog. Faster churn cannot be represented faithfully in this scan.
    if (positions.size > 1 + 2 * maxLinkedSources || token.overflow) {
      result.reason = 'coverage_limit'
      return { result }
    }
    if (continues) Object.assign(result, { coverageContinues: true })
    if (token.limited.size) {
      result.reason = 'history_limit'
      for (const entry of result.coverage) {
        if (entry.state === 'complete' && token.limited.has(entry.environmentId)) entry.state = 'partial'
      }
    }
    result.nextCursor = token.inline
    if (token.inline.length <= maxCursorLength && fits(result)) return { result }
    // Keep ordinary continuations self-contained. Move large encrypted
    // histories off the wire only when shrinking the page cannot suffice.
    if (size > 1 && token.inline.length < 4500) return undefined
    result.nextCursor = token.handle
    return { result, save: token.save }
  }
  let low = 0
  let high = Math.min(limit, available)
  // A final page needs no continuation. Check it directly since dropping
  // that metadata can make it smaller than the page with one fewer row.
  if (high === sorted.length && high > 0) {
    const last = await render(high)
    if (last && !last.result.nextCursor && fits(last.result)) return last.result
  }
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const page = await render(mid)
    if (page && fits(page.result)) low = mid
    else high = mid - 1
  }
  const page = await render(low)
  if (!page || (!low && available) || !fits(page.result)) {
    throw new T3CodeMcpError('t3_page_too_large', 'The T3 session metadata exceeds the response limit.')
  }
  if (page.save) await page.save(signal)
  return page.result
}
