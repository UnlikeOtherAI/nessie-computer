import { createHash } from 'node:crypto'
import { maxCursorLength, type Position, type Resume } from './t3-session-cursor.js'
import { fits, invalid, T3CodeMcpError, type Coverage, type Query, type Row, type Source } from './t3-session-model.js'

export type Batch = {
  source: Source
  state: Coverage['state']
  rows: Row[]
  start?: number
  next?: number
  stalled?: boolean
  deferred?: boolean
  attempted?: boolean
}

// Match T3 v0.1.16's listProjectThreads ordering, including a tie that
// straddles two native pages. Use the source id as the final tie breaker.
const compare = (a: string, b: string) => b.localeCompare(a)
const byActivity = (a: Row, b: Row) =>
  Date.parse(b.activityAt) - Date.parse(a.activityAt)
  || compare(a.id, b.id) || compare(a.environmentId, b.environmentId)

export function eligible(query: Query, position: Position, row: Row) {
  if (query.section !== 'all' && query.section !== row.section) return false
  if (position.seen?.has(anchorOf(row.id))) return false
  if (!position.after) return true
  const [time, id] = position.after
  const when = Date.parse(row.activityAt)
  return when < time || (when === time && compare(row.id, id) > 0)
}

export const anchorOf = (id: string) => createHash('sha256').update(id).digest('base64url').slice(0, 16)

function advance(batch: Batch, before: Position, query: Query, emitted: Row[], pending: boolean): Position {
  const { state, rows, start } = batch
  // Don't carry offsets, labels, totals, errors or response data from a blocked
  // source. Keep its previous boundary for a fresh scan after reconnection.
  if (before.done || (state === 'complete' && batch.next === undefined && !pending)) return { done: true }
  if (batch.stalled || before.stalled) return { stalled: true }
  if (state !== 'complete' && state !== 'partial') return {
    after: before.after, seen: before.seen, deferred: batch.deferred, attempted: batch.attempted,
  }
  const last = emitted.at(-1)
  const seen = new Set(before.seen)
  for (const row of emitted) seen.add(anchorOf(row.id))
  const pos: Position = { after: last ? [Date.parse(last.activityAt), last.id] : before.after, seen }
  if (start === undefined) return pos
  // A byte-trimmed row must be fetched again. Only pass rows actually emitted,
  // rows already covered by the watermark, and rows outside this filter.
  const first = rows.findIndex(row => eligible(query, pos, row))
  const consumed = first < 0 ? rows.length : first
  if (consumed) {
    pos.offset = start + consumed
    pos.anchor = anchorOf(rows[consumed - 1]!.id)
  }
  return pos
}

export async function sessionPage(query: Query, scan: Resume, local: string, batches: Batch[], limit: number) {
  if (scan.local && scan.local !== local) invalid('cursor')
  const candidates = new Map<string, Row>()
  for (const { source, rows } of batches) {
    const position = scan.at(source.environmentId)
    for (const row of rows) {
      if (eligible(query, position, row)) candidates.set(source.environmentId + ':' + row.id, row)
    }
  }
  const sorted = [...candidates.values()].sort(byActivity)
  // If discovery used the whole deadline, end with incomplete coverage.
  // Only defer when this round actually gave another source a turn.
  const rotate = batches.some(b => b.deferred) && batches.some(b => {
    const before = scan.at(b.source.environmentId)
    return (!before.done && b.state === 'complete') || (b.attempted && !before.attempted)
  })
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
    const all: Coverage[] = batches.map(({ source, state, next }) => ({
      ...source, state: state === 'complete' && (next !== undefined || pending.has(source.environmentId)
        || scan.limited.has(source.environmentId))
        ? 'partial' : state,
    }))
    const more = rotate || pending.size > 0 || batches.some(batch => batch.next !== undefined)
    const complete = all.every(item => item.state === 'complete')
    const sidebar = query.tool === 't3_list_sessions'
    const total = sidebar && !query.environmentId && batches.every(b => b.state === 'complete')
      ? new Set(batches.flatMap(b => b.rows.map(row => row.id))).size : undefined
    const result = {
      complete, coverage: all, nextCursor: null as string | null,
      ...(scan.limited.size ? { reason: 'history_limit' } : {}),
      environmentId: query.environmentId ?? local, ...(total === undefined ? {} : { total }),
      ...(sidebar ? { rows } : { threads: rows }),
    }
    // Try the full directory first. If necessary paginate coverage, leaving
    // enough space for at least one compact row and the continuation handle.
    const covered = new Set(scan.covered)
    let continues = false
    if (covered.size || !fits({ ...result, nextCursor: more ? 'x'.repeat(80) : null,
      reason: more ? 'history_limit' : result.reason })) {
      if (size > 1) return undefined
      result.coverage = []
      for (const entry of all) {
        if (covered.has(entry.environmentId)) continue
        result.coverage.push(entry)
        if (!fits({ ...result, nextCursor: 'x'.repeat(80), coverageContinues: true, reason: 'history_limit' })) {
          result.coverage.pop()
          continues = true
          break
        }
        covered.add(entry.environmentId)
      }
    }
    if (!more && !continues) return { result }
    result.complete = false
    if (continues) Object.assign(result, { coverageContinues: true })
    const positions = new Map<string, Position>()
    for (const batch of batches) {
      const id = batch.source.environmentId
      const emitted = rows.filter(row => row.environmentId === id)
      positions.set(id, advance(batch, scan.at(id), query, emitted, pending.has(id)))
    }
    const token = await scan.encode(local, positions, continues ? covered : 0)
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
  if (page.save) await page.save()
  return page.result
}
