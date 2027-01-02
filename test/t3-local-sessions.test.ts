import assert from 'node:assert/strict'
import { z } from 'zod'
import { once } from 'node:events'
import { chmod, link, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { T3SessionsReportSchema, T3LocalSessionRowSchema, T3LocalThreadSectionSchema } from '@nessie/executor-protocol'
import { organizeLocalT3Thread } from '../src/t3-code-organize.js'
import { readLocalT3Sessions } from '../src/t3-local-sessions.js'
import { isT3ServerProgram } from '../src/t3-local-source.js'
import { readT3SessionDatabase } from '../src/t3-session-reader.js'
import { createT3SessionSampler } from '../src/t3-session-sampler.js'

const environmentId = '84c37ca7-90fe-4d15-b59c-32f9bad72e88'

test('admits official T3 desktop executable names and rejects nearby spellings', () => {
  assert.ok(isT3ServerProgram('T3 Code (Beta)', 'darwin'))
  assert.ok(isT3ServerProgram('T3 Code (Nightly) Helper (Renderer)', 'darwin'))
  assert.ok(isT3ServerProgram('T3 Code (Beta)', 'win32'))
  assert.ok(isT3ServerProgram('t3code', 'linux'))
  assert.ok(!isT3ServerProgram('T3 Code (Beta) Helper (Unverified)', 'darwin'))
  assert.ok(!isT3ServerProgram('T3 Code (Beta Backup)', 'win32'))
  assert.ok(!isT3ServerProgram('t3code-beta', 'linux'))
})

const key = '336f832f-0407-4d57-8838-f22bea23690a'
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

test('only current top-level sessions of a live local server are listed', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 't3-local-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const server = createServer((_request, response) => response.end(JSON.stringify({ environmentId,
    capabilities: { threadGroups: true } })))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { if (server.listening) server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const { port } = address
  await writeFile(join(directory, 'server-runtime.json'), JSON.stringify({
    version: 1, pid: process.pid, port, origin: `http://127.0.0.1:${port}`,
  }), { mode: 0o600 })
  await writeFile(join(directory, 'environment-id'), environmentId, { mode: 0o600 })
  const database = join(directory, 'statev2.sqlite')
  const db = new DatabaseSync(database)
  db.exec(`
    CREATE TABLE projection_projects(project_id, archived_at, deleted_at);
    INSERT INTO projection_projects VALUES ('a',NULL,NULL),('b','archived',NULL);
    CREATE TABLE orchestration_v2_projection_threads(thread_id, project_id, title, updated_at, archived_at, deleted_at, payload_json);
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('top','a','Fix search','2026-01-01',NULL,NULL,'{"token":"private"}'),
      ('child','a','hidden','2026-01-01',NULL,NULL,'{"lineage":{"parentThreadId":"top"}}'),
      ('other','b','hidden','2026-01-01',NULL,NULL,'{}'),
      ('gone','a','hidden','2026-01-01',NULL,'deleted','{}'),
      ('old','a','Archived thread','2026-01-01','2026-01-02',NULL,
        '{"group":{"id":"checkout","name":"Checkout","icon":{"kind":"lucide","name":"credit-card","color":"blue"}}}'),
      ('superseded','a','hidden','2026-01-01',NULL,NULL,'{"lineage":{"parentThreadId":"top"}}');
    CREATE TABLE orchestration_v2_projection_runs(thread_id, ordinal, status);
    INSERT INTO orchestration_v2_projection_runs VALUES
      ('top',1,'completed'),('top',2,'running'),('child',1,'waiting'),('gone',1,'running'),
      ('other',1,'running'),('old',1,'running'),('superseded',1,'running'),('superseded',2,'completed');
  `)
  db.close()
  await chmod(database, 0o600)
  assert.deepEqual(await readT3SessionDatabase(database, true), {
    activeT3Sessions: 2, activeT3ThreadIds: ['child', 'top'], rows: [], more: false,
  })
  const sample = await readT3SessionDatabase(database)
  assert.ok(sample && sample !== 'busy')
  assert.equal(sample.more, false)
  assert.deepEqual(sample.rows, [
    { id: 'top', title: 'Fix search', updatedAt: '2026-01-01T00:00:00.000Z', running: true,
      settled: false, archived: false, pinned: false, snoozed: false,
      section: 'working', status: 'working', activityAt: '2026-01-01T00:00:00.000Z' },
    { id: 'old', title: 'Archived thread', updatedAt: '2026-01-01T00:00:00.000Z', running: false,
      settled: false, archived: true, pinned: false, snoozed: false, archivedAt: '2026-01-02T00:00:00.000Z',
      group: { id: 'checkout', name: 'Checkout', color: 'blue', icon: { kind: 'lucide', name: 'credit-card', color: 'blue' } },
      section: 'archived', status: 'working', activityAt: '2026-01-01T00:00:00.000Z' },
  ])
  const local = await readLocalT3Sessions(directory)
  assert.ok(local && local !== 'busy')
  assert.equal(local.environmentId, environmentId)
  assert.equal(local.supportsGroups, false)
  assert.deepEqual(local.rows, sample.rows)
  await writeFile(join(directory, 'settings.json'), JSON.stringify({ threadGroupsEnabled: true }), { mode: 0o600 })
  const groupsEnabled = await readLocalT3Sessions(directory)
  assert.ok(groupsEnabled && groupsEnabled !== 'busy' && groupsEnabled.supportsGroups)
  if (process.getuid) {
    // T3 creates environment-id with the account's umask, which is 0002 on Ubuntu.
    const identity = join(directory, 'environment-id')
    await chmod(identity, 0o664)
    assert.ok(await readLocalT3Sessions(directory), 'a group-writable file inside a closed folder is still the person\'s')
    await chmod(directory, 0o755)
    assert.equal(await readLocalT3Sessions(directory), undefined, 'others can reach the file through an open folder')
    await chmod(directory, 0o700)
    const other = await realpath(await mkdtemp(join(tmpdir(), 't3-other-')))
    t.after(() => rm(other, { recursive: true, force: true }))
    await link(identity, join(other, 'environment-id'))
    assert.equal(await readLocalT3Sessions(directory), undefined, 'a second name can sit in an open folder')
    await rm(join(other, 'environment-id'))
    await chmod(identity, 0o600)
    assert.ok(await readLocalT3Sessions(directory))
  }
  server.close()
  await once(server, 'close')
  assert.equal(await readLocalT3Sessions(directory), undefined)
})

