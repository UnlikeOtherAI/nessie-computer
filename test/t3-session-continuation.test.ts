import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { callT3CodeMcpTool } from '../src/t3-code-mcp.js'
import { linkedPage } from '../src/t3-linked-sources.js'
import { windowsOwnsPorts } from '../src/t3-local-source.js'
import { resume } from '../src/t3-session-cursor.js'
import { fixture, item, link, type Page } from './t3-session-fixture.js'

const query = { tool: 't3_list_sessions', section: 'all', environmentId: 'all' }
const key = async () => Buffer.alloc(32)

test('a native offset deletion cannot hide the only pinned match at row 101', async () => {
  const { f, reader, page } = fixture()
  f.links = [link('one')]
  f.sources.set('local', [])
  const rows = [...Array.from({ length: 100 }, (_, i) => item('ordinary-' + i, 200 - i)),
    { ...item('unseen-pinned', 55), pinned: true }]
  f.sources.set('one', rows)
  reader.call = async (name, args) => {
    const result = await f.call(name, args)
    if (name === 't3_thread_list' && args.environmentId === 'one' && args.cursor === 0) rows.shift()
    return result
  }
  const result = await page({ section: 'pinned' })
  assert.deepEqual(result.rows.map(row => row.id), ['unseen-pinned'])
  assert.equal(result.complete, true)
  assert.deepEqual(f.calls.filter(c => c.name === 't3_thread_list' && c.args.environmentId === 'one')
    .map(c => c.args.cursor), [0, 99, 0])
})

test('a repeatedly moving native boundary stops partial and releases the healthy match', async () => {
  const { f, reader, page } = fixture()
  f.links = [link('one')]
  f.sources.set('local', [{ ...item('healthy', 1), pinned: true }])
  const rows = Array.from({ length: 300 }, (_, i) => item('moving-' + i, 500 - i))
  f.sources.set('one', rows)
  reader.call = async (name, args) => {
    const result = await f.call(name, args)
    if (name === 't3_thread_list' && args.environmentId === 'one') rows.shift()
    return result
  }
  const result = await page({ section: 'pinned' })
  assert.equal(result.complete, false)
  assert.equal(result.coverage.find(s => s.environmentId === 'one')?.state, 'partial')
  assert.deepEqual(result.rows.map(row => row.id), ['healthy'])
  assert.equal(result.nextCursor, null)
})

function pinnedScan() {
  const { f, page } = fixture()
  f.links = [link('one')]
  f.sources.set('one', [...Array.from({ length: 550 }, (_, i) => item('r' + i, 600 - i)),
    { ...item('peer-match', 40), pinned: true }])
  f.sources.set('local', [{ ...item('healthy-match', 1), pinned: true }])
  return { rows: f.sources.get('one')!, page }
}

test('pinned scan progresses beyond 500 rows under nonmatching head inserts', async () => {
  const { rows, page } = pinnedScan()
  const ids: string[] = []
  let cursor: string | undefined
  for (let n = 0; n < 6; n++) {
    const result = await page({ section: 'pinned', cursor })
    ids.push(...result.rows.map(row => row.id))
    if (!result.nextCursor) break
    cursor = result.nextCursor
    rows.unshift(item('new' + n, 1000 + n))
  }
  assert.deepEqual(ids, ['peer-match', 'healthy-match'])
})

test('a repeated prefix with no usable anchor ends partial and releases a healthy source', async () => {
  const { rows, page } = pinnedScan()
  const first = await page({ section: 'pinned' })
  assert.ok(first.nextCursor)
  rows.unshift(...Array.from({ length: 150 }, (_, i) => item('new' + i, 1000 - i)))
  const second = await page({ section: 'pinned', cursor: first.nextCursor })
  assert.deepEqual(second.rows.map(row => row.id), ['healthy-match'])
  assert.equal(second.complete, false)
  assert.equal(second.coverage.find(entry => entry.environmentId === 'one')?.state, 'partial')
  assert.equal(second.nextCursor, null)
})

test('late sources missing the deadline rotate before nine hung peers and finish', async () => {
  const { f, reader } = fixture()
  f.links = [...Array.from({ length: 9 }, (_, i) => link('hung-' + i)), link('healthy')]
  f.sources.set('healthy', [item('other', 5)])
  const calls: string[] = []
  reader.call = async (name, args, signal) => {
    if (name === 't3_project_list') calls.push(String(args.environmentId))
    if (String(args.environmentId).startsWith('hung-')) await delay(400, undefined, { signal })
    if (args.environmentId === 'healthy') await delay(10, undefined, { signal })
    return f.call(name, args)
  }
  let cursor: string | null = null
  const ids: string[] = []
  for (let i = 0; i < 7; i++) {
    const scan = await resume(query, cursor ?? undefined, key)
    calls.length = 0
    const page = await linkedPage(reader, query, scan, 1,
      { signal: new AbortController().signal, until: Date.now() + 125 }, 50) as Page
    if (i === 1) assert.ok(calls.slice(0, 4).includes('healthy'))
    ids.push(...page.rows.map(row => row.id))
    cursor = page.nextCursor
    if (!cursor) break
  }
  assert.equal(cursor, null)
  assert.deepEqual(ids.sort(), ['local2', 'local3', 'other', 'same'])
})

