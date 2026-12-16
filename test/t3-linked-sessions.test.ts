import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cursorKey } from '../src/t3-session-cursor.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createT3CodeMcp, callT3CodeMcpTool, T3CodeMcpError } from '../src/t3-code-mcp.js'
import { type Reader, SourceError } from '../src/t3-read-client.js'
import { type Coverage, type Row } from '../src/t3-session-model.js'

const time = (minute: number) => new Date(Date.UTC(2026, 11, 1, 12, minute)).toISOString()
const item = (threadId: string, minute: number, title = threadId) => ({
  threadId, projectId: 'p', title, updatedAt: time(minute), status: 'running',
  ...threadId.startsWith('kid') ? { parentThreadId: 'parent', relationshipToParent: 'subagent' } : {},
})
const link = (environmentId: string, status = 'reachable') => ({
  environmentId, label: environmentId.toUpperCase(), status, lastError: 'private diagnostic',
  expiresAt: '2099-01-01T00:00:00Z',
})
type Page = { rows: Row[]; threads: Row[]; coverage: Coverage[]; complete: boolean; nextCursor: string | null }
type Args = Record<string, unknown>
const fixture = () => {
  const sources = new Map([
    ['local', [item('same', 10), item('local2', 6), item('local3', 4)]],
    ['one', [item('same', 11), item('kid:abc%3A', 5), item('only1', 3)]],
    ['two', [item('revoke', 9), item('safe', 8), item('safe2', 7)]],
  ])
  const calls: Array<{ name: string; args: Args }> = []
  const denied = new Set<string>()
  const restricted = new Set<string>()
  const f = {
    links: [link('one'), link('two')], sources, denied, restricted, calls, body: '', pageSize: 100,
    async call(name: string, args: Args) {
      calls.push({ name, args })
      if (name === 't3_environment_links') return { environmentId: 'local', links: f.links }
      const id = String(args.environmentId)
      if (restricted.has(id)) throw new SourceError('restricted')
      if (name === 't3_project_list') return { projects: [{ id: 'p', title: 'Project ' + id }], nextCursor: null }
      const rows = sources.get(id)!.filter(row => !denied.has(row.threadId))
      if (name === 't3_thread_list') {
        const cursor = Number(args.cursor)
        const end = cursor + Math.min(Number(args.limit), f.pageSize)
        return { threads: rows.slice(cursor, end), nextCursor: end < rows.length ? end : null, total: rows.length }
      }
      assert.equal(name, 't3_thread_read')
      const thread = rows.find(row => row.threadId === args.threadId)
      if (!thread) throw new Error('forbidden private title and message')
      return { thread, items: [
        { position: 12, type: 'assistant_message', text: f.body || 'answer ' + id },
        { position: 10, type: 'user_message', text: 'question' },
      ] }
    },
  }
  const reader: Reader = { local: { environmentId: 'local', label: 'Local' },
    call: (name, args) => f.call(name, args), close: async () => {} }
  const deps = { cursorKey: async () => Buffer.alloc(32), openReader: async () => reader,
    runCli: async () => { throw Error('unexpected CLI call') } }
  const call = (name: string, args: Args) => callT3CodeMcpTool({ name, args, ...deps })
  const page = (args: Args = {}) => call('t3_list_sessions', { environmentId: 'all', ...args }) as Promise<Page>
  const show = (threadId: string, args: Args = {}) => call('t3_thread_show', { threadId, ...args })
  return { f, reader, deps, call, page, show }
}
const fails = (code: string) => (e: unknown) => e instanceof T3CodeMcpError && e.code === code
  && !/private|secret|forbidden/u.test(e.message)