test('only a valid request starts a read, acknowledgements suppress repeats and a pause fences pending reads', async () => {
  let reads = 0
  let wakes = 0
  const snapshot = { environmentId, rows: [], more: false }
  const sampler = createT3SessionSampler(() => wakes++, async () => { reads++; return snapshot })
  sampler.accept({ key: 'invalid' })
  assert.equal(reads, 0)
  sampler.accept({ key })
  sampler.clear()
  await tick()
  assert.equal(sampler.report(), undefined)
  assert.equal(wakes, 0)
  sampler.accept({ key })
  await tick()
  const report = T3SessionsReportSchema.parse(sampler.report())
  assert.equal(wakes, 1)
  assert.deepEqual(report.snapshot, snapshot)
  assert.equal(T3SessionsReportSchema.safeParse({ ...report, snapshot: { ...snapshot, messages: [] } }).success, false)
  sampler.accept({ key, digest: report.digest })
  assert.deepEqual(sampler.report(), { key, digest: report.digest })
  sampler.accept({ key: environmentId })
  assert.equal(sampler.report(), undefined)
  sampler.accept(undefined)
  await tick()
  assert.equal(sampler.report(), undefined)
})

test('the active opt-in executes a thread action once and drops its receipt when fenced', async () => {
  let calls = 0
  const sampler = createT3SessionSampler(() => undefined, async () => ({
    environmentId, rows: [], more: false, supportsOrganize: true,
  }), async () => { calls++; return { ok: false, code: 'groups_unsupported' } })
  sampler.accept({ key }, true, true)
  await tick()
  const digest = sampler.report()?.digest
  const organize = { id: 'c4cef5a8-a016-40e8-8848-489f760bf585',
    environmentId, threadId: 'thread', expiresAt: new Date(Date.now() + 10_000).toISOString(),
    input: { action: 'ungroup' } }
  sampler.accept({ key, digest, organize }, true, true)
  sampler.accept({ key, digest, organize }, true, true)
  await tick()
  assert.equal(calls, 1)
  assert.deepEqual(sampler.report()?.organized, { id: organize.id, result: { ok: false, code: 'groups_unsupported' } })
  sampler.clear()
  assert.equal(sampler.report(), undefined)
})

