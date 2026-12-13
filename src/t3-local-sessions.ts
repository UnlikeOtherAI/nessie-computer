import { readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import type { T3LocalSnapshot } from '@nessie/executor-protocol'
import { ownedFile, readT3Runtime, t3DataDir } from './t3-connect-discovery.js'

const listening = (port: number) => new Promise<boolean>(resolve => {
  const socket = createConnection({ host: '127.0.0.1', port })
  const done = (available: boolean) => { socket.destroy(); resolve(available) }
  socket.setTimeout(1000, () => done(false))
  socket.once('error', () => done(false))
  socket.once('connect', () => done(true))
})

// T3 Code v2's local sidebar projection. Do not open the event log, messages,
// credentials or provider sessions. Only the current user's running server
// qualifies, and an unknown schema withdraws the list.
export const readLocalT3Sessions = async (directory = t3DataDir()): Promise<T3LocalSnapshot | undefined> => {
  try {
    const runtime = await readT3Runtime(directory)
    if (!runtime || !await listening(runtime.port)) return undefined
    const identity = join(directory, 'environment-id')
    const file = join(directory, 'statev2.sqlite')
    if (!await ownedFile(identity, 128) || !await ownedFile(file)) return undefined
    const environmentId = (await readFile(identity, 'utf8')).trim()
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(file, { readOnly: true, allowExtension: false })
    const rows: T3LocalSnapshot['rows'] = []
    let bytes = 0
    let more = false
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=50')
      const threads = db.prepare(`
        SELECT t.thread_id AS id, substr(t.title,1,140) AS title, t.updated_at AS updatedAt,
          (SELECT r.status FROM orchestration_v2_projection_runs r WHERE r.thread_id=t.thread_id
            ORDER BY r.ordinal DESC LIMIT 1) AS status
        FROM orchestration_v2_projection_threads t JOIN projection_projects p ON p.project_id=t.project_id
        WHERE t.archived_at IS NULL AND t.deleted_at IS NULL AND p.archived_at IS NULL AND p.deleted_at IS NULL
          AND json_extract(t.payload_json,'$.lineage.parentThreadId') IS NULL
        ORDER BY t.updated_at DESC, t.thread_id LIMIT 1001`)
      for (const item of threads.iterate()) {
        const row = { id: String(item.id), title: String(item.title ?? ''),
          updatedAt: new Date(String(item.updatedAt)).toISOString(), running: item.status === 'running' }
        bytes += Buffer.byteLength(JSON.stringify(row))
        if (rows.length >= 1000 || bytes > 256 * 1024) { more = true; break }
        rows.push(row)
      }
    } finally { db.close() }
    const live = await readT3Runtime(directory)
    if (live?.pid !== runtime.pid || live.port !== runtime.port) return undefined
    return { environmentId, rows, more }
  } catch { return undefined }
}
