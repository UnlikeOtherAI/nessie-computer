import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { unlinkSync } from 'node:fs'
import fs from 'node:fs/promises'
import { chmod, lstat, mkdtemp, readFile, readdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { callT3CodeMcpTool } from '../src/t3-code-mcp.js'
import { cursorKey, resume, type Position } from '../src/t3-session-cursor.js'
import { anchorOf, sessionPage } from '../src/t3-session-page.js'
import { sessionRow } from '../src/t3-session-model.js'
import { fails, fixture, item, link, time } from './t3-session-fixture.js'

const query = { tool: 't3_list_sessions', section: 'all', environmentId: 'all' }
const key = async () => Buffer.alloc(32)
const file = (dir: string, handle: string) => join(dir, handle.slice('nessie_page_'.length) + '.page')
const pages = async (dir: string) => (await readdir(dir)).filter(f => f.endsWith('.page'))
const posix = { skip: process.platform === 'win32' ? 'POSIX permission and symlink fixtures' : false }

async function storage(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 't3-storage-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const load = (cursor?: string) => resume(query, cursor, key, dir)
  const token = async (position: Position = {}) => (await load()).encode('local', new Map([['local', position]]))
  const save = async () => (await token()).save()
  return { dir, load, token, save }
}

test('history limit returns partial coverage and continues from the last emitted boundary', async t => {
  const { dir, load, token } = await storage(t)
  const seen = new Set(Array.from({ length: 27000 }, (_, i) => anchorOf(String(i))))
  const stored = await token({ seen, after: [Date.parse(time(9)), 'previous'] })
  await stored.save()
  assert.ok((await lstat(file(dir, stored.handle))).size < 512 * 1024)
  const scan = await load(stored.handle)
  assert.equal(scan.at('local').seen?.size, 27000)
  for (let i = 27000; i < 28000; i++) scan.at('local').seen!.add(anchorOf(String(i)))
  const source = { environmentId: 'local', label: 'Mac' }
  const rows = [10, 8, 7].map(n => sessionRow(source, { ...item('r' + n, n), id: 'r' + n, running: true }))
  const batch = { source, rows, state: 'complete' as const }
  const first = await sessionPage(query, scan, 'local', [batch], 1)
  assert.equal(first.reason, 'history_limit')
  assert.equal(first.complete, false)
  assert.equal(first.coverage[0]?.state, 'partial')
  assert.ok(first.nextCursor)
  const next = await load(first.nextCursor)
  assert.deepEqual(next.at('local').after, [Date.parse(time(8)), 'r8'])
  const last = await sessionPage(query, next, 'local', [batch], 1)
  assert.ok('rows' in last && last.rows.length === 1 && last.rows[0]?.id === 'r7')
  assert.equal(last.reason, 'history_limit')
  assert.equal(last.coverage[0]?.state, 'partial')
  assert.equal(last.complete, false)
  assert.equal(last.nextCursor, null)
})

test('corrupt key and unavailable directory use a safe cursor storage code', async t => {
  const { dir } = await storage(t)
  const broken = join(dir, 'cursor.key')
  await writeFile(broken, 'broken', { mode: 0o600 })
  const rows = [1, 2].map(n => ({ id: 'r' + n, title: 'test', updatedAt: time(n), running: false }))
  for (const cursorDirectory of [broken, dir]) {
    const run = callT3CodeMcpTool({ name: query.tool, args: { limit: 1 }, cursorDirectory,
      readSessions: async () => ({ environmentId: 'local', more: false, rows }) })
    await assert.rejects(run, error => fails('t3_cursor_storage_unavailable')(error)
      && error instanceof Error && !error.message.includes(dir))
  }
})

test('page cap rejects oversized ciphertext both before writing and before decoding', async t => {
  const { dir, load, token } = await storage(t)
  // Deliberately bypass normal row bounds to exercise both hard storage guards.
  const huge = await token({ after: [0, 'x'.repeat(512 * 1024)] })
  await assert.rejects(huge.save(), fails('t3_cursor_storage_unavailable'))
  assert.deepEqual(await pages(dir), [])
  await writeFile(file(dir, huge.handle), Buffer.from(huge.inline.slice('nessie_'.length), 'base64url'),
    { mode: 0o600 })
  await assert.rejects(load(huge.handle), fails('invalid_arguments'))
})

test('digest rejects another valid encrypted page substituted under an old handle', async t => {
  const { dir, save, load } = await storage(t)
  const old = await save()
  const other = await save()
  await writeFile(file(dir, old), await readFile(file(dir, other)))
  await assert.rejects(load(old), fails('invalid_arguments'))
})

test('invalid and traversal handles fail before key or filesystem access', async () => {
  let attempts = 0
  for (const id of ['../cursor.key', 'a'.repeat(63), '/tmp/other', '../' + 'a'.repeat(61)]) {
    await assert.rejects(resume(query, 'nessie_page_' + id, async () => { attempts++; return key() }),
      fails('invalid_arguments'))
  }
  assert.equal(attempts, 0)
})

test('page permissions must be owner-only', posix, async t => {
  const { dir, save, load } = await storage(t)
  const cursor = await save()
  const path = file(dir, cursor)
  assert.equal((await lstat(path)).mode & 0o777, 0o600)
  await chmod(path, 0o644)
  await assert.rejects(load(cursor), fails('invalid_arguments'))
})

test('symlink to valid ciphertext is refused and pruning never follows it', posix, async t => {
  const { dir, save, load } = await storage(t)
  const cursor = await save()
  const path = file(dir, cursor)
  await rename(path, path + '.target')
  await symlink(path + '.target', path)
  await assert.rejects(load(cursor), fails('invalid_arguments'))
  await save()
  assert.ok(!(await readdir(dir)).includes(path.split('/').at(-1)!))
  assert.ok((await lstat(path + '.target')).isFile())
})

test('stored cursor expiry uses the first authenticated issue time across new handles', async t => {
  const { load, save } = await storage(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const cursor = await save()
  now += 3599000
  const scan = await load(cursor)
  const next = await (await scan.encode('local', scan.positions)).save()
  now += 1000
  await assert.rejects(load(next), fails('invalid_arguments'))
})

test('publication prunes expired pages and orphaned key and page drafts only', async t => {
  const { dir, save, load } = await storage(t)
  const old = await save()
  const draft = '.' + 'a'.repeat(32)
  const stale = [file(dir, old) + draft, join(dir, 'cursor.key' + draft), join(dir, 'pages.lock' + draft)]
  for (const path of stale) await writeFile(path, '')
  const unrelated = join(dir, 'unrelated' + draft)
  await writeFile(unrelated, '')
  for (const path of [...stale, unrelated, file(dir, old)]) await utimes(path, 0, 0)
  const active = file(dir, old) + '.' + 'b'.repeat(32)
  await writeFile(active, '')
  await save()
  assert.equal((await pages(dir)).length, 1)
  await assert.rejects(load(old), fails('invalid_arguments'))
  for (const path of stale) await assert.rejects(lstat(path), { code: 'ENOENT' })
  for (const path of [unrelated, active]) assert.ok((await lstat(path)).isFile())
})

test('oldest page is evicted at the 128-file cap', async t => {
  const { dir, save, load } = await storage(t)
  const oldest = await save()
  const earlier = new Date(Date.now() - 5000)
  await utimes(file(dir, oldest), earlier, earlier)
  await seedFiles(dir, 127)
  const newest = await save()
  assert.equal((await pages(dir)).length, 128)
  await assert.rejects(load(oldest), fails('invalid_arguments'))
  assert.equal((await load(newest)).local, 'local')
})

async function seedFiles(dir: string, n: number) {
  await Promise.all(Array.from({ length: n }, (_, i) =>
    writeFile(join(dir, i.toString(16).padStart(64, '0') + '.page'), '', { mode: 0o600 })))
}

function child(t: TestContext, dir: string, code: string) {
  const proc = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code, dir],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  t.after(() => { if (proc.exitCode === null && !proc.signalCode) proc.kill() })
  const message = async () => {
    const cancel = new AbortController()
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(20000)])
    const exited = () => new Error('Cursor writer exited before sending IPC (exit ' + (proc.exitCode ?? proc.signalCode) + ')')
    if (proc.exitCode !== null || proc.signalCode) throw exited()
    try {
      return await Promise.race([
        once(proc, 'message', { signal }),
        once(proc, 'exit', { signal }).then(() => { throw exited() }),
      ])
    } finally { cancel.abort() }
  }
  return { proc, ready: message(), message }
}

