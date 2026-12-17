import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { callT3CodeMcpTool } from '../src/t3-code-mcp.js'
import { linkedPage } from '../src/t3-linked-sources.js'
import { windowsOwnsPorts } from '../src/t3-local-source.js'
import { resume } from '../src/t3-session-cursor.js'
import { sessionPage, type Batch } from '../src/t3-session-page.js'
import { fails, fixture, item, link, type Page } from './t3-session-fixture.js'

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
  assert.equal(result.complete, false)
  assert.equal(result.reason, 'changed_during_scan')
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

// Advance one virtual wave at a time. The real immediate drains pending
// promises between timer ticks, independent of CPU and test concurrency.
function fixtureClock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  return async (task: Promise<unknown>, waves: number[]) => {
    for (const ms of waves) {
      await new Promise<void>(resolve => setImmediate(resolve))
      t.mock.timers.tick(ms)
    }
    return await task as Page
  }
}

test('late sources missing the deadline rotate before nine hung peers and finish', async t => {
  const tick = fixtureClock(t)
  const { f, reader } = fixture()
  f.links = [...Array.from({ length: 9 }, (_, i) => link('hung-' + i)), link('healthy')]
  f.sources.set('healthy', [item('other', 5)])
  const calls: string[] = []
  reader.call = async (name, args) => {
    if (name === 't3_project_list') calls.push(String(args.environmentId))
    if (String(args.environmentId).startsWith('hung-')) return new Promise<never>(() => {})
    return f.call(name, args)
  }
  let cursor: string | null = null
  const ids: string[] = []
  for (let i = 0; i < 7; i++) {
    const scan = await resume(query, cursor ?? undefined, key)
    calls.length = 0
    const page = await tick(linkedPage(reader, query, scan, 1,
      { signal: new AbortController().signal, until: Date.now() + 125 }, 50), [50, 50, 25])
    if (i === 1) {
      const healthy = calls.indexOf('healthy')
      assert.ok(healthy >= 0)
      for (const [index, id] of calls.entries()) if (scan.at(id).attempted) assert.ok(index > healthy)
    }
    ids.push(...page.rows.map(row => row.id))
    cursor = page.nextCursor
    if (!cursor) break
  }
  assert.equal(cursor, null)
  assert.deepEqual(ids.sort(), ['local2', 'local3', 'other', 'same'])
})

