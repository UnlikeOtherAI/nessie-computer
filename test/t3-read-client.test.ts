import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { callT3CodeMcpTool, T3CodeMcpError } from '../src/t3-code-mcp.js'

test('verified loopback receives only a read-only local session and the CLI cleans up that session',
  { skip: process.platform === 'win32' ? 'Uses a POSIX executable fixture' : false }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 't3-transport-')))
    // Node 24's Linux test runner names its own process MainThread. Give
    // this isolated listener its ordinary node name for the runtime check.
    const title = process.title
    if (process.platform === 'linux') process.title = 'node'
    const previous = process.env.T3CODE_HOME
    t.after(async () => {
      if (process.platform === 'linux') process.title = title
      if (previous === undefined) delete process.env.T3CODE_HOME
      else process.env.T3CODE_HOME = previous
      await rm(root, { recursive: true, force: true })
    })
    process.env.T3CODE_HOME = root
    const directory = join(root, 'userdata')
    await mkdir(directory, { mode: 0o700 })
    const events: string[] = []
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405).end(); return }
      if (req.url !== '/mcp' || req.headers.authorization !== 'Bearer synthetic-fixture') {
        res.writeHead(401).end()
        return
      }
      let body = ''
      for await (const part of req) body += part
      const { id, method, params } = JSON.parse(body)
      const reply = (result: unknown) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
      }
      if (method === 'initialize') {
        reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: 'test', version: '1' } })
        return
      }
      if (method !== 'tools/call') { res.writeHead(202).end(); return }
      events.push(params.name)
      const local = { environmentId: 'mac', label: 'Fixture Mac' }
      if (params.name === 't3_environment_read') reply({ content: [], structuredContent: local })
      else if (params.name === 't3_environment_links') reply({ content: [], structuredContent: {
        environmentId: 'mac', links: [{ environmentId: 'peer', label: 'Fixture Peer', status: 'reachable' }],
      } })
      else if (params.arguments.environmentId === 'peer') {
        reply({ isError: true, content: [{ type: 'text', text: JSON.stringify({
          code: 'capability_denied', message: 'private diagnostic /Users/person',
        }) }] })
      } else res.writeHead(400).end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const { port } = address
    const runtime = join(directory, 'server-runtime.json')
    await writeFile(runtime, JSON.stringify({ version: 1, pid: process.pid, port, origin: `http://127.0.0.1:${port}` }),
      { mode: 0o600 })
    await writeFile(join(directory, 'environment-id'), 'mac', { mode: 0o600 })
    await writeFile(join(directory, 'statev2.sqlite'), '', { mode: 0o600 })
    const cliPath = join(root, 'test-t3')
    const sessionId = '04db219f-c2cf-4ef5-bbe2-e64c9ce94d8f'
    const fixture = async (scope: string) => writeFile(cliPath, `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.T3CODE_HOME + '/calls', JSON.stringify(args) + '\\n')
if (args[2] === 'issue') console.log(JSON.stringify({
  subject: 'mcp-client', method: 'bearer-access-token', sessionId: '${sessionId}',
  scopes: ['${scope}'], token: 'synthetic-fixture',
}))
`, { mode: 0o700 })
    const list = () => callT3CodeMcpTool({ cliPath, name: 't3_thread_list', args: { environmentId: 'peer' } })
    await fixture('orchestration:read')
    const page = await list()
    assert.deepEqual(page, { complete: false, nextCursor: null, environmentId: 'peer', threads: [],
      coverage: [{ environmentId: 'peer', label: 'Fixture Peer', state: 'restricted' }] })
    assert.deepEqual(events, ['t3_environment_read', 't3_environment_links', 't3_project_list'])
    const argv = (await readFile(join(root, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(argv, [
      ['auth', 'session', 'issue', '--subject', 'mcp-client', '--scope', 'orchestration:read',
        '--ttl', '1m', '--label', 'Nessie Computer reader', '--json'],
      ['auth', 'session', 'revoke', sessionId],
    ])
    await fixture('orchestration:operate')
    await assert.rejects(list(), (e: unknown) => e instanceof T3CodeMcpError && e.code === 't3_reader_unavailable')
    const calls = (await readFile(join(root, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(calls, [...argv, ...argv])
    await writeFile(runtime, JSON.stringify({ version: 1, pid: process.pid, port, origin: 'http://example.invalid' }))
    await assert.rejects(list(), (e: unknown) => e instanceof T3CodeMcpError && e.code === 't3_server_not_running')
    assert.equal(events.length, 3)
  })
