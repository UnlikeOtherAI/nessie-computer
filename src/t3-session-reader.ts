import { Worker } from 'node:worker_threads'
import type { T3LocalSnapshot } from '@nessie/executor-protocol'

type Sample = Pick<T3LocalSnapshot, 'rows' | 'more'>
export type T3SessionRead = Sample | 'busy' | undefined

// Keep synchronous SQLite off the daemon's event loop. The program is embedded
// so the standalone runtime uses the same worker without an extra bundle entry.
const program = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const { DatabaseSync } = require('node:sqlite')
try {
  const db = new DatabaseSync(workerData, { readOnly: true, allowExtension: false })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=200')
    const threads = db.prepare(
      "WITH recent AS MATERIALIZED (" +
      " SELECT t.thread_id, substr(t.title,1,140) AS title, t.updated_at" +
      " FROM orchestration_v2_projection_threads t JOIN projection_projects p ON p.project_id=t.project_id" +
      " WHERE t.archived_at IS NULL AND t.deleted_at IS NULL AND p.archived_at IS NULL AND p.deleted_at IS NULL" +
      "   AND (CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json,'$.lineage.parentThreadId')" +
      "        END) IS NULL" +
      " ORDER BY t.updated_at DESC, t.thread_id DESC LIMIT 1001)" +
      " SELECT t.thread_id AS id, t.title, t.updated_at AS updatedAt," +
      " (SELECT r.status FROM orchestration_v2_projection_runs r WHERE r.thread_id=t.thread_id" +
      " ORDER BY r.ordinal DESC LIMIT 1) AS status FROM recent t ORDER BY t.updated_at DESC, t.thread_id DESC")
    const rows = []
    let bytes = 0
    let more = false
    for (const item of threads.iterate()) {
      const row = { id: String(item.id), title: String(item.title ?? ''),
        updatedAt: new Date(String(item.updatedAt)).toISOString(), running: item.status === 'running' }
      bytes += Buffer.byteLength(JSON.stringify(row))
      if (rows.length >= 1000 || bytes > 256 * 1024) { more = true; break }
      rows.push(row)
    }
    parentPort.postMessage({ rows, more })
  } finally { db.close() }
} catch (error) {
  const primary = error.errcode & 0xff
  parentPort.postMessage(primary === 5 || primary === 6 ? 'busy' : undefined)
}
`

export const readT3SessionDatabase = async (file: string): Promise<T3SessionRead> => {
  const worker = new Worker(program, { eval: true, execArgv: [], workerData: file })
  const result = await new Promise<T3SessionRead>(resolve => {
    const done = (sample: T3SessionRead) => { clearTimeout(timeout); resolve(sample) }
    const timeout = setTimeout(() => done('busy'), 5000)
    worker.once('message', done)
    worker.once('error', () => done(undefined))
    worker.once('exit', () => done(undefined))
  })
  await worker.terminate()
  return result
}
