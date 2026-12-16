import { z } from 'zod'
import { SourceError, type Reader } from './t3-read-client.js'
import { displayText, environment, fromThread, readResult, summary, T3CodeMcpError,
  type Query, type Source, type Target, type Unavailable } from './t3-session-model.js'
import { anchorOf, eligible, sessionPage, type Batch } from './t3-session-page.js'
import type { Position, Resume } from './t3-session-cursor.js'

const links = z.object({
  environmentId: environment,
  links: z.array(z.object({
    environmentId: environment, label: z.string().min(1).max(256).transform(displayText), status: z.string(),
    expiresAt: z.string().datetime({ offset: true }).nullish(),
  })).max(128),
})
const nextCursor = z.number().int().nonnegative().nullable()
const threads = z.object({ threads: z.array(summary).max(100), nextCursor })
const projects = z.object({
  projects: z.array(z.object({ id: z.string(), title: z.string() })).max(100), nextCursor,
})
type Entry = { source: Source; blocked?: Unavailable }

export async function bounded<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([work(controller.signal), new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new SourceError('unreachable')) }, ms)
    })])
  } finally { clearTimeout(timer) }
}

// Resolve on every page and every show, including a reference issued before
// unlink. Never use an address, token, or diagnostic from an environment list.
async function discover(reader: Reader, timeout: number) {
  const result = links.parse(await bounded(timeout, signal => reader.call('t3_environment_links', {}, signal)))
  if (result.environmentId !== reader.local.environmentId) throw new SourceError('restricted')
  const sources = new Map<string, Entry>([[result.environmentId, { source: reader.local }]])
  for (const { environmentId, label, status, expiresAt } of result.links) {
    if (sources.has(environmentId)) throw new SourceError('restricted')
    const blocked = status === 'expired' || (expiresAt && Date.parse(expiresAt) <= Date.now()) ? 'expired'
      : status === 'reachable' ? undefined : status === 'unreachable' ? 'unreachable' : 'restricted'
    sources.set(environmentId, { source: { environmentId, label }, blocked })
  }
  return sources
}

const unavailable = (source: Source, error: unknown): Batch => ({
  source, state: error instanceof SourceError ? error.state : 'unreachable', rows: [],
})

async function listSource(reader: Reader, source: Source, query: Query, position: Position,
  limit: number, signal: AbortSignal): Promise<Batch> {
  const { environmentId } = source
  const titles = new Map<string, string>()
  // Limit the name lookup to one page. Further projects still have their
  // source's project ID. Never project project roots or extra metadata.
  const catalog = projects.parse(await reader.call('t3_project_list', { environmentId, limit: 100 }, signal))
  for (const project of catalog.projects) titles.set(project.id, project.title)
  const params = {
    environmentId, includeSubagents: true, limit: 100,
    ...(query.project ? { projectId: query.project } : { allProjects: true }),
  }
  let start = position.offset ? position.offset - 1 : 0
  let cursor = start
  let matches = 0
  const rows: Batch['rows'] = []
  // Recheck the previous boundary. Native cursors are offsets, so an insert
  // or removal before it (including after a reconnect) requires a fresh scan.
  for (let attempt = 0; attempt < 5; attempt++) {
    const args = { ...params, cursor }
    const page = threads.parse(await reader.call('t3_thread_list', args, signal))
    if (attempt === 0 && start > 0 && anchorOf(page.threads[0]?.threadId ?? '') !== position.anchor) {
      start = cursor = 0
      continue
    }
    for (const item of page.threads) {
      if (query.project && item.projectId !== query.project) throw new SourceError('restricted')
      const row = fromThread(source, item, titles.get(item.projectId))
      rows.push(row)
      if (eligible(query, position, row)) matches++
    }
    if (page.nextCursor === null) return { source, rows, start, state: 'complete' }
    if (page.nextCursor <= cursor || !page.threads.length) throw new SourceError('unreachable')
    cursor = page.nextCursor
    if (matches > limit) break
  }
  return { source, rows, start, next: cursor, state: 'complete' }
}

export async function linkedPage(reader: Reader, query: Query, scan: Resume,
  limit: number, until: number, timeout = 6500) {
  const local = reader.local.environmentId
  const requested = query.environmentId!
  let sources: Map<string, Entry>
  try {
    sources = await discover(reader, timeout)
  } catch {
    throw new T3CodeMcpError('t3_links_unavailable', 'T3 Code could not verify linked computers.')
  }
  const ids = requested === 'all' ? [...new Set([...sources.keys(), ...scan.positions.keys()])] : [requested]
  const batches: Batch[] = []
  let index = 0
  const worker = async () => {
    while (index < ids.length) {
      const slot = index++
      const id = ids[slot]!
      const entry = sources.get(id)
      const source = entry?.source ?? { environmentId: id, label: 'Unavailable' }
      if (!entry || entry.blocked) {
        batches[slot] = { source, state: entry?.blocked ?? 'restricted', rows: [] }
        continue
      }
      const ms = Math.min(timeout, until - Date.now())
      try {
        if (ms <= 0) throw new SourceError('unreachable')
        batches[slot] = await bounded(ms, signal => listSource(reader, source, query, scan.at(id), limit, signal))
      } catch (error) { batches[slot] = unavailable(source, error) }
    }
  }
  await Promise.all(Array.from({ length: Math.min(ids.length, 3) }, worker))
  return sessionPage(query, scan, local, batches, limit)
}

export function readFailure(target: Target, error: unknown): never {
  const detail = error instanceof SourceError ? error.state : 'unavailable'
  throw new T3CodeMcpError(target.child ? 't3_delegated_child_read_unavailable' : 't3_thread_read_unavailable',
    `The ${target.child ? 'delegated child' : 'standalone thread'} could not be read (${detail}).`)
}

export async function linkedRead(reader: Reader, target: Target, messages: number, timeout = 6500) {
  const { environmentId, threadId } = target
  const entry = environmentId === reader.local.environmentId ? { source: reader.local }
    : (await discover(reader, timeout)).get(environmentId!)
  if (!entry || entry.blocked) throw new SourceError(entry?.blocked ?? 'restricted')
  // The receiving T3 server reauthorises this exact thread. Never retry a
  // failed remote read against a same-named local thread.
  const result = await bounded(timeout, signal => reader.call('t3_thread_read', {
    environmentId, threadId, view: 'messages', limit: messages, runLimit: 1, maxCharsPerItem: 12_000,
  }, signal))
  return readResult(target, result, messages, entry.source)
}