test('a version without groups refuses grouping before invoking any local write', async () => {
  const at = new Date().toISOString()
  const row = { id: 'thread', title: 'Checkout', running: false, updatedAt: at }
  const command = { id: key, threadId: row.id, environmentId,
    expiresAt: new Date(Date.now() + 10_000).toISOString(), input: { action: 'ungroup' as const } }
  const result = await organizeLocalT3Thread(command, {
    read: async () => ({ environmentId, rows: [row], more: false }),
    dispatch: async () => { throw new Error('must not contact an unsupported server') },
  })
  assert.deepEqual(result, { ok: false, code: 'groups_unsupported' })
})

test('a new sampler speaks the pre-organize strict heartbeat schema until opt-in', async () => {
  const at = new Date().toISOString()
  const legacy = z.object({
    key: z.string().uuid(), digest: z.string(),
    snapshot: z.object({ environmentId: z.string().uuid(), more: z.boolean(),
      rows: z.array(T3LocalSessionRowSchema.omit({
        archivedAt: true, settled: true, archived: true, pinned: true, snoozed: true, group: true, section: true,
      }).extend({ section: T3LocalThreadSectionSchema.exclude(['archived']).optional() })),
    }).strict().optional(),
  }).strict()
  const sampler = createT3SessionSampler(() => undefined, async () => ({
    environmentId, rows: [
      { id: 'live', title: 'Live', running: false, updatedAt: at, group: { id: 'group-a', name: 'A' } },
      { id: 'archived', title: 'Old', running: false, updatedAt: at, archived: true },
    ], more: false, observedAt: at, supportsOrganize: true, supportsGroups: true,
  }))
  sampler.accept({ key }, true)
  await tick()
  const old = legacy.parse(sampler.report()).snapshot
  assert.deepEqual(old?.rows.map(row => row.id), ['live'])
  assert.equal('group' in old!.rows[0]!, false)

  sampler.accept({ key }, true, true)
  await tick()
  const current = sampler.report()
  assert.equal(current?.snapshot?.rows.length, 2)
  assert.equal(legacy.safeParse(current).success, false)
})

test('a later observation with the same contents is acknowledged without another snapshot', async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  let reads = 0
  const sampler = createT3SessionSampler(() => undefined, async () => {
    reads++
    return { environmentId, rows: [], more: false, observedAt: new Date().toISOString() }
  })
  sampler.accept({ key }, true, true)
  await tick()
  const digest = sampler.report()?.digest
  assert.ok(digest)
  t.mock.timers.tick(15_001)
  sampler.accept({ key, digest }, true, true)
  await tick()
  assert.equal(reads, 2)
  assert.deepEqual(sampler.report(), { key, digest })
})

test('a computer clock ahead of the server does not expire its relative command budget', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2035-01-01T00:00:00Z') })
  const sampler = createT3SessionSampler(() => undefined, async () => undefined, async (_command, opts) => {
    assert.equal(opts.current?.(), true)
    return { ok: false, code: 'archived' }
  })
  sampler.accept({ key, organize: { id: key, environmentId, threadId: 'thread', remainingMs: 1_000,
    expiresAt: '2026-12-18T04:00:00Z', input: { action: 'pin' } } }, true, true)
  await tick()
  assert.deepEqual(sampler.report()?.organized?.result, { ok: false, code: 'archived' })
})

test('a denied or different environment gets an immediate signed receipt without another read', async () => {
  const sampler = createT3SessionSampler(() => undefined,
    async () => ({ environmentId: key, rows: [], more: false }))
  const command = { id: environmentId, environmentId, threadId: 'thread',
    expiresAt: new Date().toISOString(), input: { action: 'pin' } }
  sampler.accept({ key, organize: command }, false, true, undefined, false)
  assert.deepEqual(sampler.report()?.organized?.result, { ok: false, code: 'denied' })
  sampler.clear()
  sampler.accept({ key }, true, true)
  await tick()
  sampler.accept({ key, digest: sampler.report()?.digest, organize: command }, true, true, undefined, false)
  assert.deepEqual(sampler.report()?.organized?.result, { ok: false, code: 'gone' })
  assert.equal(sampler.report(true, true)?.organized, undefined)
  sampler.accept(undefined, true, false)
  assert.deepEqual(sampler.report()?.organized?.result, { ok: false, code: 'gone' })
  sampler.accept({ key, organize: command }, true, true)
  assert.deepEqual(sampler.report()?.organized?.result, { ok: false, code: 'gone' })
  sampler.accept({ key }, true, true)
  assert.equal(sampler.report()?.organized, undefined)
})