test('source-qualified refs route identical ids, child ids, and explicit source reads through local T3', async () => {
  const { page, f, show, call } = fixture()
  const result = await page()
  assert.equal(result.complete, true)
  assert.equal(result.nextCursor, null)
  assert.deepEqual(result.rows.slice(0, 2).map(row => row.ref), ['t3:one:same', 't3:local:same'])
  for (const row of result.rows) {
    assert.equal(row.projectTitle, 'Project ' + row.environmentId)
    assert.equal(row.activityAt, row.updatedAt)
    assert.equal(row.status, 'running')
    assert.ok(row.label)
  }
  const child = result.rows.find(row => row.kind === 'delegated')!
  assert.equal(child.parentThreadId, 'parent')
  assert.equal(child.id, 'kid:abc%3A')
  for (const row of [child, ...result.rows.slice(0, 2)]) {
    const read = await show(row.ref) as { messages: { text: string }[] }
    assert.deepEqual(read.messages.map(m => m.text), ['question', 'answer ' + row.environmentId])
  }
  await show('safe', { environmentId: 'two', messages: 3 })
  assert.deepEqual(f.calls.at(-1)?.args, {
    environmentId: 'two', threadId: 'safe', view: 'messages', limit: 3, runLimit: 1, maxCharsPerItem: 12_000,
  })
  const selected = await call('t3_thread_list', { environmentId: 'one', project: 'p' }) as Page
  assert.equal(selected.threads.length, 3)
  assert.ok(selected.threads.every(row => row.environmentId === 'one'))
  assert.equal(f.calls.at(-1)?.args.projectId, 'p')
  assert.equal(f.calls.at(-1)?.args.includeSubagents, true)
})

test('offline source and separate thread revocation, then reconnect without duplicates or disclosures', async () => {
  const { f, page, show } = fixture()
  const first = await page({ limit: 3 })
  assert.equal(first.complete, false)
  const old = first.rows.find(row => row.id === 'revoke')!
  const offline = first.rows.find(row => row.environmentId === 'one')!
  await show(old.ref)
  f.links[0]!.status = 'unreachable'
  f.denied.add('revoke')
  f.sources.get('one')![1]!.title = 'hidden title'
  const middle = await page({ cursor: first.nextCursor, limit: 2 })
  assert.equal(middle.complete, false)
  const down = middle.coverage.find(c => c.environmentId === 'one')
  assert.deepEqual(down, { environmentId: 'one', label: 'ONE', state: 'unreachable' })
  assert.ok(!middle.rows.some(row => row.environmentId === 'one'))
  assert.doesNotMatch(JSON.stringify(middle), /revoke|hidden|diagnostic|total|count/iu)
  await assert.rejects(show(old.ref), fails('t3_thread_read_unavailable'))
  await assert.rejects(show(offline.ref), fails('t3_thread_read_unavailable'))
  const healthy = await show(middle.rows.find(row => row.id === 'safe')!.ref)
  assert.match(JSON.stringify(healthy), /answer two/u)
  f.links[0]!.status = 'reachable'
  f.sources.get('one')!.unshift(item('new', 12))
  const last = await page({ cursor: middle.nextCursor })
  assert.equal(last.complete, true)
  const refs = [...first.rows, ...middle.rows, ...last.rows].map(row => row.ref)
  assert.equal(new Set(refs).size, refs.length)
  assert.equal(refs.length, 9)
  assert.ok(!last.rows.some(row => row.id === 'new'))
  await assert.rejects(show(old.ref), fails('t3_thread_read_unavailable'))
})

test('unlinked, restricted, expired and unknown sources expose no rows or counts and never fall back', async () => {
  const { page, show, f } = fixture()
  const old = (await page()).rows[0]!.ref
  f.links.shift()
  f.restricted.add('two')
  f.links.push({ ...link('expired'), expiresAt: time(1) })
  const result = await page()
  assert.equal(result.complete, false)
  assert.deepEqual(result.coverage.slice(1), [
    { environmentId: 'two', label: 'TWO', state: 'restricted' },
    { environmentId: 'expired', label: 'EXPIRED', state: 'expired' },
  ])
  assert.ok(result.rows.every(row => row.environmentId === 'local'))
  assert.doesNotMatch(JSON.stringify(result), /revoke|safe|diagnostic|total|count/iu)
  const unknown = await page({ environmentId: 'unknown' })
  assert.equal(unknown.coverage[0]?.state, 'restricted')
  assert.deepEqual(unknown.rows, [])
  f.calls.length = 0
  for (const ref of [old, 't3:expired:same', 't3:unknown:same']) {
    await assert.rejects(show(ref), fails('t3_thread_read_unavailable'))
  }
  assert.ok(f.calls.every(call => call.name === 't3_environment_links'))
  await assert.rejects(show('t3:two:safe'), fails('t3_thread_read_unavailable'))
})

