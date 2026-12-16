import { createHash } from 'node:crypto'
import { maxCursorLength, type Position, type Resume } from './t3-session-cursor.js'
import { fits, invalid, T3CodeMcpError, type Coverage, type Query, type Row, type Source } from './t3-session-model.js'

export type Batch = {
  source: Source
  state: Coverage['state']
  rows: Row[]
  start?: number
  next?: number
}

// Match T3 v0.1.16's listProjectThreads ordering, including a tie that
// straddles two native pages. Use the source id as the final tie breaker.
const compare = (a: string, b: string) => b.localeCompare(a)
const byActivity = (a: Row, b: Row) =>
  Date.parse(b.activityAt) - Date.parse(a.activityAt)
  || compare(a.id, b.id) || compare(a.environmentId, b.environmentId)

export function eligible(query: Query, position: Position, row: Row) {
  if (query.section !== 'all' && query.section !== row.section) return false
  if (!position.after) return true
  const [time, id] = position.after
  const when = Date.parse(row.activityAt)
  return when < time || (when === time && compare(row.id, id) > 0)
}

export const anchorOf = (id: string) => createHash('sha256').update(id).digest('base64url').slice(0, 16)

function advance(batch: Batch, before: Position, query: Query, emitted: Row[]): Position {
  const { state, rows, start } = batch
  // Don't carry offsets, labels, totals, errors or response data from a blocked
  // source. Keep its previous boundary for a fresh scan after reconnection.
  if (state !== 'complete' && state !== 'partial') return { after: before.after }
  const last = emitted.at(-1)
  const pos: Position = { after: last ? [Date.parse(last.activityAt), last.id] : before.after }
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
  const render = async (size: number) => {
    const rows = sorted.slice(0, size)
    const pending = new Set(sorted.slice(size).map(row => row.environmentId))
    const coverage: Coverage[] = batches.map(({ source, state, next }) => ({
      ...source, state: state === 'complete' && (next !== undefined || pending.has(source.environmentId))
        ? 'partial' : state,
    }))
    let nextCursor: string | null = null
    if (pending.size > 0 || batches.some(batch => batch.next !== undefined)) {
      const positions = new Map<string, Position>()
      for (const batch of batches) {
        const id = batch.source.environmentId
        const emitted = rows.filter(row => row.environmentId === id)
        positions.set(id, advance(batch, scan.at(id), query, emitted))
      }
      nextCursor = await scan.encode(local, positions)
    }
    return {
      complete: coverage.every(item => item.state === 'complete'), coverage, nextCursor,
      environmentId: query.environmentId ?? local,
      ...(query.tool === 't3_list_sessions' ? { rows } : { threads: rows }),
    }
  }
  let low = 0
  let high = Math.min(limit, sorted.length)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const result = await render(mid)
    if (fits(result) && (result.nextCursor?.length ?? 0) <= maxCursorLength) low = mid
    else high = mid - 1
  }
  const result = await render(low)
  if ((!low && sorted.length) || !fits(result) || (result.nextCursor?.length ?? 0) > maxCursorLength) {
    throw new T3CodeMcpError('t3_page_too_large', 'Select one T3 environment to narrow the page.')
  }
  return result
}
