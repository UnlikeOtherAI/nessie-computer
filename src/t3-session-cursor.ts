import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { linkSync, readdirSync, unlinkSync } from 'node:fs'
import { lstat, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { assertOwnerOnlyStatePath, ensureOwnerOnlyStateDirectory, secureOwnerOnlyStateFile } from './state-security.js'
import { invalid, T3CodeMcpError, type Coverage, type Query } from './t3-session-model.js'

const stateDirectory = () => join(homedir(), '.local', 'state', 'nessie-t3-reader')
const lifetime = 60 * 60 * 1000
const stateLimit = 512 * 1024
const storageError = () => new T3CodeMcpError('t3_cursor_storage_unavailable',
  'T3 continuation storage is unavailable.')

// Publish only complete owner-private bytes. Concurrent readers either win
// the link or find the winner's complete file, never a partially written key.
async function withDraft(path: string, data: Buffer, signal: AbortSignal | undefined,
  commit: (temporary: string) => void | Promise<void>) {
  signal?.throwIfAborted()
  const temporary = path + '.' + randomBytes(16).toString('hex')
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: 'wx' })
    await secureOwnerOnlyStateFile(temporary)
    signal?.throwIfAborted()
    await commit(temporary)
  } finally { await unlink(temporary).catch(() => undefined) }
}