test('writer exit before publication reports its status instead of waiting for IPC', async t => {
  const { dir } = await storage(t)
  const writer = child(t, dir, `
    process.once('message', () => process.exit(7))
    process.send('ready')
  `)
  await writer.ready
  const result = writer.message()
  writer.proc.send('go')
  await assert.rejects(result, /exit 7/u)
})

test('publication survives a 2.1 second lock hold and stages before acquisition', async t => {
  const { dir, save, load } = await storage(t)
  await save()
  const busy = new DatabaseSync(join(dir, 'pages.lock'))
  busy.exec('BEGIN IMMEDIATE')
  let timer: NodeJS.Timeout | undefined
  let holding = true
  interceptWrites(t, path => {
    if (path.includes('.page.')) timer = setTimeout(() => { busy.close(); holding = false }, 2100)
  })
  try {
    const handle = await save()
    assert.ok(timer && !holding)
    assert.equal((await load(handle)).local, 'local')
  } finally {
    clearTimeout(timer)
    if (holding) busy.close()
  }
})

test('simultaneous processes publishing after 127 stored pages cannot exceed the cap', async t => {
  const { dir } = await storage(t)
  await cursorKey(dir)
  await seedFiles(dir, 127)
  const writers = [1, 2].map(() => child(t, dir, `
    import { resume } from './src/t3-session-cursor.ts'
    import { once } from 'node:events'
    const scan = await resume(${JSON.stringify(query)}, undefined, undefined, process.argv[1])
    const token = await scan.encode('local', new Map())
    process.send('ready')
    await once(process, 'message')
    process.send(await token.save())
    process.disconnect()
  `))
  await Promise.all(writers.map(w => w.ready))
  const results = writers.map(w => w.message())
  for (const writer of writers) writer.proc.send('go')
  const handles = await Promise.all(results)
  assert.equal((await pages(dir)).length, 128)
  for (const [handle] of handles) assert.equal((await resume(query, handle, undefined, dir)).local, 'local')
})

