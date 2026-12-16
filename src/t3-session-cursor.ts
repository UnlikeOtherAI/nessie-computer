import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { link, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { assertOwnerOnlyStatePath, ensureOwnerOnlyStateDirectory, secureOwnerOnlyStateFile } from './state-security.js'
import { invalid, T3CodeMcpError, type Query } from './t3-session-model.js'

const stateDirectory = () => join(homedir(), '.local', 'state', 'nessie-t3-reader')
const lifetime = 60 * 60 * 1000

// Publish only complete owner-private bytes. Concurrent readers either win
// the link or find the winner's complete file, never a partially written key.
async function publish(path: string, data: Buffer) {
  const temporary = path + '.' + randomBytes(16).toString('hex')
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: 'wx' })
    await secureOwnerOnlyStateFile(temporary)
    try { await link(temporary, path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  } finally { await unlink(temporary).catch(() => undefined) }
}

export async function cursorKey(directory = stateDirectory()) {
  const path = join(await ensureOwnerOnlyStateDirectory(directory), 'cursor.key')
  try { await assertOwnerOnlyStatePath(path, 'file') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await publish(path, randomBytes(32))
    await assertOwnerOnlyStatePath(path, 'file')
  }
  const key = await readFile(path)
  if (key.length !== 32) throw new Error('Invalid T3 cursor key')
  return key
}

export type Position = {
  offset?: number; anchor?: string; after?: [number, string]; seen?: Set<string>; done?: boolean
}
type Payload = [number, string, number, [string, Omit<Position, 'seen'> & { seen?: string[] }][]]
const prefix = 'nessie_'
const handle = 'nessie_page_'
export const maxCursorLength = 8000
const stateLimit = 512 * 1024
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')

// Small pages are self-contained. For large histories retain only encrypted
// positions and fingerprints, so deduplication survives a process restart
// without consuming the entire JSON budget. No session content or grants.
async function retain(directory: string, data: Buffer) {
  if (data.length > stateLimit) throw new T3CodeMcpError('t3_page_too_large', 'Start a fresh T3 list.')
  const dir = await ensureOwnerOnlyStateDirectory(directory)
  const files = (await readdir(dir)).filter(file => /^[a-f0-9]{64}\.page$/u.test(file))
  const pages = await Promise.all(files.map(async file => {
    const path = join(dir, file)
    return { path, time: (await stat(path).catch(() => undefined))?.mtimeMs ?? 0 }
  }))
  pages.sort((a, b) => b.time - a.time)
  for (const [i, page] of pages.entries()) {
    if (i >= 127 || page.time < Date.now() - lifetime) await unlink(page.path).catch(() => undefined)
  }
  const id = digest(data)
  await publish(join(dir, id + '.page'), data)
  return handle + id
}

async function unpack(cursor: string, directory: string) {
  if (cursor.startsWith(handle)) {
    const id = cursor.slice(handle.length)
    if (!/^[a-f0-9]{64}$/u.test(id)) invalid('cursor')
    const path = join(directory, id + '.page')
    await assertOwnerOnlyStatePath(path, 'file')
    if ((await stat(path)).size > stateLimit) invalid('cursor')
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
  let coverageOffset = 0
  let positions = new Map<string, Position>()
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length > maxCursorLength || !cursor.startsWith(prefix)) invalid('cursor')
    key = await load()
    try {
      const bytes = await unpack(cursor, directory)
      const decoder = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      decoder.setAAD(binding)
      decoder.setAuthTag(bytes.subarray(-16))
      const plain = Buffer.concat([decoder.update(bytes.subarray(12, -16)), decoder.final()])
      const [iat, id, offset, entries] = JSON.parse(plain.toString('utf8')) as Payload
      if (!Number.isSafeInteger(iat) || iat > issued || issued - iat >= lifetime) invalid('cursor')
      issued = iat
      local = id
      coverageOffset = offset
      positions = new Map(entries.map(([id, pos]) => [id, { ...pos, seen: new Set(pos.seen) }]))
    } catch { invalid('cursor') }
  }
  return {
    local, positions, coverageOffset,
    at: (id: string): Position => positions.get(id) ?? {},
    async encode(id: string, next: Map<string, Position>, offset: number) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key ??= await load(), nonce)
      cipher.setAAD(binding)
      const data: Payload = [issued, id, offset, [...next].map(([source, pos]) =>
        [source, { ...pos, seen: pos.seen?.size ? [...pos.seen] : undefined }])]
      const bytes = Buffer.concat([nonce, cipher.update(JSON.stringify(data)), cipher.final(), cipher.getAuthTag()])
      return {
        inline: prefix + bytes.toString('base64url'),
        handle: handle + digest(bytes),
        save: () => retain(directory, bytes),
      }
    },
  }
}
export type Resume = Awaited<ReturnType<typeof resume>>
