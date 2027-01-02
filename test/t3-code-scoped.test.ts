import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { WithT3Read } from '../src/t3-code-catalog.js'
import { callScopedT3Tool } from '../src/t3-code-mcp.js'
import { receiptHash } from '../src/t3-code-receipts.js'
import { toolOnPath } from '../src/dev-host-telemetry.js'

test('standalone T3 checks the approved repository, base and required executable before launch', async t => {
  const directory = await mkdtemp(join(tmpdir(), 't3-scoped-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, stdio: 'pipe' })
  const teamId = randomUUID(), projectId = randomUUID()
  const authority = { teamId, projectId, host: 'forge.example', repository: 'team/app', baseRef: 'origin/main' }
  const args = { projectId, project: 'local', t3ProjectId: 'local', message: 'Summarize the README',
    requestKey: randomUUID(), requires: ['dotnet'] }
  let evidence: 'exact' | 'stalled' | 'failed' | 'delayed' = 'exact', observationReads = 0
  let finishObservation!: () => void
  const read: WithT3Read = (_cli, _run, handle) => handle(async (name, input) => {
    const project = { id: 'local', workspaceRoot: directory }
    if (name === 't3_project_list') return { projects: [project], nextCursor: null }
    if (name === 'orchestrator_capabilities') return { providers: [{ providerInstanceId: 'codex', constraints: [],
      models: [{ id: 'demo', options: [{ id: 'effort', values: ['high'] }] }] }] }
    if (name === 't3_thread_read') {
      observationReads++
      if (evidence === 'stalled') return new Promise(() => {})
      if (evidence === 'failed') throw new Error('Observation disconnected')
      if (evidence === 'delayed') await new Promise<void>(resolve => { finishObservation = resolve })
      return { thread: { threadId: input.threadId }, recentRuns: [
        { runId: 'later', startedAt: new Date().toISOString(), executedModel: 'later-model', executedEffort: 'low' },
        { runId: 'started', startedAt: new Date().toISOString(), executedModel: 'executed', executedEffort: 'medium' },
      ] }
    }
    return project
  })
  let launches = 0
  const toolDirectory = join(directory, 'tools')
  await mkdir(toolDirectory)
  const toolAvailable = (name: string) => name === 'git' ? Promise.resolve('available' as const)
    : toolOnPath(name, toolDirectory)
  const deps = { read, toolAvailable, receiptDirectory: join(directory, 'receipts'), run: async () => {
    launches++
    return { threadId: 'local-thread', runId: null }
  } }
  await assert.rejects(callScopedT3Tool('t3_thread_start', args, undefined, deps), { code: 't3_project_access_required' })
  await assert.rejects(callScopedT3Tool('t3_thread_start', args, authority, { ...deps,
    toolAvailable: async () => 'missing' }), { code: 't3_missing_dependency', message: 'The Computer could not confirm Git.' })
  assert.equal((await callScopedT3Tool('t3_project_checkout', args, authority, deps) as {
    repositoryCheckout: string }).repositoryCheckout, 'checkout_required')
  git('init', '-b', 'main')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'Base')
  git('remote', 'add', 'origin', 'https://forge.example/elsewhere/app.git')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  await assert.rejects(callScopedT3Tool('t3_thread_start', args, authority, deps), { code: 't3_repository_mismatch' })
  git('remote', 'set-url', 'origin', 'git@forge.example:Team/App.git')
  git('update-ref', 'refs/remotes/origin/release+hotfix', 'HEAD')
  const alternate = { ...authority, baseRef: 'origin/release+hotfix' }
  assert.equal((await callScopedT3Tool('t3_project_checkout', args, alternate, deps) as {
    repositoryCheckout: string }).repositoryCheckout, 'base_resolves')
  for (const branch of ['-bad', 'a..b', 'a@{b', 'a\nb', 'a b', 'a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b',
    'a\\b', 'a//b', 'a/', '.a/b', 'a.lock/b', 'a.', 'HEAD']) {
    await assert.rejects(callScopedT3Tool('t3_project_checkout', args, { ...authority, baseRef: 'origin/' + branch }, deps),
      { code: 't3_project_access_required' }, branch)
  }
  const discovery = await callScopedT3Tool('t3_project_checkout', { projectId }, authority, deps)
  assert.deepEqual(discovery, { projects: [{ projectId: 'local', repositoryCheckout: 'base_resolves',
    baseRef: 'origin/main', baseCommit: git('rev-parse', 'HEAD').toString().trim() }],
  projectsTruncated: false, baseRef: 'origin/main' })
  await assert.rejects(callScopedT3Tool('t3_thread_start', args, { ...authority, baseRef: 'origin/missing' }, deps),
    { code: 't3_base_unavailable' })
  await assert.rejects(callScopedT3Tool('t3_thread_start', args, authority, deps), { code: 't3_missing_dependency' })
  assert.equal(launches, 0)
  await writeFile(join(toolDirectory, process.platform === 'win32' ? 'dotnet.exe' : 'dotnet'), '', { mode: 0o700 })
  const chosen = { ...args, provider: 'codex', model: 'demo' }
  await assert.rejects(callScopedT3Tool('t3_thread_start', { ...chosen, effort: 'unknown' }, authority, deps),
    { code: 'invalid_model_option' })
  assert.equal(launches, 0)
  assert.deepEqual(await callScopedT3Tool('t3_thread_start', { ...chosen, effort: 'high' }, authority, deps), {
    threadId: 'local-thread', runId: null, branch: 'nessie/' + receiptHash([teamId, args.requestKey]).slice(0, 32),
    baseRef: 'origin/main',
    configured: { provider: 'codex', model: 'demo', options: { effort: 'high' } },
    observed: { executedModel: 'unknown', effort: 'unknown' },
  })
  assert.equal(launches, 1)
  const observed = await callScopedT3Tool('t3_thread_start', { ...chosen, effort: 'high', requestKey: randomUUID() },
    authority, { ...deps, run: async () => ({ threadId: 'observed-thread', runId: 'observed-run',
      executedModel: 'provider-echoed-model', executedEffort: 'medium' }) })
  assert.deepEqual((observed as { observed: unknown }).observed, { executedModel: 'provider-echoed-model', effort: 'medium' })
  const next = { ...chosen, requestKey: randomUUID() }
  const withRun = { ...deps, run: async () => ({ threadId: 'active', runId: 'started' }) }
  const launch = async (request: typeof next) => (await callScopedT3Tool('t3_thread_start', request,
    authority, withRun) as { observed: unknown }).observed
  const unknown = { executedModel: 'unknown', effort: 'unknown' }
  evidence = 'delayed'
  assert.deepEqual(await launch(next), unknown)
  const saved = join(deps.receiptDirectory, receiptHash([teamId, next.requestKey]) + '.json')
  // A concurrent Windows reader can briefly prevent replacing the receipt.
  const rename = fs.rename
  let denied = false
  const spy = t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
    if (args[1] === saved && !denied) {
      denied = true
      throw Object.assign(new Error('Reader still open'), { code: 'EPERM' })
    }
    return rename(...args)
  })
  syncBuiltinESMExports()
  try {
    finishObservation()
    const deadline = Date.now() + 5_000
    while (JSON.parse(await readFile(saved, 'utf8')).receipt.executedModel !== 'executed') {
      assert.ok(Date.now() < deadline, 'the late observation must reach the original receipt')
      await delay(25)
    }
    assert.equal(denied, true)
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
  }
  const reads = observationReads
  assert.deepEqual(await launch(next), { executedModel: 'executed', effort: 'medium' })
  assert.equal(observationReads, reads)
  evidence = 'failed'
  assert.deepEqual(await launch({ ...next, requestKey: randomUUID() }), unknown)
  evidence = 'stalled'
  assert.deepEqual(await launch({ ...next, requestKey: randomUUID() }), unknown)
})

