import { Worker } from 'node:worker_threads'
import { T3_THREAD_USAGE_RUNS_MAX, type T3RunUsage } from '@nessie/executor-protocol'
import { projectThreadUsageDetail, type ProjectedThreadUsage } from './t3-thread-usage.js'

// The HTTP history pages contain timeline items, not provider turns. After a
// successful authenticated snapshot, fill gaps from the same app's projection.
// Keep synchronous SQLite off the heartbeat loop, including in bundled builds.
const program = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const { DatabaseSync } = require('node:sqlite')
const { file, threadId, anchor, before, limit, known } = workerData
const db = new DatabaseSync(file, { readOnly: true, allowExtension: false })
try {
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=200; BEGIN')
  const table = name => 'orchestration_v2_projection_' + name
  const matches = db.prepare(
    'SELECT 1 FROM ' + table('runs') + ' r JOIN ' + table('threads') + ' t ON t.thread_id=r.thread_id ' +
    'WHERE t.deleted_at IS NULL AND r.thread_id=? AND r.run_id=? AND r.ordinal=? AND r.status=?'
  ).get(threadId, anchor.runId, anchor.ordinal, anchor.status)
  if (!matches) throw Error('Session changed')
  const runs = db.prepare(
    "SELECT run_id AS id, ordinal, status, provider_thread_id AS providerThreadId, " +
    "json_extract(payload_json,'$.startedAt') AS startedAt, completed_at AS completedAt, " +
    "json_extract(payload_json,'$.modelSelection.options') AS options " +
    "FROM " + table('runs') + " WHERE thread_id=? AND ordinal<? " +
    "AND status IN ('completed','failed','interrupted','cancelled','rolled_back') " +
    "AND ordinal NOT IN (SELECT value FROM json_each(?)) ORDER BY ordinal DESC LIMIT ?"
  ).all(threadId, before, JSON.stringify(known), limit)
  const attempts = db.prepare(
    'SELECT attempt_id AS id, run_id AS runId, attempt_ordinal AS attemptOrdinal FROM ' +
    table('run_attempts') + ' WHERE thread_id=? AND run_id IN (SELECT value FROM json_each(?)) LIMIT 513'
  ).all(threadId, JSON.stringify(runs.map(r => r.id)))
  if (attempts.length > 512) throw Error('Too many attempts')
  const providerTurns = db.prepare(
    "SELECT provider_turn_id AS id, run_attempt_id AS runAttemptId, provider_thread_id AS providerThreadId, " +
    "json_extract(payload_json,'$.model') AS model, json_extract(payload_json,'$.turnTokenUsage') AS usage " +
    "FROM " + table('provider_turns') + " WHERE thread_id=? AND run_attempt_id IN " +
    "(SELECT value FROM json_each(?)) ORDER BY provider_thread_id, ordinal LIMIT 2049"
  ).all(threadId, JSON.stringify(attempts.map(a => a.id)))
  if (providerTurns.length > 2048) throw Error('Too many turns')
  const providers = [...new Set([...runs, ...providerTurns].map(r => r.providerThreadId).filter(Boolean))]
  const providerThreads = db.prepare(
    "SELECT provider_thread_id AS id, json_extract(payload_json,'$.driver') AS driver FROM " +
    table('provider_threads') + " WHERE thread_id=? AND provider_thread_id IN (SELECT value FROM json_each(?))"
  ).all(threadId, JSON.stringify(providers))
  const effort = raw => {
    const options = raw && JSON.parse(raw)
    const pairs = Array.isArray(options) ? options.map(o => [o?.id, o?.value]) : Object.entries(options || {})
    return Object.fromEntries(pairs.filter(([k,v]) => (k === 'effort' || k === 'reasoningEffort') && typeof v === 'string'))
  }
  const usage = raw => {
    if (!raw) return undefined
    const { usageStatus, inputTokens, outputTokens, cachedInputTokens, cacheCreationTokens,
      hasSubagents, models, localCommand, otherUsage } = JSON.parse(raw)
    return { usageStatus, inputTokens, outputTokens, cachedInputTokens, cacheCreationTokens,
      hasSubagents, models, localCommand, otherUsage: otherUsage && {
        inputTokens: otherUsage.inputTokens, outputTokens: otherUsage.outputTokens } }
  }
  const result = { projection: { thread: { id: threadId }, attempts, providerThreads,
    runs: runs.map(({options, ...run}) => ({ ...run, modelSelection: { options: effort(options) } })),
    providerTurns: providerTurns.map(({usage: raw, ...turn}) => ({ ...turn, turnTokenUsage: usage(raw) })) } }
  if (Buffer.byteLength(JSON.stringify(result)) > 2 * 1024 * 1024) throw Error('Usage page too large')
  parentPort.postMessage(result)
} finally { db.close() }
`

type Page = {
  file: string; threadId: string; anchor: Pick<T3RunUsage, 'runId' | 'ordinal' | 'status'>
  before: number; limit: number; known: number[]
}

async function readPage(page: Page) {
  const worker = new Worker(program, { eval: true, execArgv: [], workerData: page })
  try {
    const result = await new Promise<unknown>(resolve => {
      const done = (data?: unknown) => { clearTimeout(timer); resolve(data) }
      const timer = setTimeout(done, 3000)
      worker.once('message', done)
      worker.once('exit', () => done())
      worker.once('error', () => done())
    })
    return result ? projectThreadUsageDetail(result, page.threadId).runs : undefined
  } finally { await worker.terminate() }
}

// A cursor is only a scheduling hint. Each call needs a fresh, matching live
// run. Replaying a page after a restart is safe because Nessie keys by run ID.
export function createUsageHistory() {
  const cursors = new Map<string, number>()
  return async (file: string, threadId: string, recent: ProjectedThreadUsage): Promise<ProjectedThreadUsage> => {
    const anchor = recent.runs.at(-1)
    const limit = Math.min(32, T3_THREAD_USAGE_RUNS_MAX - recent.runs.length)
    if (!anchor || !limit || anchor.ordinal <= recent.runs.length) return recent
    const key = JSON.stringify([file, threadId])
    const before = Math.min(cursors.get(key) ?? anchor.ordinal, anchor.ordinal)
    const { runId, ordinal, status } = anchor
    const older = await readPage({ file, threadId, anchor: { runId, ordinal, status }, before, limit,
      known: recent.runs.map(run => run.ordinal) }).catch(() => undefined)
    if (!older) return recent
    cursors.delete(key)
    if (older.length === limit && older[0]!.ordinal > 1) {
      if (cursors.size >= 256) cursors.delete(cursors.keys().next().value!)
      cursors.set(key, older[0]!.ordinal)
    }
    return { ...recent, runs: [...older, ...recent.runs].sort((a, b) => a.ordinal - b.ordinal) }
  }
}