test('failed child reads are distinct, even if the source has disappeared and native ids contain colons', async () => {
  const { page, show, f } = fixture()
  const child = (await page()).rows.find(row => row.kind === 'delegated')!
  f.denied.add(child.id)
  await assert.rejects(show(child.ref), fails('t3_delegated_child_read_unavailable'))
  f.links.shift()
  await assert.rejects(show(child.ref), fails('t3_delegated_child_read_unavailable'))
  await assert.rejects(show('thread:delegated-task:foo%3A'), fails('t3_delegated_child_read_unavailable'))
  await assert.rejects(show('t3:one:plain'), fails('t3_thread_read_unavailable'))
})

test('invalid references, mismatched sources and remote writes are refused before dispatch', async () => {
  const { show, call, f } = fixture()
  for (const ref of ['t3:', 't3::id', 't3:one:', 't3:all:id', 't3:one:id#bad', 't3:http//host:id']) {
    await assert.rejects(show(ref), fails('invalid_arguments'))
  }
  await assert.rejects(show('t3:one:a', { environmentId: 'two' }), fails('invalid_arguments'))
  await assert.rejects(call('t3_thread_send', { threadId: 't3:one:a', message: 'x' }), fails('invalid_arguments'))
  for (const name of ['t3_thread_start', 't3_thread_send']) {
    await assert.rejects(call(name, { environmentId: 'one', message: 'x' }), fails('invalid_arguments'))
  }
  assert.deepEqual(f.calls, [])
})

test('cursor binds filters, rejects tampering and advances through upstream pages and changed offsets', async () => {
  const { page, f, call } = fixture()
  f.pageSize = 2
  const first = await page({ limit: 4 })
  const cursor = first.nextCursor!
  for (const args of [{ cursor: cursor + 'x' }, { cursor, section: 'working' }, { cursor, environmentId: 'one' },
    { cursor: 12 }, { limit: 0 }, { section: 'unknown' }]) {
    await assert.rejects(page(args), fails('invalid_arguments'))
  }
  await assert.rejects(call('t3_thread_list', { environmentId: 'all', cursor }), fails('invalid_arguments'))
  f.sources.get('two')!.shift()
  const second = await page({ cursor })
  assert.equal(second.complete, true)
  assert.equal(second.rows.length, 5)
  assert.equal(new Set([...first.rows, ...second.rows].map(row => row.ref)).size, 9)
  assert.ok(f.calls.some(c => c.args.cursor === 2))
})

test('one hanging source times out and fan-out stays bounded', async () => {
  const { f, reader, deps } = fixture()
  let active = 0
  let peak = 0
  for (let i = 0; i < 8; i++) {
    f.links.push(link('peer' + i))
    f.sources.set('peer' + i, [item('same', 1)])
  }
  reader.call = async (name, args, signal) => {
    if (name === 't3_thread_list') {
      peak = Math.max(++active, peak)
      if (args.environmentId === 'one') await new Promise<void>(done =>
        signal.addEventListener('abort', () => done(), { once: true }))
      else await new Promise(done => setTimeout(done, 1))
      active--
    }
    return f.call(name, args)
  }
  const result = await callT3CodeMcpTool({ ...deps, name: 't3_list_sessions',
    args: { environmentId: 'all', limit: 100 }, timeoutMs: 80 }) as Page
  assert.equal(result.complete, false)
  assert.equal(result.coverage.find(c => c.environmentId === 'one')?.state, 'unreachable')
  assert.ok(result.rows.some(r => r.environmentId === 'peer7'))
  assert.ok(peak > 1 && peak <= 3)
})