test('a lost T3 response reconciles the stored launch key with its original thread', async t => {
  const directory = await mkdtemp(join(tmpdir(), 't3-receipt-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, stdio: 'pipe' })
  git('init', '-b', 'main')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'Base')
  git('remote', 'add', 'origin', 'https://forge.example/team/app.git')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  const authority = { teamId: randomUUID(), projectId: randomUUID(), host: 'forge.example', repository: 'team/app',
    baseRef: 'origin/main' }
  const project = 'local'
  const args = { projectId: authority.projectId, project, requestKey: randomUUID(), message: 'Summarize the README',
    title: 'Summarize the README' }
  let launches = 0, title = '', branch = '', visible = false
  const read: WithT3Read = (_cli, _run, handle) => handle(async (name, input) => {
    if (name === 't3_project_read') return { id: project, workspaceRoot: directory }
    // Another session of the project may have the same title.
    if (name === 't3_thread_list') return { threads: [{ threadId: 'other-thread', title },
      ...visible ? [{ threadId: 'first-thread', title }] : []] }
    if (input.threadId === 'other-thread') return { thread: { threadId: 'other-thread', projectId: project,
      branch: 'nessie/other', worktreePath: join(directory, 'other'), latestRunId: 'other-run' } }
    return { thread: { threadId: 'first-thread', projectId: project, branch,
      worktreePath: join(directory, 'worktree'), latestRunId: 'first-run' } }
  })
  const deps = { read, receiptDirectory: join(directory, 'receipts'), run: async (_cli: string, argv: string[]) => {
    launches++
    title = argv[argv.indexOf('--title') + 1]!
    branch = argv[argv.indexOf('--branch') + 1]!
    throw new Error('lost connection after the launch')
  } }
  const start = () => callScopedT3Tool('t3_thread_start', args, authority, deps)
  await assert.rejects(start(), { code: 't3_launch_unconfirmed' })
  assert.equal(title, 'Summarize the README')
  await assert.rejects(start(), { code: 't3_launch_unconfirmed' })
  visible = true
  assert.equal((await start() as { threadId: string }).threadId, 'first-thread')
  visible = false
  assert.equal((await start() as { runId: string | null }).runId, null)
  await assert.rejects(callScopedT3Tool('t3_thread_start', { ...args, message: 'Other' }, authority, deps),
    { code: 't3_launch_key_conflict' })
  assert.equal(launches, 1)
})
