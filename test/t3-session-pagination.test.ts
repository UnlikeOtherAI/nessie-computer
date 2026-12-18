import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { callT3CodeMcpTool } from '../src/t3-code-mcp.js'
import { cursorKey } from '../src/t3-session-cursor.js'
import { fixture, fails, item, link, type Page } from './t3-session-fixture.js'

test('filtered merge waits for an unknown head beyond the five-page scan', async () => {
  const { f, page } = fixture()
  const pinned = (id: string, minute: number) => ({ ...item(id, minute), pinned: true })
  f.pageSize = 3 // five native pages with one-row overlap cover eleven distinct rows
  f.sources.set('one', [...Array.from({ length: 11 }, (_, n) => item('skip' + n, 20 - n)), pinned('newer', 8)])
  f.sources.set('local', [pinned('older', 3)])
  f.sources.set('two', [])
  const first = await page({ section: 'pinned' })
  assert.equal(first.complete, false)
  assert.ok(first.nextCursor)
  assert.deepEqual(first.rows, [])
  const second = await page({ section: 'pinned', cursor: first.nextCursor })
  assert.equal(second.complete, true)
  assert.deepEqual(second.rows.map(r => r.id), ['newer', 'older'])
})

test('merge stops at the final known head before an unseen native page', async () => {
  const { f, page } = fixture()
  f.pageSize = 2
  f.sources.set('one', Array.from({ length: 7 }, (_, n) => item('r' + n, 20 - n)))
  f.sources.set('local', [item('older', 1)])
  f.sources.set('two', [])
  const first = await page()
  const second = await page({ cursor: first.nextCursor })
  assert.deepEqual([...first.rows, ...second.rows].map(r => r.id), ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'older'])
})

test('the same reference cannot reappear when its activity moves back across the watermark', async () => {
  const { f, page } = fixture()
  const before = await page({ environmentId: 'one', limit: 1 })
  f.sources.set('one', [item('kid:abc%3A', 5), item('same', 4), item('only1', 3)])
  const next = await page({ environmentId: 'one', cursor: before.nextCursor })
  assert.deepEqual(next.rows.map(r => r.id), ['kid:abc%3A', 'only1'])
})

test('anchor rescan preserves unseen rows after three earlier deletions in a 30-row native page', async () => {
  const { f, page } = fixture()
  f.pageSize = 30
  const rows = Array.from({ length: 30 }, (_, n) => item('row' + n, 30 - n))
  f.sources.set('one', rows)
  const before = await page({ environmentId: 'one', limit: 10 })
  assert.equal(before.rows.length, 10)
  f.sources.set('one', rows.slice(3))
  const next = await page({ environmentId: 'one', cursor: before.nextCursor })
  assert.deepEqual(next.rows.map(r => r.id), rows.slice(10).map(r => r.threadId))
})

test('healthy sources without a selected project are complete and empty', async () => {
  const { f, reader, call } = fixture()
  reader.call = async (name, args) => args.environmentId === 'one' && name === 't3_project_list'
    ? { projects: [], nextCursor: null } : f.call(name, args)
  const result = await call('t3_thread_list', { environmentId: 'all', project: 'p' }) as Page
  assert.ok(result.complete)
  assert.ok(result.threads.length > 0 && result.threads.every(row => row.environmentId !== 'one'))
  assert.ok(!f.calls.some(c => c.name === 't3_thread_list' && c.args.environmentId === 'one'))
})

test('a project filter finds a later catalog match and treats an exhausted peer as empty', async () => {
  const { f, reader, call } = fixture()
  reader.call = async (name, args) => {
    if (name !== 't3_project_list') return f.call(name, args)
    const boundary = { id: 'r', title: 'Boundary' }
    if (args.cursor === 0) return { projects: [{ id: 'q', title: 'First' }, boundary], nextCursor: 2 }
    assert.equal(args.cursor, 1)
    return { projects: [boundary, { id: args.environmentId === 'one' ? 'other' : 'p', title: 'Later' }], nextCursor: null }
  }
  const result = await call('t3_thread_list', { environmentId: 'all', project: 'p' }) as Page
  assert.ok(result.complete)
  assert.equal(result.threads.length, 6)
  assert.ok(result.threads.every(row => row.environmentId !== 'one' && row.projectTitle === 'Later'))
  assert.ok(!f.calls.some(c => c.name === 't3_thread_list' && c.args.environmentId === 'one'))
})

