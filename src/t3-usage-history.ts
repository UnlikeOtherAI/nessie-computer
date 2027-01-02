import { Worker } from 'node:worker_threads'
import { T3_THREAD_USAGE_RUNS_MAX, type T3RunUsage } from '@nessie/executor-protocol'
import { projectThreadUsageDetail, type ProjectedThreadUsage } from './t3-thread-usage.js'

// The HTTP history pages contain timeline items, not provider turns. After a
// successful authenticated snapshot, fill gaps from the same app's projection.
// Keep synchronous SQLite off the heartbeat loop, including in bundled builds.
const program = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const { DatabaseSync } = require('node:sqlite')
const { file, threadId, anchor, through, limit, known, replacementsOnly } = workerData
const db = new DatabaseSync(file, { readOnly: true, allowExtension: false })
try {
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=200; BEGIN')
  const table = name => 'orchestration_v2_projection_' + name
  const matches = db.prepare(
    'SELECT 1 FROM ' + table('runs') + ' r JOIN ' + table('threads') + ' t ON t.thread_id=r.thread_id ' +
    'WHERE t.deleted_at IS NULL AND r.thread_id=? AND r.run_id=? AND r.ordinal=? AND r.status=?'
  ).get(threadId, anchor.runId, anchor.ordinal, anchor.status)
  if (!matches) throw Error('Session changed')
  const candidates = db.prepare(
    "SELECT run_id AS id, ordinal, status FROM " + table('runs') + " WHERE thread_id=? AND ordinal<=? " +
    "AND status IN ('completed','failed','interrupted','cancelled','rolled_back') " +
    "AND ordinal " + (replacementsOnly ? "IN" : "NOT IN") +
    " (SELECT value FROM json_each(?)) ORDER BY ordinal DESC LIMIT ?"
  ).all(threadId, through, JSON.stringify(known), limit)
  const runDetail = db.prepare(
    "SELECT provider_thread_id AS providerThreadId, json_extract(payload_json,'$.startedAt') AS startedAt, " +
    "completed_at AS completedAt, json_extract(payload_json,'$.modelSelection.options') AS options FROM " +
    table('runs') + " WHERE thread_id=? AND run_id=?"
  )
  const attemptsFor = db.prepare(
    'SELECT attempt_id AS id, run_id AS runId, attempt_ordinal AS attemptOrdinal FROM ' +
    table('run_attempts') + ' WHERE thread_id=? AND run_id=? LIMIT ?'
  )
  const turnsFor = db.prepare(
    "SELECT provider_turn_id AS id, run_attempt_id AS runAttemptId, provider_thread_id AS providerThreadId, " +
    "json_extract(payload_json,'$.model') AS model, json_extract(payload_json,'$.turnTokenUsage') AS usage " +
    "FROM " + table('provider_turns') + " WHERE thread_id=? AND run_attempt_id IN " +
    "(SELECT value FROM json_each(?)) ORDER BY provider_thread_id, ordinal LIMIT ?"
  )
  const providersFor = db.prepare(
    "SELECT provider_thread_id AS id, json_extract(payload_json,'$.driver') AS driver FROM " +
    table('provider_threads') + " WHERE thread_id=? AND provider_thread_id IN (SELECT value FROM json_each(?))"
  )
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
  // Never send a slice of a run. A run that exceeds the remaining budget
  // gets a fresh page next time. If it alone is too large, advance past it.
  const records = []
  let next = null, attemptsLeft = 512, turnsLeft = 2048, bytesLeft = 2 * 1024 * 1024
  for (const candidate of candidates) {
    const { id, ordinal } = candidate
    next = ordinal - 1
    const defer = () => { if (records.length) next = ordinal }
    try {
      const { options, ...detail } = runDetail.get(threadId, id)
      const attempts = attemptsFor.all(threadId, id, attemptsLeft + 1)
      if (attempts.length > attemptsLeft) { defer(); break }
      const turns = turnsFor.all(threadId, JSON.stringify(attempts.map(a => a.id)), turnsLeft + 1)
      if (turns.length > turnsLeft) { defer(); break }
      const providers = [...new Set([detail, ...turns].map(r => r.providerThreadId).filter(Boolean))]
      const projection = { thread: { id: threadId }, attempts,
        providerThreads: providersFor.all(threadId, JSON.stringify(providers)),
        runs: [{ ...candidate, ...detail, modelSelection: { options: effort(options) } }],
        providerTurns: turns.map(({usage: raw, ...turn}) => ({ ...turn, turnTokenUsage: usage(raw) })) }
      const size = Buffer.byteLength(JSON.stringify(projection))
      if (size > bytesLeft) { defer(); break }
      records.push({ projection })
      bytesLeft -= size
      attemptsLeft -= attempts.length
      turnsLeft -= turns.length
    } catch (error) {
      if (!(error instanceof SyntaxError) && error.message !== 'malformed JSON') throw error
      // A malformed record cannot hide earlier runs.
      break
    }
  }
  const exhausted = records.length === candidates.length && candidates.length < limit
  parentPort.postMessage({ records, next: exhausted ? null : next })
} finally { db.close() }
`

type Page = {
  file: string; threadId: string; anchor: Pick<T3RunUsage, 'runId' | 'ordinal' | 'status'>
  through: number; limit: number; known: number[]; replacementsOnly: boolean
}

async function readPage(page: Page) {
  const worker = new Worker(program, { eval: true, execArgv: [], workerData: page })
  try {
    type Result = { records: unknown[]; next: number | null }
    const result = await new Promise<Result | undefined>(resolve => {
      const done = (data?: Result) => { clearTimeout(timer); resolve(data) }
      const timer = setTimeout(done, 3000)
      worker.once('message', done)
      worker.once('exit', () => done())
      worker.once('error', () => done())
    })
    if (!result) return undefined
    const runs = result.records.flatMap(record => {
      try { return projectThreadUsageDetail(record, page.threadId).runs }
      catch { return [] }
    })
    return { runs, next: result.next }
  } finally { await worker.terminate() }
}

// Outside the current window T3 can return the owner of a todo list without
// its attempts. Never replace a genuine live sample or a run that never started.
const missingAttempts = (run: T3RunUsage) => run.attempts === 0 && run.coverage === 'unavailable'

// A cursor is only a scheduling hint. Each call needs a fresh, matching live
// run. Replaying a page after a restart is safe because Nessie keys by run ID.
export function createUsageHistory() {
  const cursors = new Map<string, number>()
  return async (file: string, threadId: string, recent: ProjectedThreadUsage,
    check?: () => Promise<void>): Promise<ProjectedThreadUsage> => {
    const anchor = recent.runs.at(-1)
    if (!anchor) return recent
    const room = T3_THREAD_USAGE_RUNS_MAX - recent.runs.length
    const replacementsOnly = room === 0
    const missing = recent.runs.filter(missingAttempts)
    if (!missing.length && (replacementsOnly || anchor.ordinal <= recent.runs.length)) return recent
    if (check) await check()
    const key = JSON.stringify([file, threadId])
    const through = Math.min(cursors.get(key) ?? anchor.ordinal, anchor.ordinal)
    const { runId, ordinal, status } = anchor
    const known = replacementsOnly ? missing : recent.runs.filter(run => !missingAttempts(run))
    const page = await readPage({ file, threadId, anchor: { runId, ordinal, status }, through,
      limit: replacementsOnly ? 32 : Math.min(32, room), replacementsOnly, known: known.map(run => run.ordinal) })
      .catch(() => undefined)
    if (!page) return recent
    cursors.delete(key)
    if (page.next !== null && page.next > 0) {
      if (cursors.size >= 256) cursors.delete(cursors.keys().next().value!)
      cursors.set(key, page.next)
    }
    const runs = new Map(recent.runs.map(run => [run.runId, run]))
    const occupied = new Set(recent.runs.map(run => run.ordinal))
    for (const run of page.runs) {
      const existing = runs.get(run.runId)
      if (existing) {
        if (existing.ordinal !== run.ordinal || existing.status !== run.status
          || !missingAttempts(existing) || !run.attempts) continue
      } else if (replacementsOnly || occupied.has(run.ordinal)) continue
      runs.set(run.runId, run)
      occupied.add(run.ordinal)
    }
    return { ...recent, runs: [...runs.values()].sort((a, b) => a.ordinal - b.ordinal) }
  }
}
