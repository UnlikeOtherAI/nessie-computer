import { drainRequests } from './t3-loopback.js'
import { z } from 'zod'
import { ReaderSetupError, SourceError, type Reader } from './t3-read-client.js'
import { sourceLabel, environment, fromThread, maxLinkedSources, readResult, summary, T3CodeMcpError,
  type Query, type Source, type Target, type Unavailable } from './t3-session-model.js'
import { anchorOf, boundaryOf, eligible, sessionPage, type Batch } from './t3-session-page.js'
import type { Position, Resume } from './t3-session-cursor.js'

const links = z.object({
  environmentId: environment,
  links: z.array(z.object({
    environmentId: environment, label: z.unknown(), status: z.string(),
    expiresAt: z.string().datetime({ offset: true }).nullish(),
  })).max(maxLinkedSources),
})
const nextCursor = z.number().int().nonnegative().nullable()
const total = z.number().int().nonnegative().optional()
const threads = z.object({ threads: z.array(summary).max(100), nextCursor, total })
const projects = z.object({
  projects: z.array(z.object({ id: z.string(), title: z.string(), updatedAt: z.string().nullish() })).max(100),
  nextCursor, total,
})
type Entry = { source: Source; blocked?: Unavailable }

export type Deadline = { signal: AbortSignal; until: number; discoveryUntil?: number }
class AllocationTimeout extends SourceError {
  constructor() { super('unreachable') }
}
export async function bounded<T>(ms: number, work: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal): Promise<T> {
  if (ms <= 0 || parent?.aborted) throw new SourceError('unreachable')
  const controller = new AbortController()
  const signal = parent ? AbortSignal.any([controller.signal, parent]) : controller.signal
  const timer = setTimeout(() => controller.abort(new AllocationTimeout()), ms)
  try {
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason instanceof AllocationTimeout
        ? signal.reason : new SourceError('unreachable')), { once: true })
    })
    return await Promise.race([aborted, work(signal)])
  } finally {
    clearTimeout(timer)
    controller.abort()
    await drainRequests(signal)
  }
}

function within<T>(deadline: Deadline, timeout: number, work: (signal: AbortSignal) => Promise<T>) {
  return bounded(Math.min(timeout, deadline.until - Date.now()), work, deadline.signal)
}

// Resolve on every page and every show, including a reference issued before
// unlink. Never use an address, token, or diagnostic from an environment list.
async function discover(reader: Reader, timeout: number, deadline: Deadline) {
  const discovery = { signal: deadline.signal, until: deadline.discoveryUntil ?? deadline.until }
  const result = links.parse(await within(discovery, timeout, signal =>
    reader.call('t3_environment_links', {}, signal)))
  if (result.environmentId !== reader.local.environmentId) throw new SourceError('restricted')
  const sources = new Map<string, Entry>([[result.environmentId, { source: reader.local }]])
  for (const { environmentId, label, status, expiresAt } of result.links) {
    if (sources.has(environmentId)) throw new SourceError('restricted')
    const blocked = status === 'expired' || (expiresAt && Date.parse(expiresAt) <= Date.now()) ? 'expired'
      : status === 'reachable' ? undefined : status === 'unreachable' ? 'unreachable' : 'restricted'
    sources.set(environmentId, { source: { environmentId, label: sourceLabel(environmentId, label) }, blocked })
  }
  return sources
}

const unavailable = (source: Source, error: unknown): Batch => ({
  source, state: error instanceof SourceError ? error.state : 'unreachable', rows: [],
})

const stalled = (source: Source): Batch => ({ source, rows: [], state: 'partial', stalled: true, changed: true })

// T3 v0.1.16 has live offsets and totals, but no list revision. Retain
// only a digest, never a raw count, project name or thread title.
function threadHead(page: z.infer<typeof threads>) {
  const first = page.threads[0]
  return anchorOf(JSON.stringify([page.total, first?.threadId, first?.updatedAt]))
}

function catalogHead(page: z.infer<typeof projects>) {
  return anchorOf(JSON.stringify([page.total, ...page.projects.map(p => [p.id, p.updatedAt])]))
}