// Commit in one event-loop turn so cancellation cannot interleave a
// deletion and the new hard link.
function publish(path: string, temporary: string, evict: string[] = []) {
  for (const file of evict) {
    try { unlinkSync(file) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  try { linkSync(temporary, path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

async function ensureFile(path: string, create: () => Buffer, signal?: AbortSignal) {
  try { await assertOwnerOnlyStatePath(path, 'file') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await withDraft(path, create(), signal, temporary => publish(path, temporary))
    await assertOwnerOnlyStatePath(path, 'file')
  }
}

export async function cursorKey(directory = stateDirectory()) {
  try {
    const path = join(await ensureOwnerOnlyStateDirectory(directory), 'cursor.key')
    await ensureFile(path, () => randomBytes(32))
    if ((await lstat(path)).size !== 32) throw storageError()
    const key = await readFile(path)
    if (key.length !== 32) throw storageError()
    return key
  } catch { throw storageError() }
}

export type Position = {
  offset?: number; anchor?: string; after?: [number, string]; seen?: Set<string>; done?: boolean
  stalled?: boolean; deferred?: boolean; attempted?: boolean; waiting?: boolean; turn?: number
  head?: string; changed?: boolean
}
type Progress = { idle?: number; round?: number; retired?: string[]; omitted?: boolean }
type Entry = [string, Omit<Position, 'seen'> & { seen?: string[] }]
type Report = [string, Coverage['state'] | NonNullable<Coverage['reason']>]
type Payload = [number, string, Report[] | string[] | number, Entry[], string[]?, Progress?]
const prefix = 'nessie_'
const handle = 'nessie_page_'
export const maxCursorLength = 8000
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')

// Use SQLite's cross-process writer lock without storing session data in it.
// The OS releases it on process death, so stale files cannot block progress.
// Retry asynchronously to let an in-process writer finish its filesystem work.
async function pageLock(path: string, until: number, signal?: AbortSignal) {
  const { DatabaseSync } = await import('node:sqlite')
  await assertOwnerOnlyStatePath(path, 'file')
  signal?.throwIfAborted()
  const db = new DatabaseSync(path, { allowExtension: false })
  try {
    for (;;) {
      signal?.throwIfAborted()
      if (performance.now() >= until) throw storageError()
      try {
        db.exec('BEGIN IMMEDIATE')
        return db
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error
        await delay(20, undefined, { signal })
      }
    }
  } catch (error) {
    db.close()
    throw error
  }
}

const isPage = (file: string) => /^[a-f0-9]{64}\.page$/u.test(file)
const pageNames = (files: string[]) => files.filter(isPage).sort().join(',')

async function planEvictions(dir: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const evict: string[] = []
  const pages: Array<{ path: string; time: number }> = []
  const cutoff = Date.now() - lifetime
  const files = await readdir(dir)
  for (const file of files) {
    signal?.throwIfAborted()
    const page = isPage(file)
    const draft = /^(?:cursor\.key|pages\.lock|[a-f0-9]{64}\.page)\.[a-f0-9]{32}$/u.test(file)
    if (!page && !draft) continue
    const path = join(dir, file)
    try {
      const info = await lstat(path)
      if (info.mtimeMs <= cutoff || !info.isFile()) evict.push(path)
      else if (page) pages.push({ path, time: info.mtimeMs })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  pages.sort((a, b) => b.time - a.time)
  return { names: pageNames(files), evict: evict.concat(pages.slice(127).map(page => page.path)) }
}

async function retain(directory: string, data: Buffer, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (data.length > stateLimit) throw storageError()
  try {
    const dir = await ensureOwnerOnlyStateDirectory(directory)
    const lockPath = join(dir, 'pages.lock')
    await ensureFile(lockPath, () => Buffer.alloc(0), signal)
    const id = digest(data)
    const path = join(dir, id + '.page')
    let plan = await planEvictions(dir, signal)
    await withDraft(path, data, signal, async temporary => {
      const until = performance.now() + 5000
      for (;;) {
        const lock = await pageLock(lockPath, until, signal)
        try {
          signal?.throwIfAborted()
          // Pages are immutable and content-addressed. A competing publisher
          // changes their names. Replan outside the lock if it won the race.
          if (pageNames(readdirSync(dir)) === plan.names) return publish(path, temporary, plan.evict)
        } finally { lock.close() }
        plan = await planEvictions(dir, signal)
      }
    })
    return handle + id
  } catch {
    signal?.throwIfAborted()
    throw storageError()
  }
}

async function unpack(cursor: string, directory: string) {
  if (cursor.startsWith(handle)) {
    const id = cursor.slice(handle.length)
    const path = join(directory, id + '.page')
    await assertOwnerOnlyStatePath(path, 'file')
    const info = await lstat(path)
    if (!info.isFile() || info.size > stateLimit) invalid('cursor')
    const data = await readFile(path)
    if (digest(data) !== id) invalid('cursor')
    return data
  }
  const data = Buffer.from(cursor.slice(prefix.length), 'base64url')
  if (data.length < 29 || prefix + data.toString('base64url') !== cursor) invalid('cursor')
  return data
}

export async function resume(query: Query, cursor: unknown, getKey?: () => Promise<Buffer>,
  directory = stateDirectory()) {
  const binding = Buffer.from(JSON.stringify(['t3-sessions-v2', query]))
  const load = getKey ?? (() => cursorKey(directory))
  let key: Buffer | undefined
  let local: string | undefined
  let issued = Date.now()
  let progress: Progress = {}
  const covered = new Map<string, Report[1]>()
  let limited = new Set<string>()
  let positions = new Map<string, Position>()
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length > maxCursorLength || !cursor.startsWith(prefix)) invalid('cursor')
    if (cursor.startsWith(handle) && !/^[a-f0-9]{64}$/u.test(cursor.slice(handle.length))) invalid('cursor')
    key = await load()
    try {
      const bytes = await unpack(cursor, directory)
      const decoder = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      decoder.setAAD(binding)
      decoder.setAuthTag(bytes.subarray(-16))
      const plain = Buffer.concat([decoder.update(bytes.subarray(12, -16)), decoder.final()])
      const [iat, id, reported, entries, history, saved] = JSON.parse(plain.toString('utf8')) as Payload
      if (!Number.isSafeInteger(iat) || iat > issued || issued - iat >= lifetime) invalid('cursor')
      issued = iat
      local = id
      progress = saved ?? {}
      // Earlier cursors recorded only an index or IDs. Re-emit their
      // coverage once since the last reported state cannot be inferred.
      if (Array.isArray(reported)) {
        for (const entry of reported) if (Array.isArray(entry)) covered.set(entry[0], entry[1])
      }
      limited = new Set(history)
      positions = new Map(entries.map(([id, pos]) => [id, { ...pos, seen: new Set(pos.seen) }]))
    } catch { invalid('cursor') }
  }
  return {
    local, positions, covered, limited, idle: progress.idle ?? 0, round: progress.round ?? 0,
    retired: new Set(progress.retired), omitted: progress.omitted,
    at: (id: string): Position => positions.get(id) ?? {},
    async encode(id: string, next: Map<string, Position>, reported = covered, counters = progress) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key ??= await load(), nonce)
      cipher.setAAD(binding)
      const history = new Set([...limited].filter(id => next.has(id)))
      const entries: Entry[] = [...next].map(([source, pos]) =>
        [source, { ...pos, seen: pos.seen?.size ? [...pos.seen] : undefined }])
      const serialize = () => JSON.stringify(
        [issued, id, reported.size ? [...reported] : 0, entries, [...history], counters] satisfies Payload)
      let plain = serialize()
      // Keep every ordering boundary. A very long live scan can outgrow its
      // exact replay history. Continue with a recent window and explicitly
      // mark affected sources partial for the remainder of this scan.
      if (Buffer.byteLength(plain) + 28 > stateLimit) {
        for (const [source, pos] of entries) {
          if (!pos.seen || pos.seen.length <= 64) continue
          history.add(source)
          pos.seen = pos.seen.slice(-64)
        }
        plain = serialize()
      }
      const bytes = Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
      return {
        overflow: bytes.length > stateLimit,
        limited: history,
        inline: prefix + bytes.toString('base64url'),
        handle: handle + digest(bytes),
        save: (signal?: AbortSignal) => retain(directory, bytes, signal),
      }
    },
  }
}
export type Resume = Awaited<ReturnType<typeof resume>>
