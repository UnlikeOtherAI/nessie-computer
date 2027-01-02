import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { projectThreadUsageDetail } from '../src/t3-thread-usage.js'
import { createUsageHistory } from '../src/t3-usage-history.js'

const startedAt = '2027-01-01T08:00:00.000Z'
const completedAt = '2027-01-01T08:03:00.000Z'
const snapshot = (...ordinals: number[]) => projectThreadUsageDetail({ projection: {
  thread: { id: 'ticket' }, runs: ordinals.map(ordinal => ({
    id: 'r' + ordinal, ordinal, status: 'completed', startedAt, completedAt,
  })), attempts: [], providerTurns: [], subagents: [{ origin: 'app_owned', childThreadId: 'review' }],
} }, 'ticket')

async function fixture(t: TestContext, first: number, last: number) {
  const dir = await mkdtemp(join(tmpdir(), 't3-usage-'))
  const file = join(dir, 'statev2.sqlite')
  const db = new DatabaseSync(file)
  t.after(async () => {
    db.close()
    await rm(dir, { recursive: true, force: true })
  })
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER,
      provider_thread_id TEXT, status TEXT, completed_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts(attempt_id TEXT PRIMARY KEY, thread_id TEXT,
      run_id TEXT, attempt_ordinal INTEGER);
    CREATE TABLE orchestration_v2_projection_provider_turns(provider_turn_id TEXT PRIMARY KEY, thread_id TEXT,
      run_attempt_id TEXT, provider_thread_id TEXT, ordinal INTEGER, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads(provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_threads VALUES ('ticket', NULL);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES ('p', 'ticket', '{"driver":"codex"}');
    INSERT INTO orchestration_v2_projection_run_attempts VALUES ('a','ticket','r22',1),('b','other','r22',2);
  `)
  const run = db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?,?,?,?,?)')
  const payload = JSON.stringify({ startedAt, modelSelection: { options: [{ id: 'effort', value: 'high' }] },
    message: 'private' })
  for (let i = first; i <= last; i++) run.run('r' + i, 'ticket', i, 'p', 'completed', completedAt, payload)
  run.run('foreign', 'other', 2, 'p', 'completed', completedAt, payload)
  run.run('active', 'ticket', 3, 'p', 'running', null, payload)
  const turn = db.prepare('INSERT INTO orchestration_v2_projection_provider_turns VALUES (?,?,?,?,?,?)')
  const tokens = JSON.stringify({ model: 'm', turnTokenUsage: { inputTokens: 100, cachedInputTokens: 40,
    outputTokens: 7, usageStatus: 'complete', text: 'private' } })
  turn.run('one', 'ticket', 'a', 'p', 1, tokens)
  turn.run('two', 'ticket', 'a', 'p', 2, tokens)
  turn.run('foreign', 'other', 'a', 'p', 3, tokens)
  return { db, file }
}

test('fills only missing finished ticket runs and keeps the authenticated snapshot authoritative', async t => {
  const { file } = await fixture(t, 22, 26)
  const recent = snapshot(24, 25, 26)
  const read = createUsageHistory()
  const detail = await read(file, 'ticket', recent)
  assert.deepEqual(detail.runs.map(r => r.ordinal), [22, 23, 24, 25, 26])
  assert.deepEqual(detail.runs.slice(2), recent.runs)
  assert.deepEqual(detail.childThreads, [{ threadId: 'review' }])
  const run = detail.runs[0]!
  assert.deepEqual([run.inputTokens, run.cacheReadTokens, run.outputTokens, run.coverage], [200, 80, 14, 'complete'])
  assert.deepEqual([run.provider, run.models, run.effort, run.attempts], ['codex', ['m'], 'high', 1])
  assert.equal(detail.runs[1]?.coverage, 'unavailable')
  assert.equal(JSON.stringify(detail).includes('private'), false)
  assert.deepEqual(await read(file, 'ticket', recent), detail)
})

test('stale or unavailable history leaves the live counters alone', async t => {
  const { db, file } = await fixture(t, 22, 26)
  const recent = snapshot(25, 26)
  const read = createUsageHistory()
  assert.deepEqual(await read(file, 'other', recent), recent)
  db.exec("UPDATE orchestration_v2_projection_runs SET status='failed' WHERE ordinal=26")
  assert.deepEqual(await read(file, 'ticket', recent), recent)
  db.exec("UPDATE orchestration_v2_projection_runs SET status='completed' WHERE ordinal=26")
  db.exec("UPDATE orchestration_v2_projection_threads SET deleted_at='gone'")
  assert.deepEqual(await read(file, 'ticket', recent), recent)
  db.exec('UPDATE orchestration_v2_projection_threads SET deleted_at=NULL; DROP TABLE orchestration_v2_projection_provider_turns')
  assert.deepEqual(await read(file, 'ticket', recent), recent)
})

test('pages backwards without evicting recent runs and safely replays after restart', async t => {
  const { file } = await fixture(t, 10, 145)
  const recent = snapshot(...Array.from({ length: 90 }, (_, i) => i + 56))
  const read = createUsageHistory()
  const first = await read(file, 'ticket', recent)
  assert.equal(first.runs.length, 100)
  assert.equal(first.runs[0]?.ordinal, 46)
  assert.deepEqual(first.runs.slice(10), recent.runs)
  assert.equal((await read(file, 'ticket', recent)).runs[0]?.ordinal, 36)
  assert.deepEqual(await createUsageHistory()(file, 'ticket', recent), first)
})
