import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { WithT3Read } from '../src/t3-code-catalog.js'
import { callScopedT3Tool } from '../src/t3-code-mcp.js'
import { toolOnPath } from '../src/dev-host-telemetry.js'

test('standalone T3 checks the approved repository, base and required executable before launch', async t => {
  const directory = await mkdtemp(join(tmpdir(), 't3-scoped-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, stdio: 'pipe' })
  const teamId = randomUUID(), projectId = randomUUID()
  const authority = { teamId, projectId, host: 'forge.example', repository: 'team/app', baseRef: 'origin/main' }
  const args = { projectId, project: 'local', t3ProjectId: 'local', message: 'Summarize the README',
    requestKey: randomUUID(), requires: ['dotnet'] }
  const read: WithT3Read = (_cli, _run, handle) => handle(async () => ({ id: 'local', workspaceRoot: directory }))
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
  assert.equal((await callScopedT3Tool('t3_project_checkout', args, authority, deps) as {
    repositoryCheckout: string }).repositoryCheckout, 'checkout_required')
  git('init', '-b', 'main')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'Base')
  git('remote', 'add', 'origin', 'https://forge.example/elsewhere/app.git')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  await assert.rejects(callScopedT3Tool('t3_thread_start', args, authority, deps), { code: 't3_repository_mismatch' })
  git('remote', 'set-url', 'origin', 'git@forge.example:team/app.git')
  await assert.rejects(callScopedT3Tool('t3_thread_start', args, { ...authority, baseRef: 'origin/missing' }, deps),
    { code: 't3_base_unavailable' })
  await assert.rejects(callScopedT3Tool('t3_thread_start', args, authority, deps), { code: 't3_missing_dependency' })
  assert.equal(launches, 0)
  await writeFile(join(toolDirectory, process.platform === 'win32' ? 'dotnet.exe' : 'dotnet'), '', { mode: 0o700 })
  assert.equal((await callScopedT3Tool('t3_thread_start', args, authority, deps) as { threadId: string }).threadId, 'local-thread')
  assert.equal(launches, 1)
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
  const args = { projectId: authority.projectId, project, requestKey: randomUUID(), message: 'Summarize the README' }
  let launches = 0, title = '', branch = '', visible = false
  const read: WithT3Read = (_cli, _run, handle) => handle(async name => {
    if (name === 't3_project_read') return { id: project, workspaceRoot: directory }
    if (name === 't3_thread_list') return { threads: visible ? [{ threadId: 'first-thread', title }] : [] }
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
  await assert.rejects(start(), { code: 't3_launch_unconfirmed' })
  visible = true
  assert.equal((await start() as { threadId: string }).threadId, 'first-thread')
  visible = false
  assert.equal((await start() as { runId: string }).runId, 'first-run')
  await assert.rejects(callScopedT3Tool('t3_thread_start', { ...args, message: 'Other' }, authority, deps),
    { code: 't3_launch_key_conflict' })
  assert.equal(launches, 1)
})