test('a healthy source behind 13 hung peers stays deferred through repeated short slots', async t => {
  const tick = fixtureClock(t)
  const { f, reader } = fixture()
  f.sources.set('local', [])
  f.links = [...Array.from({ length: 13 }, (_, i) => link('hung-' + i)), link('healthy')]
  f.sources.set('healthy', [item('reachable', 5)])
  reader.call = async (name, args) => {
    if (String(args.environmentId).startsWith('hung-')) return new Promise<never>(() => {})
    if (args.environmentId === 'healthy' && name === 't3_project_list') {
      await new Promise(resolve => setTimeout(resolve, 65))
    }
    return f.call(name, args)
  }
  const ids: string[] = []
  let scan = await resume(query, undefined, key)
  for (let i = 0; i < 6; i++) {
    const page = await tick(linkedPage(reader, query, scan, 1,
      { signal: new AbortController().signal, until: Date.now() + 235 }, 100), [65, 35, 65, 35, 35])
    ids.push(...page.rows.map(row => row.id))
    if (!ids.length) assert.ok(page.nextCursor, 'healthy peer never got a full slot')
    if (!page.nextCursor) break
    scan = await resume(query, page.nextCursor, key)
    if (!ids.length) {
      assert.ok(scan.at('healthy').deferred || scan.at('healthy').waiting)
      assert.ok(!scan.at('healthy').attempted)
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
      if (unlink && page.coverage.some(entry => entry.environmentId === removed)) {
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

test('seven shortened rounds rotate slow peers and stop after three without progress', async t => {
  const tick = fixtureClock(t)
  const { f, reader } = fixture()
  const peers = ['slow-0', 'slow-1', 'slow-2']
  f.links = [...peers.map(id => link(id)), link('healthy')]
  f.sources.set('local', [])
  f.sources.set('healthy', [item('healthy-match', 5)])
  const calls: string[] = []
  reader.call = async (name, args) => {
    if (name === 't3_environment_links') await new Promise(resolve => setTimeout(resolve, 64))
    if (name === 't3_project_list') calls.push(String(args.environmentId))
    if (peers.includes(String(args.environmentId))) return new Promise<never>(() => {})
    // Two 38ms RPCs cannot both fit the 46ms left after discovery.
    if (args.environmentId === 'healthy') await new Promise(resolve => setTimeout(resolve, 38))
    return f.call(name, args)
  }
  let cursor: string | undefined
  for (let i = 0; i < 7; i++) {
    const scan = await resume(query, cursor, key)
    const page = await tick(linkedPage(reader, query, scan, 1,
      { signal: new AbortController().signal, until: Date.now() + 110 }, 75), [64, 38, 8])
    assert.equal(page.rows.length, 0)
    if (i === 0) assert.ok(!calls.includes('healthy'))
    if (i === 1) assert.ok(calls.includes('healthy'))
    if (!page.nextCursor) {
      // Round one completed the empty local source. Three idle rounds follow.
      assert.equal(i, 3)
      assert.equal(page.complete, false)
      assert.equal(page.reason, 'deadline')
      for (const source of page.coverage.slice(1)) {
        assert.equal(source.state, 'partial')
        assert.equal(source.reason, 'deadline')
      }
      return
    }
    cursor = page.nextCursor
  }
  assert.fail('empty scan did not terminate')
})

test('a healthy peer gets the next shortened slot ahead of three previous timeouts', async t => {
  const tick = fixtureClock(t)
  const { f, reader } = fixture()
  f.links = ['slow1', 'slow2', 'slow3', 'healthy'].map(id => link(id))
  f.sources.set('local', [])
  f.sources.set('healthy', [item('healthy-match', 5)])
  reader.call = async (name, args) => {
    if (String(args.environmentId).startsWith('slow')) return new Promise<never>(() => {})
    return f.call(name, args)
  }
  const run = async (cursor?: string) => tick(linkedPage(reader, query, await resume(query, cursor, key), 1,
    { signal: new AbortController().signal, until: Date.now() + 45 }, 75), [45])
  const first = await run()
  assert.ok(first.nextCursor)
  assert.deepEqual(first.rows, [])
  const next = await run(first.nextCursor)
  assert.deepEqual(next.rows.map(r => r.id), ['healthy-match'])
})

test('a fast failure in a shortened slot is unreachable without deferral', async () => {
  const { f, reader } = fixture()
  f.links = []
  reader.call = async (name, args) => {
    if (name === 't3_project_list') throw new Error('offline')
    return f.call(name, args)
  }
  const page = await linkedPage(reader, query, await resume(query, undefined, key), 1,
    { signal: new AbortController().signal, until: Date.now() + 200 }, 500) as Page
  assert.equal(page.nextCursor, null)
  assert.equal(page.coverage[0]?.state, 'unreachable')
})

test('128-link churn retires reported removals and ends with explicit bounded coverage', async t => {
  const dir = await mkdtemp(join(tmpdir(), 't3-churn-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { f, deps } = fixture()
  let cursor: string | undefined
  for (let round = 0; round < 32; round++) {
    f.links = Array.from({ length: 128 }, (_, i) => link([round, i, ''].join('-').padEnd(128, 'x')))
    f.sources.clear()
    for (const id of ['local', ...f.links.map(peer => peer.environmentId)]) f.sources.set(id, [])
    f.calls.length = 0
    const result = await callT3CodeMcpTool({ ...deps, cursorDirectory: dir, name: query.tool,
      args: { environmentId: 'all', cursor } }) as Page
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 10000)
    assert.equal(result.complete, false)
    if (!result.nextCursor) {
      assert.equal(result.reason, 'coverage_limit')
      return
    }
    cursor = result.nextCursor
    const scan = await resume(query, cursor, key, dir)
    assert.ok(scan.positions.size <= 257)
    if (round) {
      const removed = result.coverage.filter(entry => entry.state === 'restricted')
      assert.ok(removed.length)
      for (const entry of removed) {
        assert.equal(scan.positions.has(entry.environmentId), false)
        assert.equal(scan.covered.has(entry.environmentId), false)
      }
    }
  }
  assert.fail('directory churn did not terminate')
})

test('a relink after retirement cannot replay already emitted source-qualified rows', async () => {
  const { f, page } = fixture()
  f.links = [link('one')]
  const first = await page({ limit: 1 })
  assert.equal(first.rows[0]?.environmentId, 'one')
  f.links = []
  const second = await page({ limit: 1, cursor: first.nextCursor })
  assert.ok(second.nextCursor)
  assert.equal(second.coverage.find(c => c.environmentId === 'one')?.state, 'restricted')
  assert.equal((await resume(query, second.nextCursor, key)).positions.has('one'), false)
  f.links = [link('one')]
  const last = await page({ cursor: second.nextCursor })
  const refs = [...first.rows, ...second.rows, ...last.rows].map(r => r.ref)
  assert.equal(refs.length, 6)
  assert.equal(new Set(refs).size, 6)
})

test('reader setup and a full source slot leave time for cursor publication', async t => {
  const tick = fixtureClock(t)
  const { reader, f } = fixture()
  const start = Date.now()
  let publication = 0
  reader.call = (name, args) => args.environmentId === 'one' ? new Promise<never>(() => {}) : f.call(name, args)
  const result = await tick(callT3CodeMcpTool({
    name: query.tool, args: { environmentId: 'all', limit: 1 },
    openReader: async (_cli, _signal, until) => {
      assert.equal(until, start + 13000)
      await new Promise(resolve => setTimeout(resolve, 13000))
      return reader
    },
    cursorKey: async () => {
      publication = Date.now() - start
      await new Promise(resolve => setTimeout(resolve, 3400))
      return key()
    },
  }), [13000, 6500, 3400])
  assert.equal(publication, 19500)
  assert.ok(result.nextCursor)
})

const waiting = (environmentId: string): Batch => ({
  source: { environmentId, label: 'Waiting' }, rows: [], state: 'unreachable', waiting: true,
})

async function afterTwoIdleRounds() {
  const initial = await resume(query, undefined, key)
  const saved = await initial.encode('local', new Map(), new Map(), { idle: 2 })
  return resume(query, saved.inline, key)
}

for (const state of ['complete', 'stalled'] as const) {
  test('zero matches on a newly ' + state + ' source reset the idle counter once', async () => {
    const local: Batch = { source: { environmentId: 'local', label: 'Local' }, rows: [],
      state: state === 'complete' ? 'complete' : 'partial', stalled: state === 'stalled' }
    const batches = [local, waiting('peer')]
    const page = await sessionPage(query, await afterTwoIdleRounds(), 'local', batches, 1)
    assert.ok(page.nextCursor)
    const scan = await resume(query, page.nextCursor, key)
    assert.equal(scan.idle, 0)
    const next = await sessionPage(query, scan, 'local', batches, 1)
    assert.equal((await resume(query, next.nextCursor, key)).idle, 1)
  })
}

test('deadline with pending coverage marks the unreported tail explicitly', async () => {
  const batches = Array.from({ length: 128 }, (_, i) => waiting('pending-' + i))
  const page = await sessionPage(query, await afterTwoIdleRounds(), 'local', batches, 1)
  assert.ok(page.coverage.length > 0 && page.coverage.length < batches.length)
  assert.equal(page.complete, false)
  assert.equal(page.reason, 'coverage_limit')
  assert.equal(page.nextCursor, null)
  assert.ok(page.coverage.every(entry => entry.reason === 'deadline'))
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 10000)
})

test('late setup and discovery still give a healthy peer its first full slot', async t => {
  const tick = fixtureClock(t)
  const { f, reader } = fixture()
  reader.call = async (name, args) => {
    if (name === 't3_environment_links') await new Promise(resolve => setTimeout(resolve, 700))
    if (name === 't3_project_list') await new Promise(resolve => setTimeout(resolve, 6100))
    return f.call(name, args)
  }
  const page = await tick(callT3CodeMcpTool({
    name: query.tool, args: { environmentId: 'one' }, cursorKey: key,
    openReader: async () => {
      await new Promise(resolve => setTimeout(resolve, 12900))
      return reader
    },
  }), [12900, 700, 5900, 200])
  assert.equal(page.rows.length, 3)
  assert.equal(page.coverage[0]?.state, 'complete')
  assert.equal(page.complete, true)
  assert.equal(page.nextCursor, null)
})

test('late setup bounds discovery before it can consume the first source slot', async t => {
  const tick = fixtureClock(t)
  const { f, reader } = fixture()
  reader.call = async (name, args) => {
    if (name === 't3_environment_links') await new Promise(resolve => setTimeout(resolve, 1200))
    return f.call(name, args)
  }
  const page = callT3CodeMcpTool({
    name: query.tool, args: { environmentId: 'one' }, cursorKey: key,
    openReader: async () => {
      await new Promise(resolve => setTimeout(resolve, 13000))
      return reader
    },
  })
  await tick(assert.rejects(page, fails('t3_links_unavailable')), [13000, 1000, 200])
  assert.ok(!f.calls.some(call => call.name === 't3_project_list'))
})