test('a healthy source behind 13 hung peers stays deferred through repeated short slots', async () => {
  const { f, reader } = fixture()
  f.sources.set('local', [])
  f.links = [...Array.from({ length: 13 }, (_, i) => link('hung-' + i)), link('healthy')]
  f.sources.set('healthy', [item('reachable', 5)])
  reader.call = async (name, args, signal) => {
    if (String(args.environmentId).startsWith('hung-')) await delay(1000, undefined, { signal })
    if (args.environmentId === 'healthy' && name === 't3_project_list') await delay(65, undefined, { signal })
    return f.call(name, args)
  }
  const ids: string[] = []
  let scan = await resume(query, undefined, key)
  for (let i = 0; i < 6; i++) {
    const page = await linkedPage(reader, query, scan, 1,
      { signal: new AbortController().signal, until: Date.now() + 235 }, 100) as Page
    ids.push(...page.rows.map(row => row.id))
    if (!ids.length) assert.ok(page.nextCursor, 'healthy peer never got a full slot')
    if (!page.nextCursor) break
    scan = await resume(query, page.nextCursor, key)
    if (!ids.length) {
      assert.equal(scan.at('healthy').deferred, true)
      assert.equal(scan.at('healthy').attempted, false)
    }
  }
  assert.deepEqual(ids, ['reachable'])
})

test('a shortened first round keeps a cursor even if no peer got a full turn', async () => {
  const { f, reader } = fixture()
  f.links = []
  reader.call = async (name, args, signal) => {
    if (name === 't3_project_list') await delay(200, undefined, { signal })
    return f.call(name, args)
  }
  const first = await linkedPage(reader, query, await resume(query, undefined, key), 10,
    { signal: new AbortController().signal, until: Date.now() + 70 }, 500) as Page
  assert.ok(first.nextCursor)
  const scan = await resume(query, first.nextCursor, key)
  assert.equal(scan.at('local').deferred, true)
  reader.call = (name, args) => f.call(name, args)
  const last = await linkedPage(reader, query, scan, 10,
    { signal: new AbortController().signal, until: Date.now() + 1000 }, 500) as Page
  assert.equal(last.rows.length, 3)
  assert.equal(last.complete, true)
})

for (const unlink of [false, true]) {
  test('coverage follows 121 source IDs across ' + (unlink ? 'unlink and reorder' : 'reordering'), async t => {
    const dir = await mkdtemp(join(tmpdir(), 't3-coverage-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const { f, deps } = fixture()
    f.links = Array.from({ length: 120 }, (_, n) => link('source-' + 'a'.repeat(108) + String(n).padStart(3, '0')))
    const expected = ['local', ...f.links.map(l => l.environmentId)]
    const removed = expected.at(-1)!
    for (const id of expected) f.sources.set(id, [])
    const ids: string[] = []
    let cursor: string | null = null
    for (let i = 0; i < 10; i++) {
      const page = await callT3CodeMcpTool({ ...deps, cursorDirectory: dir, name: query.tool,
        args: { environmentId: 'all', cursor: cursor ?? undefined } }) as Page
      ids.push(...page.coverage.map(entry => entry.environmentId))
      if (i === 0) {
        assert.ok(!ids.includes(removed))
        if (unlink) f.links.pop()
        f.links.reverse()
      }
      if (unlink && ids.includes(removed)) {
        assert.deepEqual(page.coverage.find(entry => entry.environmentId === removed),
          { environmentId: removed, label: 'Unavailable', state: 'restricted' })
      }
      cursor = page.nextCursor
      if (!cursor) {
        assert.equal(page.complete, !unlink)
        break
      }
    }
    assert.equal(cursor, null)
    assert.deepEqual(ids.sort(), expected.sort())
  })
}

test('an already reported computer reappears as restricted after unlink during coverage paging', async t => {
  const dir = await mkdtemp(join(tmpdir(), 't3-coverage-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { f, deps } = fixture()
  f.links = Array.from({ length: 120 }, (_, i) => link('source-' + 'a'.repeat(108) + String(i).padStart(3, '0')))
  for (const id of ['local', ...f.links.map(l => l.environmentId)]) f.sources.set(id, [])
  const victim = f.links[0]!.environmentId
  f.links[0]!.label = 'First computer'
  const states = []
  let cursor: string | null = null
  for (let i = 0; i < 10; i++) {
    const page = await callT3CodeMcpTool({ ...deps, cursorDirectory: dir, name: query.tool,
      args: { environmentId: 'all', cursor: cursor ?? undefined } }) as Page
    assert.equal(page.complete, false)
    states.push(...page.coverage.filter(c => c.environmentId === victim))
    if (!i) f.links.shift()
    cursor = page.nextCursor
    if (!cursor) break
  }
  assert.equal(cursor, null)
  assert.deepEqual(states, [
    { environmentId: victim, label: 'First computer', state: 'complete' },
    { environmentId: victim, label: 'Unavailable', state: 'restricted' },
  ])
})

test('Windows bearer verification rejects a foreign co-owner on the same IPv4 port', async () => {
  const check = (pids: string, bearer = true) => windowsOwnsPorts({ pid: 41, port: 3177 }, [], bearer,
    async (_, args) => {
      const script = args.at(-1)!
      assert.match(script, /Get-NetTCPConnection -State Listen -LocalPort 3177/u)
      assert.doesNotMatch(script, /-OwningProcess/u)
      return pids
    })
  assert.ok(await check('41\r\n41'))
  assert.ok(!await check(''))
  assert.ok(!await check('42'))
  assert.ok(!await check('41\r\n42'))
  assert.ok(await check('41\r\n42', false))
})

test('cancellation before page construction never derives a cursor key', async () => {
  const { f, reader } = fixture()
  const cancel = new AbortController()
  reader.call = async (name, args) => {
    if (name === 't3_thread_list') cancel.abort()
    return f.call(name, args)
  }
  let keys = 0
  const scan = await resume(query, undefined, async () => { keys++; return key() })
  await assert.rejects(linkedPage(reader, query, scan, 1,
    { signal: cancel.signal, until: Date.now() + 5000 }), { name: 'AbortError' })
  assert.equal(keys, 0)
})
