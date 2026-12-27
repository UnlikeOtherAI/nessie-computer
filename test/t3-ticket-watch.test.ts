import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { T3TicketWatchSchema } from '@nessie/executor-protocol'
import { createTicketWatch } from '../src/t3-ticket-watch.js'

const environmentId = '84c37ca7-90fe-4d15-b59c-32f9bad72e88'
const apps = { mode: 'installed' as const, disabled: [] }
const rules = { mode: 'all' as const, allowlist: [], denylist: [] }
const request = { environmentId, threadIds: ['parent'] }

test('a local commit wakes the signed heartbeat once per new request and reports only its registered parent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 't3-attention-'))
  const file = join(directory, 'statev2.sqlite')
  const db = new DatabaseSync(file)
  let wakes = 0
  const watch = createTicketWatch(() => { wakes++ }, async () => ({ file, environmentId }))
  let grant = true
  const heartbeat = () => watch.heartbeat('1', false, apps, rules, [], () => grant)
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id TEXT, status TEXT,
        runtime_request_id TEXT, created_at INTEGER);
      INSERT INTO orchestration_v2_projection_threads VALUES ('parent',NULL,NULL,'{}'),('other',NULL,NULL,'{}'),
        ('private-child',NULL,NULL,'{"lineage":{"parentThreadId":"parent","relationshipToParent":"subagent"}}');
      INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('other','pending','unrelated',1),
        ('parent','answered','old',1)`)
    heartbeat()?.accepted(request)
    await delay(950)
    assert.equal(wakes, 0)
    for (const [n, thread] of ['private-child', 'parent'].entries()) {
      db.prepare("INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?,'pending',?,?)")
        .run(thread, 'private-id-' + n, n)
      for (let i = 0; i < 60 && wakes === n; i++) await delay(100)
      assert.equal(wakes, n + 1)
      const current = heartbeat()
      assert.deepEqual(current?.report, request)
      assert.deepEqual(heartbeat()?.report, request, 'a failed exchange keeps the signal')
      current?.accepted(request)
      assert.equal(heartbeat()?.report, undefined)
      await delay(850)
      assert.equal(wakes, n + 1, 'unchanged requests do not ring again')
    }
    const insert = db.prepare("INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('parent','pending',?,?)")
    insert.run('A', 3)
    for (let i = 0; i < 60 && wakes === 2; i++) await delay(100)
    const first = heartbeat()
    assert.deepEqual(first?.report, request)
    insert.run('B', 4)
    for (let i = 0; i < 60 && wakes === 3; i++) await delay(100)
    assert.equal(wakes, 4)
    first?.accepted(request)
    assert.deepEqual(heartbeat()?.report, request, 'the reply to A cannot acknowledge B')
    const old = heartbeat()
    grant = false
    assert.equal(old?.report, undefined, 'compatibility retries cannot report a revoked observation')
    const next = watch.heartbeat('1', false, apps, rules, [], () => true)
    assert.equal(next?.report, undefined, 'a new connection cannot revive a withdrawn watch')
    await delay(750)
    assert.equal(wakes, 4, 'a new connection waits for a fresh watch')
    assert.equal(watch.heartbeat('1', true, apps, rules), undefined)
    old?.accepted(request)
    assert.equal(watch.heartbeat('2', false, { ...apps, disabled: ['t3-code'] }, rules), undefined)
    assert.equal(T3TicketWatchSchema.safeParse({ ...request, command: 'withheld' }).success, false)
    assert.equal(T3TicketWatchSchema.safeParse({ ...request, threadIds: Array(65).fill('parent') }).success, false)
  } finally {
    watch.stop()
    db.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('do not read a watch on the wrong T3 environment or after changing the connection', async () => {
  let reads = 0
  const watch = createTicketWatch(() => { throw new Error('unexpected signal') },
    async () => ({ file: 'not-used', environmentId: 'other' }), async () => { reads++; return [] })
  try {
    const prior = watch.heartbeat('1', false, apps, rules)
    watch.heartbeat('2', false, apps, rules)?.accepted(request)
    prior?.accepted(request)
    await delay(800)
    assert.equal(reads, 0)
    assert.equal(watch.heartbeat('2', false, apps, rules)?.report, undefined)
  } finally { watch.stop() }
})

test('withdrawing a live grant fences a delayed response and a scheduled read', async () => {
  let allowed = true
  let probes = 0
  const watch = createTicketWatch(() => {}, async () => { probes++; return undefined })
  const beat = () => watch.heartbeat('1', false, apps, rules, [], () => allowed)
  try {
    const old = beat()
    allowed = false
    old?.accepted(request)
    allowed = true
    await delay(700)
    assert.equal(probes, 0)
    beat()?.accepted(request)
    allowed = false
    await delay(700)
    assert.equal(probes, 0)
  } finally { watch.stop() }
})