test('a SIGKILL releases the publication lock without a stale timeout', async t => {
  const { dir, save, load } = await storage(t)
  await save()
  const holder = child(t, dir, `
    import { DatabaseSync } from 'node:sqlite'
    import { join } from 'node:path'
    const db = new DatabaseSync(join(process.argv[1], 'pages.lock'))
    db.exec('BEGIN IMMEDIATE')
    process.send('locked')
    setInterval(() => {}, 1000)
  `)
  await holder.ready
  let done = false
  const pending = save().then(handle => { done = true; return handle })
  await delay(100)
  assert.equal(done, false)
  const exit = once(holder.proc, 'exit')
  assert.ok(holder.proc.kill('SIGKILL'))
  assert.equal((await exit)[1], 'SIGKILL')
  assert.equal((await load(await pending)).local, 'local')
})

// Observe real filesystem writes, including drafts that are immediately removed.
function interceptWrites(t: TestContext, recorded: (path: string) => void) {
  const write = fs.writeFile
  const spy = t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof write>) => {
    await write(...args)
    recorded(String(args[0]))
  })
  syncBuiltinESMExports()
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports() })
}

for (const invalid of ['symlink', '0644']) {
  test('pages.lock refuses a ' + invalid + ' file before attempting publication', posix, async t => {
    const { dir, save } = await storage(t)
    await save()
    const lock = join(dir, 'pages.lock')
    if (invalid === 'symlink') {
      await rename(lock, lock + '.target')
      await symlink(lock + '.target', lock)
    } else await chmod(lock, 0o644)
    const drafts: string[] = []
    interceptWrites(t, path => drafts.push(path))
    await assert.rejects(save(), fails('t3_cursor_storage_unavailable'))
    assert.deepEqual(drafts, [])
    assert.equal((await pages(dir)).length, 1)
  })
}

test('aborting an MCP list waiting for pages.lock cannot publish or evict after release', async t => {
  const { dir, token } = await storage(t)
  const seen = new Set(Array.from({ length: 3000 }, (_, i) => anchorOf('r' + i)))
  const cursor = await (await token({ seen })).save()
  await seedFiles(dir, 127)
  const before = (await pages(dir)).sort()
  const busy = new DatabaseSync(join(dir, 'pages.lock'))
  const ctrl = new AbortController()
  const { f, deps, reader } = fixture()
  f.links = [link('one')]
  reader.call = async (name, args) => {
    if (name === 't3_thread_list' && args.environmentId === 'one') setTimeout(() => ctrl.abort(), 120)
    return f.call(name, args)
  }
  busy.exec('BEGIN IMMEDIATE')
  try {
    await assert.rejects(callT3CodeMcpTool({ ...deps, cursorDirectory: dir, name: query.tool,
      args: { environmentId: 'all', limit: 1, cursor }, signal: ctrl.signal }))
    assert.ok(ctrl.signal.aborted)
  } finally { busy.close() }
  await delay(250)
  assert.deepEqual((await pages(dir)).sort(), before)
})

test('cancelling the lock wait interrupts retries while the owner still holds it', async t => {
  const { dir, save, token } = await storage(t)
  await save()
  const busy = new DatabaseSync(join(dir, 'pages.lock'))
  busy.exec('BEGIN IMMEDIATE')
  try {
    const ctrl = new AbortController()
    const storing = (await token()).save(ctrl.signal)
    setTimeout(() => ctrl.abort(), 75)
    const start = performance.now()
    await assert.rejects(storing, { name: 'AbortError' })
    assert.ok(performance.now() - start < 1000)
  } finally { busy.close() }
})

test('cancelling after staging a page preserves expired files and removes only the draft', async t => {
  const { dir, save, token } = await storage(t)
  await utimes(file(dir, await save()), 0, 0)
  const before = (await readdir(dir)).sort()
  const ctrl = new AbortController()
  interceptWrites(t, path => { if (path.includes('.page.')) ctrl.abort() })
  await assert.rejects((await token()).save(ctrl.signal), { name: 'AbortError' })
  assert.ok(ctrl.signal.aborted)
  assert.deepEqual((await readdir(dir)).sort(), before)
})

test('eviction tolerates an expired draft disappearing before publication', async t => {
  const { dir, save, load } = await storage(t)
  const draft = join(dir, 'pages.lock.' + 'a'.repeat(32))
  const old = file(dir, await save())
  await writeFile(draft, '')
  for (const path of [draft, old]) await utimes(path, 0, 0)
  interceptWrites(t, path => { if (path.includes('.page.')) unlinkSync(draft) })
  const handle = await save()
  assert.equal((await load(handle)).local, 'local')
  assert.deepEqual((await pages(dir)).length, 1)
  await assert.rejects(lstat(draft), { code: 'ENOENT' })
})