test('real MCP envelopes stay within budget for both lists and show, including escaped and multibyte text', async () => {
  const { deps, f } = fixture()
  const huge = '\u0001😀"\\'.repeat(600)
  const rows = Array.from({ length: 201 }, (_, i) => item('item' + i, 300 - i, huge))
  f.sources.set('one', rows)
  f.body = huge.repeat(50)
  const [left, right] = InMemoryTransport.createLinkedPair()
  const server = createT3CodeMcp({ ...deps, localId: async () => 'local',
    readSessions: async () => ({ environmentId: 'local', more: false,
      rows: rows.map(row => ({ ...row, id: row.threadId, running: true })) }),
    runCli: async (_, argv) => argv[1] === 'list' ? rows : {
      thread: rows[0], messages: Array.from({ length: 100 }, () => ({ role: 'user', text: huge })),
    } })
  const client = new Client({ name: 'fixture', version: '1' })
  await Promise.all([server.connect(left), client.connect(right)])
  try {
    const call = async (name: string, args: Args) => {
      const result = await client.callTool({ name, arguments: args })
      assert.ok(!result.isError)
      const bytes = Buffer.byteLength(JSON.stringify({ ...result, success: true }))
      assert.ok(bytes <= 48 * 1024, 'serialized MCP envelope was ' + bytes + ' bytes')
      const text = (result.content as { text: string }[])[0]!.text
      assert.ok(Buffer.byteLength(text) <= 10_000 && text.length <= 10_000)
      return JSON.parse(text)
    }
    for (const name of ['t3_list_sessions', 't3_thread_list']) {
      for (const scope of [{}, { environmentId: 'one' }]) {
        let cursor
        const ids: string[] = []
        do {
          const page = await call(name, { ...scope, limit: 200, cursor })
          const entries = (page.rows ?? page.threads) as Row[]
          assert.ok(entries.length && entries.length < 200)
          ids.push(...entries.map(row => row.id))
          cursor = page.nextCursor
          assert.equal(page.complete, !cursor)
          assert.ok(ids.length <= rows.length)
        } while (cursor)
        assert.deepEqual(ids, rows.map(row => row.threadId))
      }
    }
    for (const threadId of ['item0', 't3:one:item0']) {
      const read = await call('t3_thread_show', { threadId, messages: 100 })
      assert.equal(read.truncated, true)
      assert.match(read.messages.at(-1).text, /\[truncated\]$/u)
    }
  } finally { await client.close(); await server.close() }
})

test('local CLI project paths, source ties and partial sidebar snapshots stay local', async () => {
  const result = await callT3CodeMcpTool({ name: 't3_thread_list', args: { project: '/example path' },
    localId: async () => 'mac', runCli: async (_, args) => {
      assert.deepEqual(args, ['thread', 'list', '--json', '--project', '/example path'])
      return [item('b', 2), item('a', 2), item('a', 2)]
    } }) as Page
  assert.deepEqual(result.threads.map(row => row.id), ['b', 'a'])
  const partial = await callT3CodeMcpTool({ name: 't3_list_sessions', args: {}, readSessions: async () =>
    ({ environmentId: 'mac', more: true, rows: [] }) }) as Page
  assert.equal(partial.complete, false)
  assert.equal(partial.coverage[0]?.state, 'partial')
})

test('a reachable link can reject the live page, even after permitting the project list', async () => {
  const { f, reader, page, show } = fixture()
  const first = await page({ limit: 1 })
  const ref = first.rows[0]!.ref
  reader.call = async (name, args) => {
    if (args.environmentId === 'one' && (name === 't3_thread_list' || name === 't3_thread_read')) {
      throw new SourceError('restricted')
    }
    return f.call(name, args)
  }
  const next = await page({ cursor: first.nextCursor })
  assert.deepEqual(next.coverage[1], { environmentId: 'one', label: 'ONE', state: 'restricted' })
  assert.ok(next.rows.every(row => row.environmentId !== 'one'))
  assert.doesNotMatch(JSON.stringify(next), /Project one|only1|total|diagnostic/u)
  await assert.rejects(show(ref), fails('t3_thread_read_unavailable'))
})

