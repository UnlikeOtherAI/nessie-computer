import assert from 'node:assert/strict'
import { callT3CodeMcpTool, T3CodeMcpError } from '../src/t3-code-mcp.js'
import { type Reader, SourceError } from '../src/t3-read-client.js'
import { type Coverage, type Row } from '../src/t3-session-model.js'

export const time = (minute: number) => new Date(Date.UTC(2026, 11, 1, 12, minute)).toISOString()
export const item = (threadId: string, minute: number, title = threadId) => ({
  threadId, projectId: 'p', title, updatedAt: time(minute), status: 'running',
  ...threadId.startsWith('kid') ? { parentThreadId: 'parent', relationshipToParent: 'subagent' } : {},
})
export const link = (environmentId: string, status = 'reachable') => ({
  environmentId, label: environmentId.toUpperCase(), status, lastError: 'private diagnostic',
  expiresAt: '2099-01-01T00:00:00Z',
})
export type Page = {
  rows: Row[]; threads: Row[]; coverage: Coverage[]; complete: boolean; nextCursor: string | null; reason?: string
}
export type Args = Record<string, unknown>
export const fixture = () => {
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
export const fails = (code: string) => (e: unknown) => e instanceof T3CodeMcpError && e.code === code
  && !/private|secret|forbidden/u.test(e.message)