// T3's native cursor is an offset. Reserve the last row to verify that
// offsets have not shifted between calls. Reject gaps and non-progress.
function overlap(cursor: number, count: number, next: number) {
  return count >= 2 && next === cursor + count ? next - 1 : undefined
}

async function listSource(reader: Reader, source: Source, query: Query, position: Position,
  limit: number, signal: AbortSignal, retired: ReadonlySet<string>): Promise<Batch> {
  const { environmentId } = source
  const titles = new Map<string, string>()
  // One page for display names. For a project filter follow its catalog
  // until it matches or ends, within the same per-source deadline. T3
  // returns invalid_request if we ask for threads in an unknown project.
  let projectCursor = 0
  let projectBoundary: string | undefined
  let catalogStart: string | undefined
  const readCatalog = async (cursor: number) => projects.parse(await reader.call('t3_project_list',
    { environmentId, limit: 100, cursor }, signal))
  for (;;) {
    signal.throwIfAborted()
    const catalog = await readCatalog(projectCursor)
    catalogStart ??= catalogHead(catalog)
    if (projectBoundary !== undefined && catalog.projects[0]?.id !== projectBoundary) return stalled(source)
    for (const project of catalog.projects) {
      if (!query.project || project.id === query.project) titles.set(project.id, project.title)
    }
    if (!query.project || titles.has(query.project) || catalog.nextCursor === null) {
      if (projectCursor && catalogHead(await readCatalog(0)) !== catalogStart) return stalled(source)
      if (query.project && !titles.has(query.project)) return { source, rows: [], state: 'complete' }
      break
    }
    const next = overlap(projectCursor, catalog.projects.length, catalog.nextCursor)
    if (next === undefined) return stalled(source)
    projectCursor = next
    projectBoundary = catalog.projects.at(-1)!.id
  }
  const params = {
    environmentId, includeSubagents: true, limit: 100,
    ...(query.project ? { projectId: query.project } : { allProjects: true }),
  }
  let start = position.offset ? position.offset - 1 : 0
  let cursor = start
  let matches = 0
  let restarted = false
  let head = position.head
  let changed = position.changed
  let budget = 5
  const rows: Batch['rows'] = []
  // Both a saved offset and an in-flight boundary must match the first
  // row exactly. A later match can conceal a row that moved ahead of it.
  for (let attempt = 0; attempt < budget; attempt++) {
    signal.throwIfAborted()
    const boundary = rows.at(-1)
    const args = { ...params, cursor }
    const page = threads.parse(await reader.call('t3_thread_list', args, signal))
    if (!cursor) {
      const current = threadHead(page)
      if (head && current !== head) changed = true
      head ??= current
    }
    const first = page.threads[0]
    const expected = boundary ? boundaryOf(boundary.id, boundary.updatedAt) : position.anchor
    if (cursor && (!first || boundaryOf(first.threadId, first.updatedAt) !== expected)) {
      if (restarted) return stalled(source)
      // Allow a rescan of the prior five-page prefix and one page beyond
      // it when a continuation moved. The source deadline still applies.
      if (attempt === 0) budget = 7
      restarted = true
      changed = true
      rows.length = 0
      matches = start = cursor = 0
      continue
    }
    for (const item of boundary ? page.threads.slice(1) : page.threads) {
      if (query.project && item.projectId !== query.project) throw new SourceError('restricted')
      const row = fromThread(source, item, titles.get(item.projectId))
      rows.push(row)
      if (eligible(query, position, row, retired)) matches++
    }
    if (page.nextCursor === null) {
      if (cursor && !changed) {
        const check = threads.parse(await reader.call('t3_thread_list', { ...params, limit: 1, cursor: 0 }, signal))
        if (threadHead(check) !== head) changed = true
      }
      return { source, rows, start, head, changed, state: 'complete' }
    }
    const offset = overlap(cursor, page.threads.length, page.nextCursor)
    if (offset === undefined) return stalled(source)
    cursor = offset
    if (matches > limit) break
  }
  // Rewinding into a continuously changing prefix must not withhold the
  // other sources forever. Only an advancing scan can block the merge.
  const next = start + rows.length
  if (!matches && (restarted || next <= (position.offset ?? 0))) return stalled(source)
  return { source, rows, start, next, head, changed, state: 'complete' }
}