test('standalone and delegated reads have the same authorization boundaries locally and remotely', async () => {
  const { f, page, show } = fixture()
  f.sources.get('local')!.push(item('kid:local', 2))
  const rows = (await page()).rows
  for (const id of ['local', 'one']) {
    for (const kind of ['delegated', 'standalone']) {
      const row = rows.find(row => row.environmentId === id && row.kind === kind)!
      f.denied.delete(row.id)
      const read = await show(row.ref) as { thread: Row }
      assert.equal(read.thread.ref, row.ref)
      assert.equal(read.thread.kind, kind)
      f.denied.add(row.id)
      const code = kind === 'delegated' ? 't3_delegated_child_read_unavailable' : 't3_thread_read_unavailable'
      await assert.rejects(show(row.ref), fails(code))
    }
  }
})

test('system messages keep their T3 role for local CLI and linked reads', async () => {
  const { reader, f, show } = fixture()
  const thread = item('same', 11)
  const messages = [{ role: 'system', text: 'Synthetic system event' }]
  reader.call = async (name, args) => name === 't3_thread_read' ? {
    thread, items: [{ type: 'user_message', createdBy: 'system', position: 1, text: messages[0]!.text }],
  } : f.call(name, args)
  const local = await callT3CodeMcpTool({ name: 't3_thread_show', args: { threadId: 'same' },
    runCli: async () => ({ thread, messages }) })
  for (const result of [local, await show('t3:one:same')]) {
    assert.deepEqual(JSON.parse(JSON.stringify(result)).messages, messages)
  }
})

test('delegation between environments exposes the parent pointer without its title', async () => {
  const { f, page } = fixture()
  Object.assign(f.sources.get('one')![0]!, {
    delegatedFrom: { threadId: 'remote-parent', environmentId: 'other', title: 'do not echo this' },
  })
  const row = (await page()).rows[0]!
  assert.equal(row.kind, 'delegated')
  assert.equal(row.parentThreadId, 'remote-parent')
  assert.equal(row.parentEnvironmentId, 'other')
  assert.doesNotMatch(JSON.stringify(row), /do not echo this/u)
})

test('T3 native page boundaries preserve equal timestamps, offsets and cursor integrity across restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-cursor-'))
  try {
    const rows = Array.from({ length: 207 }, (_, i) => item(String(1000 - i).padStart(4, '0'), 8))
    const ids: string[] = []
    let cursor: string | null | undefined
    do {
      const { f, deps } = fixture()
      f.sources.set('one', rows)
      const args = { environmentId: 'one', limit: 35, cursor }
      const result = await callT3CodeMcpTool({ ...deps, cursorKey: () => cursorKey(dir),
        name: 't3_thread_list', args }) as Page
      ids.push(...result.threads.map(t => t.id))
      assert.ok(ids.length <= rows.length)
      cursor = result.nextCursor
      if (cursor) {
        const changed = cursor.slice(0, 12) + (cursor[12] === 'X' ? 'Y' : 'X') + cursor.slice(13)
        await assert.rejects(callT3CodeMcpTool({ ...deps, cursorKey: () => cursorKey(dir),
          name: 't3_thread_list', args: { ...args, cursor: changed } }), fails('invalid_arguments'))
      }
    } while (cursor)
    assert.deepEqual(ids, rows.map(r => r.threadId))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('private paths, relay URLs, credentials and CLI diagnostics never escape in reads or failures', async () => {
  const { f, show, page } = fixture()
  const privateText = 'Bearer dummy-value /Users/private/person https://fixture.t3coderelay.com/path?token=secret'
  f.body = privateText
  f.sources.get('one')![0]!.title = privateText
  f.links[0]!.label = privateText
  const result = await page()
  const read = await show(result.rows[0]!.ref)
  assert.doesNotMatch(JSON.stringify({ result, read }), /dummy-value|Users|private|t3coderelay|secret/u)
  const runCli = async () => { throw new Error(privateText) }
  await assert.rejects(callT3CodeMcpTool({ name: 't3_thread_show', args: { threadId: 'local' }, runCli }),
    fails('t3_thread_read_unavailable'))
})
