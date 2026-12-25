import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { nessieT3Title } from '@nessie/executor-protocol'
import { callT3CodeMcpTool, resolveDirectT3Executable, resolveDirectT3Launch, T3CodeMcpError } from '../src/t3-code-mcp.js'
import { locateT3Cli } from '../src/local-app-discovery.js'
import { resolveT3CliLaunch } from '../src/t3-code-cli.js'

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
    args: { project: 'proj-1', message: 'Fix tests', title: 'Test fix', provider: 'codex', branch: 'fix/tests' },
    cliPath: '/bin/t3',
    runCli,
  })
  await callT3CodeMcpTool({ name: 't3_thread_send', args: { threadId: 't-1', message: 'Continue' }, cliPath: '/bin/t3', runCli })

  assert.deepEqual(calls, [
    { cli: '/bin/t3', args: ['thread', 'show', '--json', '--messages', '10', '--', 't-1'] },
    { cli: '/bin/t3', args: ['thread', 'start', '--json', '--title', 'Nessie: Test fix', '--provider', 'codex',
      '--branch', 'fix/tests', '--', 'proj-1', 'Fix tests'] },
    { cli: '/bin/t3', args: ['thread', 'send', '--json', '--', 't-1', 'Continue'] },
  ])
})

test('a session Nessie starts is named after what it does, with one Nessie prefix', () => {
  assert.equal(nessieT3Title('Build the login page', 200), 'Nessie: Build the login page')
  assert.equal(nessieT3Title('nessie:  Přihlašovací stránka', 200), 'Nessie: Přihlašovací stránka')
  assert.equal(nessieT3Title('Nessie Computer update', 200), 'Nessie: Nessie Computer update')
  assert.equal(nessieT3Title(undefined, 200, '\nFix the tests\nThey fail on Linux.'), 'Nessie: Fix the tests')
  assert.equal(nessieT3Title(undefined, 200), 'Nessie: development')
  assert.equal(nessieT3Title('Nessie: ', 200), 'Nessie: development')
  assert.equal(nessieT3Title('x'.repeat(200), 118).length, 118)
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

test('Windows CLI discovery skips npm shell code and resolves the published desktop launcher',
  { skip: process.platform !== 'win32' }, async () => {
    const directory = mkdtempSync(join(tmpdir(), 't3-discovery-'))
    try {
      const npm = join(directory, 'npm')
      const desktop = join(directory, 'desktop')
      mkdirSync(npm)
      mkdirSync(desktop)
      const launcher = join(desktop, 't3.cmd')
      const executable = join(desktop, 'T3 Code.exe')
      const entry = join(desktop, 'resources', 'server.asar', 'apps', 'server', 'dist', 'bin.mjs')
      writeFileSync(join(npm, 't3.cmd'), '@ECHO off\r\nnode "%~dp0\\node_modules\\t3\\dist\\bin.mjs" %*\r\n')
      writeFileSync(executable, 'MZ')
      writeFileSync(launcher, [
        '@echo off', "rem Written by T3 Code: runs the desktop app's bundled t3 CLI.",
        'setlocal EnableExtensions DisableDelayedExpansion', 'set "T3CODE_CLI_PATH=' + launcher + '"',
        'if not defined T3CODE_HOME set "T3CODE_HOME=' + directory + '"', 'set "ELECTRON_RUN_AS_NODE=1"',
        'set "T3CODE_DESKTOP_CLI_LAUNCHER=1"', 'if exist "' + executable + '" goto run',
        'echo T3 Code has moved or been removed. Open the app once to update this command. 1>&2', 'exit /b 127',
        ':run', '"' + executable + '" "' + entry + '" %*', 'set "t3_exit=%ERRORLEVEL%"', 'exit /b %t3_exit%',
      ].join('\r\n'))
      assert.equal(await locateT3Cli({ env: { Path: npm + ';' + desktop }, home: directory }), launcher)
      const launch = resolveT3CliLaunch(launcher)
      assert.equal(launch.program, executable)
      assert.deepEqual(launch.prefix, [entry])
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

test('resolveDirectT3Launch supports official T3 Code desktop launcher shim, bare PATH lookup, and fails closed on unsafe shims', () => {
  const dir = mkdtempSync(join(tmpdir(), 't3-desktop-shim-test-'))
  try {
    const fakeExe = join(dir, 'T3 Code (Beta).exe')
    const fakeAsar = join(dir, 'server.asar')
    writeFileSync(fakeExe, 'MZ', 'utf8')
    writeFileSync(fakeAsar, 'ASAR', 'utf8')
    const asarScript = join(fakeAsar, 'apps', 'server', 'dist', 'bin.mjs')
    const desktopShim = join(dir, 't3.cmd')
    writeFileSync(desktopShim, [
      '@echo off',
      'rem Written by T3 Code: runs the desktop app\'s bundled t3 CLI.',
      'setlocal EnableExtensions DisableDelayedExpansion',
      `set "T3CODE_CLI_PATH=${desktopShim}"`,
      `if not defined T3CODE_HOME set "T3CODE_HOME=${dir}"`,
      'set "ELECTRON_RUN_AS_NODE=1"',
      'set "T3CODE_DESKTOP_CLI_LAUNCHER=1"',
      `if exist "${fakeExe}" goto run`,
      'echo T3 Code has moved or been removed. Open the app once to update this command. 1>&2',
      'exit /b 127',
      ':run',
      `"${fakeExe}" "${asarScript}" %*`,
      'set "t3_exit=%ERRORLEVEL%"',
      'exit /b %t3_exit%',
    ].join('\r\n'), 'utf8')

    const parsed = resolveDirectT3Launch(desktopShim, 'win32', {})
    assert.equal(parsed.program, fakeExe)
    assert.deepEqual(parsed.prefixArgs, [asarScript])
    assert.equal(parsed.env?.ELECTRON_RUN_AS_NODE, '1')
    assert.equal(parsed.env?.T3CODE_HOME, dir)
    assert.equal(resolveDirectT3Executable(desktopShim, 'win32'), fakeExe)

    // Existing T3CODE_HOME in env must not be overwritten by `if not defined`.
    const withHome = resolveDirectT3Launch(desktopShim, 'win32', { T3CODE_HOME: '/custom/home' })
    assert.equal(withHome.env?.T3CODE_HOME, undefined)

    // Bare `t3` resolves via PATH to the shim without shell invocation.
    const fromPath = resolveDirectT3Launch('t3', 'win32', { PATH: dir })
    assert.equal(fromPath.program, fakeExe)
    assert.deepEqual(fromPath.prefixArgs, [asarScript])

    // Rejects arbitrary multi-statement shims or missing ELECTRON_RUN_AS_NODE=1.
    const unsafeMulti = join(dir, 'unsafe.cmd')
    writeFileSync(unsafeMulti, `@echo off\r\ncalc.exe\r\n"${fakeExe}" "${asarScript}" %*\r\n`, 'utf8')
    assert.throws(
      () => resolveDirectT3Launch(unsafeMulti, 'win32', {}),
      (err: unknown) => err instanceof T3CodeMcpError && err.code === 't3_cli_unsupported_shim',
    )

    const noElectronNode = join(dir, 'no-node.cmd')
    writeFileSync(noElectronNode, `@echo off\r\n"${fakeExe}" "${asarScript}" %*\r\n`, 'utf8')
    assert.throws(
      () => resolveDirectT3Launch(noElectronNode, 'win32', {}),
      (err: unknown) => err instanceof T3CodeMcpError && err.code === 't3_cli_unsupported_shim',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const capabilityFixture = {
  providers: [{ providerInstanceId: 'codex-2', constraints: [], models: [{ id: 'fixture', options: [
    { id: 'reasoningEffort', values: ['high', 'medium'] }, { id: 'fastMode', values: [true, false] },
  ] }] }],
}
const explicit = { project: 'proj-1', message: 'Run the focused tests', provider: 'codex-2', model: 'fixture',
  effort: 'high', options: { fastMode: false }, worktree: 'origin/main', branch: 'fixture/launch' }

test('explicit options use the live catalogue and separate configured and observed facts', async () => {
  const calls: string[] = []
  const result = await callT3CodeMcpTool({
    name: 't3_thread_start', args: explicit,
    runCli: async (_, args) => {
      calls.push('launch')
      assert.deepEqual(args, ['thread', 'start', '--json', '--title', 'Nessie: Run the focused tests',
        '--provider', 'codex-2', '--model', 'fixture',
        '--worktree', 'origin/main', '--branch', 'fixture/launch', '--option', 'fastMode=false',
        '--option', 'reasoningEffort=high', '--', 'proj-1', explicit.message])
      return { threadId: 'thread-1', runId: 'run-1' }
    },
    withRead: (_, _run, read) => read(async name => {
      calls.push(name)
      return name === 'orchestrator_capabilities' ? capabilityFixture : {
        thread: { threadId: 'thread-1' }, recentRuns: [
          { runId: 'different-run', executedModel: 'other', executedEffort: 'low' },
          { runId: 'run-1', startedAt: '2026-12-16T10:00:00Z', model: 'fixture', executedModel: 'reported-model' },
        ],
      }
    }),
  })
  assert.deepEqual(calls, ['orchestrator_capabilities', 'launch', 't3_thread_read'])
  assert.deepEqual(result, { threadId: 'thread-1', runId: 'run-1',
    configured: { provider: 'codex-2', model: 'fixture', options: { fastMode: false, reasoningEffort: 'high' } },
    observed: { executedModel: 'reported-model', effort: 'unknown' } })
})

test('refuses stale, unlisted and conflicting choices before the CLI launch', async () => {
  for (const [args, catalogue] of [
    [{ ...explicit, effort: 'max' }, capabilityFixture],
    [{ ...explicit, options: { fastMode: 'false' } }, capabilityFixture],
    [{ ...explicit, options: { reasoningEffort: 'high' } }, capabilityFixture],
    [{ ...explicit, provider: 'another-account' }, capabilityFixture],
    [explicit, { providers: [] }],
    [explicit, { providers: [...capabilityFixture.providers, ...capabilityFixture.providers] }],
  ] as const) {
    let launched = false
    await assert.rejects(callT3CodeMcpTool({ name: 't3_thread_start', args,
      runCli: async () => { launched = true; return { threadId: 'bad' } },
      withRead: (_, _run, read) => read(async () => catalogue),
    }), { code: 'invalid_model_option' })
    assert.equal(launched, false)
  }
})
test('successful writes return bounded launch and delivery receipts, including unexpected CLI output', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const { createT3CodeMcp } = await import('../src/t3-code-mcp.js')
  const [left, right] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'writes', version: '1' })
  let output: unknown
  let calls = 0
  const server = createT3CodeMcp({ runCli: async () => { calls++; return output } })
  await Promise.all([server.connect(left), client.connect(right)])
  try {
    const oversized = 'private '.repeat(12000)
    const invoke = async (start: boolean, expected: Record<string, unknown>) => {
      const result = await client.callTool({ name: start ? 't3_thread_start' : 't3_thread_send',
        arguments: start ? { project: 'p', message: 'start' } : { threadId: 't', message: 'send' } })
      assert.ok(!result.isError)
      const text = (result.content as { text: string }[])[0]!.text
      assert.ok(Buffer.byteLength(text) <= 10_000 && Buffer.byteLength(JSON.stringify(result)) < 48 * 1024)
      assert.deepEqual(JSON.parse(text), { ok: true, ...expected })
    }
    const launch = { threadId: 't', projectId: 'p', runId: null }
    output = { ...launch, metadata: oversized }
    await invoke(true, launch)
    const sent = { threadId: 't', delivery: 'queued', messageId: 'm', runId: 'r' }
    output = { ...sent, debug: oversized }
    await invoke(false, sent)
    output = { threadId: 't', requestId: 'q', delivery: 'answered' }
    await invoke(false, { threadId: 't', requestId: 'q', delivery: 'answered' })
    output = { threadId: 'wrong', delivery: 'queued', runId: 'r', extra: oversized }
    await invoke(false, { receiptUnparsed: true })
    output = { text: oversized }
    await invoke(true, { receiptUnparsed: true })
    assert.equal(calls, 5)
  } finally { await client.close(); await server.close() }
})

test('local complete lists preserve total and the default can return more than twelve sessions', async () => {
  const rows = Array.from({ length: 17 }, (_, i) => ({
    id: 'i' + i, title: 'test', running: false, updatedAt: '2026-01-01T00:00:00Z',
  }))
  const readSessions = async () => ({ environmentId: 'mac', more: false, rows })
  const page = await callT3CodeMcpTool({ name: 't3_list_sessions', args: {}, readSessions }) as {
    total: number; rows: unknown[]; complete: boolean
  }
  assert.ok(page.complete)
  assert.equal(page.total, rows.length)
  assert.equal(page.rows.length, rows.length)
  const partial = await callT3CodeMcpTool({ name: 't3_list_sessions', args: { limit: 1 }, readSessions,
    cursorKey: async () => Buffer.alloc(32) })
  assert.equal((partial as { total: number }).total, rows.length)
})

test('plain local show preserves state and a safe error, redacting decoded secrets before serialization', async () => {
  const text = 'token=test-only-abcdefghijklmnop /home/alice/private https://mock:fixture-password@example.invalid'
  const thread = { threadId: 't', projectId: 'p', status: 'failed', title: text, activeRunId: null, latestRunId: 'run',
    archived: false, runCount: 2, pendingRequestCount: 1, branch: 'main', updatedAt: '2026-10-01T00:00:00Z' }
  const result = await callT3CodeMcpTool({ name: 't3_thread_show', args: { threadId: 't' },
    runCli: async () => ({ thread, messages: [{ role: 'user', text }], error: 'failed ' + text }),
  }) as { thread: typeof thread; error: string }
  assert.deepEqual(result.thread, { ...thread, title: '[redacted] [path] [redacted]' })
  assert.match(result.error, /^failed /u)
  assert.doesNotMatch(JSON.stringify(result), /test-only|fixture-password|example\.invalid|alice|private/u)
})

test('qualified reads preserve actionable local connection and budget errors', async () => {
  for (const code of ['t3_server_not_running', 't3_page_too_large']) {
    await assert.rejects(callT3CodeMcpTool({ name: 't3_thread_show', args: { threadId: 't3:mac:t' },
      openReader: async () => { throw new T3CodeMcpError(code) },
    }), (error: unknown) => error instanceof T3CodeMcpError && error.code === code)
  }
})

test('decoded authorization headers and userinfo without passwords are redacted', async () => {
  const text = 'Authorization: Bearer TEST_FIXTURE_HEADER https://TEST_FIXTURE_NAME@example.invalid '
    + 'AWS_SECRET_ACCESS_KEY=TEST_FIXTURE_SECRET https://name:TEST_FIXTURE?pass@example.invalid'
  const result = await callT3CodeMcpTool({ name: 't3_thread_show', args: { threadId: 't' }, runCli: async () => ({
    thread: { threadId: 't', projectId: 'p', title: text, status: 'idle', updatedAt: '2026-01-01T00:00:00Z' },
    messages: [{ role: 'user', text }], error: text,
  }) })
  assert.doesNotMatch(JSON.stringify(result), /TEST_FIXTURE|example\.invalid/u)
})

// ac9183117c returned {environmentId, total, rows} and passed through each
// CLI result. Compare its safe fields across the five local tools after
// serializing, ignoring additive page metadata and the thread-list wrapper.
test('local calls preserve the ac9183117c fields under the page budget', async () => {
  const row = (n: number) => ({ id: 'row' + n, title: 'Test ' + n, running: false,
    updatedAt: new Date(Date.UTC(2026, 11, 1, 0, 59 - n)).toISOString() })
  const base = { environmentId: 'mac', total: 50, rows: Array.from({ length: 50 }, (_, n) => row(n)) }
  const readSessions = async () => ({ environmentId: base.environmentId, more: false, rows: base.rows })
  const input = { name: 't3_list_sessions', readSessions, cursorKey: async () => Buffer.alloc(32) }
  const page = await callT3CodeMcpTool({ ...input, args: {} }) as typeof base & { nextCursor: string }
  assert.ok(page.nextCursor && page.rows.length > 0 && page.rows.length < 50)
  assert.equal(page.environmentId, base.environmentId)
  assert.equal(page.total, base.total)
  const last = await callT3CodeMcpTool({ ...input, args: { cursor: page.nextCursor } }) as typeof base
  assert.equal(last.total, base.total)
  const rows = [...page.rows, ...last.rows].map(({ id, title, updatedAt, running }) =>
    ({ id, title, updatedAt, running }))
  assert.deepEqual(rows, base.rows)
  const partial = await callT3CodeMcpTool({ ...input, args: {},
    readSessions: async () => ({ ...await readSessions(), more: true }) })
  assert.ok(!Object.hasOwn(partial as object, 'total'))
  const threadId = 'row0'
  const thread = { threadId, projectId: 'p', title: 'Test 0', updatedAt: row(0).updatedAt, status: 'idle' }
  const linkedPullRequest = { projectId: 'p', repository: 'org/repo', number: 12,
    url: 'https://example.invalid/org/repo/pull/12' }
  const cli = async (name: string, args: Record<string, unknown>, result: unknown) =>
    JSON.parse(JSON.stringify(await callT3CodeMcpTool({ name, args,
      localId: async () => 'mac', runCli: async () => result })))
  const list = await cli('t3_thread_list', {}, [thread])
  assert.partialDeepStrictEqual(list.threads, [thread])
  const show = { thread: { ...thread, linkedPullRequest }, messages: [{ role: 'user', text: 'hello' }], error: null }
  assert.partialDeepStrictEqual(await cli('t3_thread_show', { threadId }, show), show)
  const launch = { threadId, projectId: 'p', runId: 'r' }
  assert.deepEqual(await cli('t3_thread_start', { project: 'p', message: 'launch' }, launch), { ok: true, ...launch })
  for (const read of [true, false, undefined]) {
    const send = { threadId, messageId: 'm', delivery: 'queued', status: 'running', runId: 'r',
      link: '[Test](t3-thread://v2/mac/row0)', ...(read === undefined ? {} : { read }) }
    assert.deepEqual(await cli('t3_thread_send', { threadId, message: 'follow up' }, send), { ok: true, ...send })
  }
})

test('local linked pull request and send metadata stay bounded', async () => {
  const oversized = '😀'.repeat(30000)
  const threadId = 't'
  const linkedPullRequest = { projectId: 'p', repository: oversized, number: 1, url: oversized, body: oversized }
  const show = await callT3CodeMcpTool({ name: 't3_thread_show', args: { threadId },
    runCli: async () => ({ thread: { threadId, title: 'Test', projectId: 'p', updatedAt: '2026-01-01T00:00:00Z',
      status: 'idle', linkedPullRequest }, messages: [{ role: 'user', text: oversized }] }),
  }) as { thread: { linkedPullRequest: typeof linkedPullRequest } }
  assert.equal(show.thread.linkedPullRequest.number, 1)
  assert.ok(!Object.hasOwn(show.thread.linkedPullRequest, 'body'))
  assert.ok(Buffer.byteLength(JSON.stringify(show)) <= 10_000)
  const send = await callT3CodeMcpTool({ name: 't3_thread_send', args: { threadId, message: 'hi' },
    runCli: async () => ({ threadId, runId: 'r', delivery: 'started', link: oversized, read: true }),
  }) as { link: string; read: boolean }
  assert.ok(send.read && send.link && Buffer.byteLength(send.link) <= 1024)
})