export async function linkedPage(reader: Reader, query: Query, scan: Resume,
  limit: number, deadline: Deadline, timeout = 6500) {
  const local = reader.local.environmentId
  const requested = query.environmentId!
  let sources: Map<string, Entry>
  try {
    sources = await discover(reader, timeout, deadline)
  } catch {
    throw new T3CodeMcpError('t3_links_unavailable', 'T3 Code could not verify linked computers.')
  }
  const missing = [...scan.positions.keys()].filter(id => !sources.has(id))
  const ids = requested === 'all' ? [...missing, ...sources.keys()] : [requested]
  // Keep coverage order independent of scheduling. Computers that lost
  // their time slot run first. Previously timed-out computers run last.
  const priority = (p: Position) => p.deferred || p.waiting ? 0 : p.attempted ? 2 : 1
  const order = ids.map((_, index) => index).sort((a, b) => {
    const left = scan.at(ids[a]!)
    const right = scan.at(ids[b]!)
    return priority(left) - priority(right) || (left.turn ?? 0) - (right.turn ?? 0)
  })
  const batches: Batch[] = []
  let index = 0
  const worker = async () => {
    while (index < ids.length) {
      const slot = order[index++]!
      const id = ids[slot]!
      const entry = sources.get(id)
      const source = entry?.source ?? { environmentId: id, label: 'Unavailable' }
      if (!entry || entry.blocked) {
        batches[slot] = { source, state: entry?.blocked ?? 'restricted', rows: [], removed: !entry }
        continue
      }
      const position = scan.at(id)
      if (position.done) {
        batches[slot] = { source, state: 'complete', rows: [] }
        continue
      }
      if (position.stalled) {
        batches[slot] = stalled(source)
        continue
      }
      const allocation = Math.min(timeout, deadline.until - Date.now())
      if (allocation <= 0) {
        batches[slot] = { source, state: 'unreachable', rows: [], waiting: !position.attempted,
          attempted: position.attempted }
        continue
      }
      try {
        batches[slot] = await bounded(allocation, signal =>
          listSource(reader, source, query, position, limit, signal, scan.retired), deadline.signal)
      } catch (error) {
        const batch = unavailable(source, error)
        if (batch.state === 'unreachable') {
          batch.deferred = error instanceof AllocationTimeout && !position.attempted && allocation < timeout
          batch.attempted = !batch.deferred
        }
        batches[slot] = batch
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(ids.length, 3) }, worker))
  deadline.signal.throwIfAborted()
  return sessionPage(query, scan, local, batches, limit, deadline.signal)
}

export function readFailure(target: Target, error: unknown): never {
  if (error instanceof T3CodeMcpError && ['t3_server_not_running', 't3_page_too_large'].includes(error.code)) throw error
  const detail = error instanceof ReaderSetupError ? error.stage
    : error instanceof SourceError ? error.state : 'unavailable'
  throw new T3CodeMcpError(target.child ? 't3_delegated_child_read_unavailable' : 't3_thread_read_unavailable',
    `The ${target.child ? 'delegated child' : 'standalone thread'} could not be read (${detail}).`)
}

export async function linkedRead(reader: Reader, target: Target, messages: number, deadline: Deadline, timeout = 6500) {
  const { environmentId, threadId } = target
  const entry = environmentId === reader.local.environmentId ? { source: reader.local }
    : (await discover(reader, timeout, deadline)).get(environmentId!)
  if (!entry || entry.blocked) throw new SourceError(entry?.blocked ?? 'restricted')
  // The receiving T3 server reauthorises this exact thread. Never retry a
  // failed remote read against a same-named local thread.
  const result = await within(deadline, timeout, signal => reader.call('t3_thread_read', {
    environmentId, threadId, view: 'messages', limit: messages, runLimit: 1, maxCharsPerItem: 8000,
  }, signal))
  return readResult(target, result, messages, entry.source)
}
