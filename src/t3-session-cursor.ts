import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { assertOwnerOnlyStatePath, ensureOwnerOnlyStateDirectory, secureOwnerOnlyStateFile } from './state-security.js'
import { invalid, type Query } from './t3-session-model.js'

// The daemon retires idle MCP processes. Only the cursor protection key needs
// to survive that boundary. Keep it independent of T3 and pairing credentials.
export async function cursorKey(directory = join(homedir(), '.local', 'state', 'nessie-t3-reader')) {
  const path = join(await ensureOwnerOnlyStateDirectory(directory), 'cursor.key')
  try {
    await writeFile(path, randomBytes(32), { mode: 0o600, flag: 'wx' })
    await secureOwnerOnlyStateFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  await assertOwnerOnlyStatePath(path, 'file')
  const key = await readFile(path)
  if (key.length !== 32) throw new Error('Invalid T3 cursor key')
  return key
}

export type Position = { offset?: number; anchor?: string; after?: [number, string] }
type Payload = [string, [string, Position][]]
const prefix = 'nessie_'
export const maxCursorLength = 8000

// Authenticate the filters as additional data, so neither local project paths
// nor section names are repeated in the token. The cursor confers no access.
export async function resume(query: Query, cursor: unknown, getKey: () => Promise<Buffer> = cursorKey) {
  const binding = Buffer.from(JSON.stringify(['t3-sessions-v1', query]))
  let key: Buffer | undefined
  let local: string | undefined
  let positions = new Map<string, Position>()
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length > maxCursorLength || !cursor.startsWith(prefix)) invalid('cursor')
    const bytes = Buffer.from(cursor.slice(prefix.length), 'base64url')
    if (bytes.length < 29 || prefix + bytes.toString('base64url') !== cursor) invalid('cursor')
    key = await getKey()
    try {
      const decoder = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      decoder.setAAD(binding)
      decoder.setAuthTag(bytes.subarray(-16))
      const plain = Buffer.concat([decoder.update(bytes.subarray(12, -16)), decoder.final()])
      const [id, entries] = JSON.parse(plain.toString('utf8')) as Payload
      local = id
      positions = new Map(entries)
    } catch { invalid('cursor') }
  }
  return {
    local, positions,
    at: (id: string): Position => positions.get(id) ?? {},
    async encode(id: string, next: Map<string, Position>) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key ??= await getKey(), nonce)
      cipher.setAAD(binding)
      const data: Payload = [id, [...next]]
      const bytes = Buffer.concat([nonce, cipher.update(JSON.stringify(data)), cipher.final(), cipher.getAuthTag()])
      return prefix + bytes.toString('base64url')
    },
  }
}
export type Resume = Awaited<ReturnType<typeof resume>>
