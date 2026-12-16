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
