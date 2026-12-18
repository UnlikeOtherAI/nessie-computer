import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { callT3CodeMcpTool, resolveDirectT3Executable, T3CodeMcpError } from '../src/t3-code-mcp.js'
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
  }) as { total: number; rows: Array<{ id: string }> }
  assert.equal(result.total, 1)
  assert.deepEqual(result.rows.map(r => r.id), ['w'])
})

test('t3_thread_show, t3_thread_start and t3_thread_send invoke t3 CLI with safe argv', async () => {
  const calls: Array<{ cli: string; args: string[] }> = []
  const runCli = async (cli: string, args: string[]) => {
    calls.push({ cli, args })
    return { ok: true }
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
    { cli: '/bin/t3', args: ['thread', 'start', '--json', '--title', 'Test fix', '--provider', 'codex',
      '--branch', 'fix/tests', '--', 'proj-1', 'Fix tests'] },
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
      assert.deepEqual(args, ['thread', 'start', '--json', '--provider', 'codex-2', '--model', 'fixture',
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