test('a shifted project catalog boundary cannot report a missing project as complete', async () => {
  const { reader, call } = fixture()
  reader.call = async (_, args) => {
    if (!args.environmentId) return { environmentId: 'local', links: [link('one')] }
    if (args.cursor === 0) return { projects: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }], nextCursor: 2 }
    return { projects: [], nextCursor: null }
  }
  const result = await call('t3_thread_list', { environmentId: 'one', project: 'p' }) as Page
  assert.equal(result.complete, false)
  assert.equal(result.coverage[0]?.state, 'partial')
  assert.deepEqual(result.threads, [])
})

test('exhausted sources skip data calls while every page checks live links', async () => {
  const { f, page } = fixture()
  f.sources.set('one', [item('done', 30)])
  const first = await page({ limit: 1 })
  f.calls.length = 0
  const second = await page({ cursor: first.nextCursor, limit: 1 })
  assert.equal(f.calls[0]?.name, 't3_environment_links')
  assert.ok(!f.calls.some(c => c.args.environmentId === 'one'))
  f.links[0]!.status = 'unreachable'
  const last = await page({ cursor: second.nextCursor })
  assert.equal(last.coverage.find(s => s.environmentId === 'one')?.state, 'unreachable')
})

test('thirty emoji labels and invalid labels leave room for an oversized row and coverage', async () => {
  const { f, page } = fixture()
  f.links = Array.from({ length: 30 }, (_, i) => ({ ...link('peer' + i), label: '😀'.repeat(128) }))
  for (const peer of f.links) f.sources.set(peer.environmentId, [])
  f.links[0]!.label = ''
  f.links[1]!.label += 'too long'
  const escaped = '\u0001'
  const row = { ...item('z'.repeat(512), 32, escaped.repeat(240)), model: escaped.repeat(120),
    providerInstanceId: escaped.repeat(80), status: escaped.repeat(64), projectId: escaped.repeat(512) }
  f.sources.set('local', [row])
  for (const args of [{}, { environmentId: 'local' }]) {
    const result = await page(args)
    assert.ok(result.complete)
    assert.equal(result.rows[0]?.id, row.threadId)
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 10_000)
    if (!args.environmentId) {
      assert.equal(result.coverage.length, 31)
      assert.deepEqual(result.coverage.slice(1, 3).map(s => s.label), ['peer0', 'peer1'])
    }
  }
})

test('overflowing coverage and large histories resume across fresh processes with bounded handles', async t => {
  const cursorDirectory = await mkdtemp(join(tmpdir(), 't3-oversize-'))
  t.after(() => rm(cursorDirectory, { recursive: true, force: true }))
  const coverage = new Set<string>()
  const refs = new Set<string>()
  let cursor: string | undefined
  for (let i = 0; i < 10; i++) {
    const { f, deps } = fixture()
    f.links = Array.from({ length: 120 }, (_, n) => link('source-' + 'a'.repeat(70) + n))
    for (const peer of f.links) f.sources.set(peer.environmentId, [])
    const result = await callT3CodeMcpTool({ ...deps, cursorDirectory, name: 't3_list_sessions',
      args: { environmentId: 'all', cursor } }) as Page
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 10_000)
    assert.ok(result.coverage.length)
    for (const entry of result.coverage) coverage.add(entry.environmentId)
    for (const row of result.rows) {
      assert.ok(!refs.has(row.ref))
      refs.add(row.ref)
    }
    if (result.complete) break
    assert.ok(result.nextCursor)
    cursor = result.nextCursor
  }
  assert.equal(coverage.size, 121)
  assert.equal(refs.size, 3)
  assert.ok((await readdir(cursorDirectory)).some(name => name.endsWith('.page')))
})

