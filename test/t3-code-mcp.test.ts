import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { callT3CodeMcpTool, resolveDirectT3Executable, T3CodeMcpError } from '../src/t3-code-mcp.js'

test('t3_list_sessions filters by section and caps limit', async () => {
  const result = await callT3CodeMcpTool({
    name: 't3_list_sessions',
    args: { section: 'working', limit: 5 },
    readSessions: async () => ({
      environmentId: '40000000-0000-4000-8000-000000000002',
      more: false,
      rows: [
        { id: 'a', title: 'Active task', updatedAt: '2026-12-15T00:00:00.000Z', running: false, section: 'active', status: 'ready' },
        { id: 'w', title: 'Working task', updatedAt: '2026-12-15T00:01:00.000Z', running: true, section: 'working', status: 'working' },
      ],
    }),
  }) as { complete: boolean; rows: Array<{ id: string }> }
  assert.equal(result.complete, true)
  assert.deepEqual(result.rows.map(r => r.id), ['w'])
})

test('t3_thread_show, t3_thread_start and t3_thread_send invoke t3 CLI with safe argv', async () => {
  const calls: Array<{ cli: string; args: string[] }> = []
  const runCli = async (cli: string, args: string[]) => {
    calls.push({ cli, args })
    return args[1] === 'show' ? {
      thread: { threadId: 't-1', projectId: 'p', title: 'Test', status: 'idle', updatedAt: '2026-01-01T00:00:00Z' },
      messages: [{ role: 'user', text: 'hello' }],
    } : { ok: true }
  }
  await callT3CodeMcpTool({ name: 't3_thread_show', args: { threadId: 't-1', messages: 10 }, cliPath: '/bin/t3', runCli })
  await callT3CodeMcpTool({
    name: 't3_thread_start',
    args: { project: 'proj-1', message: 'Fix tests', title: 'Test fix', branch: 'fix/tests' },
    cliPath: '/bin/t3',
    runCli,
  })
  await callT3CodeMcpTool({ name: 't3_thread_send', args: { threadId: 't-1', message: 'Continue' }, cliPath: '/bin/t3', runCli })

  assert.deepEqual(calls, [
    { cli: '/bin/t3', args: ['thread', 'show', '--json', '--messages', '10', '--', 't-1'] },
    { cli: '/bin/t3', args: ['thread', 'start', '--json', '--title', 'Test fix', '--branch', 'fix/tests', '--', 'proj-1', 'Fix tests'] },
    { cli: '/bin/t3', args: ['thread', 'send', '--json', '--', 't-1', 'Continue'] },
  ])
})

test('rejects invalid arguments and unknown tools cleanly', async () => {
  await assert.rejects(
    callT3CodeMcpTool({ name: 't3_thread_show', args: { threadId: '' } }),
    (err: unknown) => err instanceof T3CodeMcpError && err.code === 'invalid_arguments',
  )
  await assert.rejects(
    callT3CodeMcpTool({ name: 't3_nope', args: {} }),
    (err: unknown) => err instanceof T3CodeMcpError && err.code === 'unsupported_tool',
  )
})

test('resolveDirectT3Executable extracts native .exe from Windows .cmd shim and fails closed on unsafe shims', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3-shim-test-'))
  try {
    const fakeExe = join(dir, 't3.exe')
    writeFileSync(fakeExe, 'MZ', 'utf8')
    const validShim = join(dir, 't3.cmd')
    writeFileSync(validShim, `@echo off\r\n"${fakeExe}" %*\r\n`, 'utf8')
    assert.equal(resolveDirectT3Executable(validShim, 'win32'), fakeExe)

    const badShim = join(dir, 'bad.cmd')
    writeFileSync(badShim, '@echo off\r\nnode "%~dp0\\cli.js" %*\r\n', 'utf8')
    assert.throws(
      () => resolveDirectT3Executable(badShim, 'win32'),
      (err: unknown) => err instanceof T3CodeMcpError && err.code === 't3_cli_unsupported_shim',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