test('group support turned off is distinct from an older T3 Code version', async () => {
  const row = { id: 'thread', title: 'Checkout', running: false, updatedAt: new Date().toISOString() }
  const result = await organizeLocalT3Thread({ id: key, threadId: row.id, environmentId,
    expiresAt: new Date().toISOString(), input: { action: 'ungroup' } }, {
    read: async () => ({ environmentId, rows: [row], more: false, groupsAvailability: 'disabled' }),
    dispatch: async () => { throw new Error('disabled groups must be refused before dispatch') },
  })
  assert.deepEqual(result, { ok: false, code: 'groups_disabled' })
})

test('the local organizer returns observed state with an ambiguous acknowledgement', async () => {
  const observedAt = new Date().toISOString()
  const row = { id: 'thread', title: 'Checkout', running: false, updatedAt: observedAt }
  const group = { id: 'previous', name: 'Previous' }
  let reads = 0
  const result = await organizeLocalT3Thread({ id: key, threadId: row.id, environmentId,
    expiresAt: observedAt, input: { action: 'ungroup' } }, {
    read: async () => ({ environmentId, rows: [{ ...row, group: reads++ ? null : group }],
      observedAt, more: false, supportsGroups: true }),
    dispatch: async command => {
      assert.deepEqual(command.previousGroup, group)
      return 'unknown'
    },
  })
  assert.deepEqual(result, { ok: false, code: 'unknown', row: { ...row, group: null } })
})

test('ticket watch emits structural attention tokens for pending requests, subagents, terminal stops and archives', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 't3-watch-stop-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const database = join(directory, 'statev2.sqlite')
  const db = new DatabaseSync(database)
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads(thread_id, project_id, title, updated_at, archived_at, deleted_at, payload_json);
    CREATE TABLE orchestration_v2_projection_runs(run_id, thread_id, ordinal, status);
    CREATE TABLE orchestration_v2_projection_runtime_requests(runtime_request_id, thread_id, status, created_at);
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('w-run','p','Running','2026-01-01',NULL,NULL,'{}'),
      ('w-stop','p','Stopped','2026-01-01',NULL,NULL,'{}'),
      ('w-arch','p','Archived','2026-01-01','2026-01-02',NULL,'{}'),
      ('c-sub','p','Child','2026-01-01',NULL,NULL,'{"lineage":{"parentThreadId":"w-run","relationshipToParent":"subagent"}}');
    INSERT INTO orchestration_v2_projection_runs VALUES
      ('r-1','w-run',1,'running'),
      ('r-2','w-stop',1,'failed'),
      ('r-3','w-arch',1,'running');
    INSERT INTO orchestration_v2_projection_runtime_requests VALUES
      ('req-sub','c-sub','pending','2026-01-01');
  `)
  db.close()
  await chmod(database, 0o600)
  const first = await readT3SessionDatabase(database, false, undefined, ['w-run', 'w-stop', 'w-arch'])
  assert.ok(first && first !== 'busy')
  const map1 = new Map<string, string[]>()
  for (const [writer, token] of first.attention ?? []) map1.set(writer, [...(map1.get(writer) ?? []), token])
  assert.equal(map1.get('w-run')?.length, 1, 'subagent pending request surfaces on parent writer')
  assert.equal(map1.get('w-stop')?.length, 1, 'failed run surfaces immediately')
  assert.equal(map1.get('w-arch')?.length, 1, 'archived thread surfaces immediately')

  // Transitioning w-run from running -> completed emits a brand-new stop token distinct from the subagent request.
  const db2 = new DatabaseSync(database)
  db2.exec("UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='r-1'")
  db2.close()
  const second = await readT3SessionDatabase(database, false, undefined, ['w-run', 'w-stop', 'w-arch'])
  assert.ok(second && second !== 'busy')
  const wRunTokens = (second.attention ?? []).filter(([w]) => w === 'w-run').map(([, tok]) => tok)
  assert.equal(wRunTokens.length, 2)
  assert.notEqual(wRunTokens[0], wRunTokens[1])
})
