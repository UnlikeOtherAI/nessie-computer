import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { T3SessionsReportSchema } from '@nessie/executor-protocol'
import { readLocalT3Sessions } from '../src/t3-local-sessions.js'
import { isT3ServerProgram, windowsOwnsPorts } from '../src/t3-local-source.js'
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

test('an elevated T3 on Windows is trusted only as the process that wrote its runtime file', async () => {
  const scriptFor = async (hiddenSince?: number) => {
    let script = ''
    const owned = await windowsOwnsPorts({ pid: 42, port: 3773, ...(hiddenSince === undefined ? {} : { hiddenSince }) },
      ['C:\\Users\\a\\.t3\\userdata'], false, async (_program, args) => { script = args.at(-1)!; return '42' })
    return { owned, script }
  }
  const hidden = await scriptFor(1_765_504_339_937)
  assert.equal(hidden.owned, true)
  assert.ok(hidden.script.includes('if ($process.ReturnValue -eq 2) { if (!$p -or '
    + '([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() -gt 1765504339937) { exit } }'))
  // Without the file's time there is no proof, so a refused owner lookup ends the check.
  assert.match((await scriptFor()).script, /ReturnValue -eq 2\) \{ exit \}/u)
  // A readable owner is still compared; the file's time never overrides another person's process.
  assert.match(hidden.script, /elseif \(\$process\.Sid -ne \$owner\) \{ exit \}/u)
})

const key = '336f832f-0407-4d57-8838-f22bea23690a'
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

test('only current top-level sessions of a live local server are listed', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 't3-local-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const server = createServer(socket => socket.end())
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
      ('old','a','hidden','2026-01-01','archived',NULL,'{}'),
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
  const expected = { more: false, rows: [
    { id: 'top', title: 'Fix search', updatedAt: '2026-01-01T00:00:00.000Z', running: true,
      section: 'working', status: 'working', activityAt: '2026-01-01T00:00:00.000Z' },
  ] }
  assert.deepEqual(await readT3SessionDatabase(database), expected)
  assert.deepEqual(await readLocalT3Sessions(directory), { environmentId, ...expected })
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