test('concurrent first-use cursor keys are complete, identical and atomically published', async t => {
  const dir = await mkdtemp(join(tmpdir(), 't3-atomic-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const keys = await Promise.all(Array.from({ length: 24 }, () => cursorKey(dir)))
  assert.ok(keys.every(key => key.length === 32 && key.equals(keys[0]!)))
  assert.deepEqual(await readdir(dir), ['cursor.key'])
})

test('the authenticated one-hour expiry applies to the entire pagination chain', async t => {
  const { page } = fixture()
  const start = Date.now()
  t.mock.method(Date, 'now', () => start)
  const first = await page({ limit: 1 })
  t.mock.method(Date, 'now', () => start + 3599_000)
  const second = await page({ limit: 1, cursor: first.nextCursor })
  t.mock.method(Date, 'now', () => start + 3600_000)
  await assert.rejects(page({ cursor: second.nextCursor }), fails('invalid_arguments'))
})

test('one-row-late anchor cannot hide an older pinned thread below the watermark', async () => {
  const { f, page } = fixture()
  f.links = []
  const source = Array.from({ length: 600 }, (_, i) => ({ ...item('t' + i, 600 - i), pinned: i === 0 || i === 550 }))
  f.sources.set('local', source)
  const first = await page({ section: 'pinned' })
  assert.deepEqual(first.rows.map(row => row.id), ['t0'])
  assert.ok(first.nextCursor)
  const pin = source.splice(550, 1)[0]!
  source.splice(1, 0, { ...pin, updatedAt: new Date(Date.parse(source[0]!.updatedAt) - 30000).toISOString() })
  const second = await page({ section: 'pinned', cursor: first.nextCursor })
  assert.deepEqual(second.rows.map(r => r.id), ['t550'])
  assert.equal(second.complete, false)
  assert.equal(second.coverage[0]?.reason, 'changed_during_scan')
  assert.equal(second.reason, 'changed_during_scan')
  const last = await page({ section: 'pinned', cursor: second.nextCursor })
  assert.equal(last.complete, false)
  assert.equal(last.nextCursor, null)
  assert.equal(last.reason, 'changed_during_scan')
})

for (const change of ['head identity', 'head timestamp', 'total']) {
  test('multi-page source detects changed ' + change + ' with an intact overlap', async () => {
    const { f, page, reader } = fixture()
    f.links = []
    const source = Array.from({ length: 210 }, (_, i) => ({ ...item('t' + i, 210 - i), pinned: i === 100 }))
    f.sources.set('local', source)
    reader.call = async (name, args) => {
      const result = await f.call(name, args)
      if (name === 't3_thread_list' && args.cursor === 0 && args.limit === 100) {
        if (change === 'head identity') {
          const pinned = source.splice(100, 1)[0]!
          const head = source.shift()!
          source.unshift({ ...pinned, updatedAt: head.updatedAt })
          source.push({ ...item('replacement', 0), pinned: false })
        } else if (change === 'head timestamp') {
          source[0] = { ...source[0]!, updatedAt: item('new', 400).updatedAt }
        } else source.pop()
      }
      return result
    }
    const result = await page({ section: 'pinned' })
    assert.equal(result.complete, false)
    assert.equal(result.reason, 'changed_during_scan')
    assert.equal(result.coverage[0]?.state, 'partial')
    assert.equal(result.coverage[0]?.reason, 'changed_during_scan')
  })
}

test('an equal-width catalog replacement is detected at the end of a multi-page project filter', async () => {
  const { f, reader, call } = fixture()
  f.links = []
  const projects = Array.from({ length: 205 }, (_, i) => ({ id: 'p' + i, title: 'p' + i }))
  let changed = false
  reader.call = async (name, args) => {
    if (name !== 't3_project_list') return f.call(name, args)
    const cursor = Number(args.cursor)
    const result = { projects: projects.slice(cursor, cursor + 100),
      nextCursor: cursor + 100 < projects.length ? cursor + 100 : null }
    if (!changed) {
      projects[0] = { id: 'desired', title: 'new project' }
      changed = true
    }
    return result
  }
  const result = await call('t3_thread_list', { environmentId: 'all', project: 'desired' }) as Page
  assert.equal(result.complete, false)
  assert.equal(result.coverage[0]?.state, 'partial')
  assert.equal(result.reason, 'changed_during_scan')
})
