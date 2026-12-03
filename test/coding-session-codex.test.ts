import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import type { AgentDriver, AgentDriverContext } from '../src/coding-session/agent-process.js'
import { codexPolicy, createCodexTurnState as createCodexAppTurnState } from '../src/coding-session/codex-adapter.js'
import { createCodexDriver } from '../src/coding-session/codex-driver.js'
import { createCodexExecTurnState as createCodexTurnState } from '../src/coding-session/codex-exec-events.js'
import { SessionRequestBook } from '../src/coding-session/session-request-book.js'
import { createPathRewriter } from '../src/coding-session/path-rewrite.js'
import { codingJobHelper, createCodingProcessControl } from '../src/coding-session/process-control.js'
import { createProjector } from '../src/coding-session/projection.js'
import { codingSessionPaths } from '../src/coding-session/session-files.js'
import { initialCodingSessionState, type CodingSessionState } from '../src/coding-session/types.js'
import { SCRIPTED_AGENT, waitUntil } from './coding-session-harness.js'

/**
 * Codex's `exec --json` protocol (DeepTest inference still reads it): the
 * failure transcript is the one codex-cli 0.155.1 printed on this machine
 * with its ChatGPT quota spent. Managed sessions speak `app-server`, whose
 * shapes below are those codex-cli 0.166.0 sent on this machine.
 */
const projector = createProjector(createPathRewriter([{ name: 'work', paths: ['/home/ondre/work'] }], 'linux'))
const line = (value: unknown): string => JSON.stringify(value)

test('the reviewed stance becomes the thread\'s sandbox and approval policy, and nothing else runs', () => {
  assert.deepEqual(codexPolicy([]), { sandbox: 'read-only', approvalPolicy: 'on-request' })
  assert.deepEqual(codexPolicy(['--sandbox', 'workspace-write', '--skip-git-repo-check']),
    { sandbox: 'workspace-write', approvalPolicy: 'on-request' })
  assert.deepEqual(codexPolicy(['-sworkspace-write']), { sandbox: 'workspace-write', approvalPolicy: 'on-request' })
  assert.deepEqual(codexPolicy(['--sandbox=danger-full-access']), { sandbox: 'danger-full-access', approvalPolicy: 'on-request' })
  assert.deepEqual(codexPolicy(['--full-auto']), { sandbox: 'workspace-write', approvalPolicy: 'on-request' })
  assert.deepEqual(codexPolicy(['--dangerously-bypass-approvals-and-sandbox']),
    { sandbox: 'danger-full-access', approvalPolicy: 'never' })
  assert.deepEqual(codexPolicy(['--approve-for-me']),
    { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' })
  // What a person reviewed must be what runs: an argument the app-server cannot carry refuses the start.
  assert.deepEqual(codexPolicy(['--oss']), { unsupported: '--oss' })
  assert.deepEqual(codexPolicy(['--sandbox', 'everything']), { unsupported: '--sandbox' })
})

test('app-server notifications become the same events, and a turn ends with its own status', () => {
  const turn = createCodexAppTurnState(projector)
  const notify = (method: string, params: Record<string, unknown>) => turn.accept({ method, params })
  assert.equal(notify('turn/started', { turn: { id: 't-1', status: 'inProgress' } }).turnId, 't-1')
  assert.deepEqual(notify('item/started', { item: { type: 'commandExecution', id: 'e1',
    command: 'pnpm test in /home/ondre/work', status: 'inProgress' } }).events,
  [{ kind: 'tool', name: 'shell', summary: 'pnpm test in <work>',
    transcript: [{ kind: 'tool_call', name: 'shell', text: 'pnpm test in /home/ondre/work' }] }])
  const done = notify('item/completed', { item: { type: 'commandExecution', id: 'e1', command: 'pnpm test',
    aggregatedOutput: '1 failed', exitCode: 1, status: 'failed' } })
  assert.deepEqual(done.events, [{ kind: 'tool_result', name: 'shell', summary: '1 failed', isError: true, exitCode: 1,
    transcript: [{ kind: 'tool_result', name: 'shell', text: '1 failed', isError: true }] }])
  assert.deepEqual(done.test, { command: 'pnpm test', exitCode: 1 })
  assert.deepEqual(notify('item/completed', { item: { type: 'commandExecution', id: 'e2', command: 'git push --force',
    status: 'declined' } }).events, [{ kind: 'system', subtype: 'permission_denied', tool: 'shell' }])
  assert.deepEqual(notify('item/completed', { item: { type: 'fileChange', id: 'f1', status: 'completed',
    changes: [{ path: '/home/ondre/work/a.ts', kind: { type: 'update' }, diff: '' }] } }).events,
  [{ kind: 'tool', name: 'edit', summary: 'update <work>/a.ts',
    transcript: [{ kind: 'file_change', name: '/home/ondre/work/a.ts', text: '' }] }])
  assert.deepEqual(notify('item/completed', { item: { type: 'agentMessage', id: 'm1', text: 'All done.' } }).events,
    [{ kind: 'assistant', text: 'All done.', transcript: [{ kind: 'message', role: 'assistant', text: 'All done.' }] }])
  assert.equal(notify('serverRequest/resolved', { requestId: 7 }).resolvedRequest, 7)
  const ended = notify('turn/completed', { turn: { id: 't-1', status: 'completed' } }).turnEnded
  assert.deepEqual([ended?.status, ended?.isError, ended?.subtype, ended?.text], ['completed', false, 'success', 'All done.'])
  assert.deepEqual(ended?.permissionDenials, [{ tool: 'shell', summary: 'git push --force' }])
  turn.begin()
  const failed = notify('turn/completed', { turn: { id: 't-2', status: 'failed', error: { message: 'usage limit' } } }).turnEnded
  assert.deepEqual([failed?.status, failed?.isError, failed?.subtype, failed?.text], ['failed', true, 'error', 'usage limit'])
  turn.begin()
  assert.equal(notify('turn/completed', { turn: { id: 't-3', status: 'interrupted' } }).turnEnded?.subtype, 'interrupted')
})

test('the captured usage-limit failure becomes an error result, not a silent success', () => {
  const turn = createCodexTurnState(projector)
  const message = 'You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits '
    + 'or try again at Sep 26th, 2026 4:33 PM.'
  assert.equal(turn.accept(line({ type: 'thread.started', thread_id: '01a0cb41-1d6e-7391-b2b6-d418d682d931' })).threadId,
    '01a0cb41-1d6e-7391-b2b6-d418d682d931')
  assert.deepEqual(turn.accept(line({ type: 'turn.started' })).events, [])
  assert.deepEqual(turn.accept(line({ type: 'error', message })).events, [{ kind: 'system', subtype: 'error', message }])
  assert.equal(turn.accept(line({ type: 'turn.failed', error: { message } })).turnEnded, true)
  const result = turn.finish({ code: 1, interrupted: false })
  assert.equal(result.isError, true)
  assert.equal(result.subtype, 'error')
  assert.equal(result.text, message)
})

test('items become tool, tool_result and assistant events; unknown events are kept by type only', () => {
  const turn = createCodexTurnState(projector)
  assert.deepEqual(turn.accept(line({
    type: 'item.started', item: { id: 'i0', type: 'command_execution', command: 'pnpm test in /home/ondre/work', status: 'in_progress' },
  })).events, [{ kind: 'tool', name: 'shell', summary: 'pnpm test in <work>' }])
  const done = turn.accept(line({
    type: 'item.completed',
    item: { id: 'i0', type: 'command_execution', command: 'pnpm test', aggregated_output: '1 failed', exit_code: 1, status: 'failed' },
  }))
  assert.deepEqual(done.events, [{ kind: 'tool_result', name: 'shell', summary: '1 failed', isError: true, exitCode: 1 }])
  assert.deepEqual(done.test, { command: 'pnpm test', exitCode: 1 })
  assert.deepEqual(turn.accept(line({
    type: 'item.completed', item: { id: 'i1', type: 'file_change', changes: [{ path: '/home/ondre/work/a.ts', kind: 'update' }] },
  })).events, [{ kind: 'tool', name: 'edit', summary: 'update <work>/a.ts' }])
  assert.deepEqual(turn.accept(line({ type: 'item.completed', item: { id: 'i2', type: 'reasoning', text: 'private' } })).events, [])
  assert.deepEqual(turn.accept(line({ type: 'item.completed', item: { id: 'i3', type: 'agent_message', text: 'All done.' } })).events, [
    { kind: 'assistant', text: 'All done.' },
  ])
  assert.deepEqual(turn.accept(line({ type: 'session.configured', model: 'x', cwd: '/home/ondre' })).events, [
    { kind: 'system', subtype: 'unrecognized', message: 'session.configured' },
  ])
  assert.equal(turn.accept(line({ type: 'turn.completed', usage: { input_tokens: 1 } })).turnEnded, true)
  const result = turn.finish({ code: 0, interrupted: false })
  assert.deepEqual([result.isError, result.subtype, result.text], [false, 'success', 'All done.'])
})

test('a command or an edit Codex declined is a permission denial on the result', () => {
  const turn = createCodexTurnState(projector)
  const declined = turn.accept(line({
    type: 'item.completed', item: { id: 'i0', type: 'command_execution', command: 'git push --force', status: 'declined' },
  }))
  assert.deepEqual(declined.events, [{ kind: 'system', subtype: 'permission_denied', tool: 'shell' }])
  turn.accept(line({
    type: 'item.completed', item: { id: 'i1', type: 'file_change', status: 'declined', changes: [{ path: '/etc/hosts', kind: 'update' }] },
  }))
  turn.accept(line({ type: 'turn.completed' }))
  assert.deepEqual(turn.finish({ code: 0, interrupted: false }).permissionDenials, [
    { tool: 'shell', summary: 'git push --force' }, { tool: 'edit', summary: 'update <host path>' },
  ])
})

test('a process that exits without ending its turn, or is killed, says which', () => {
  assert.equal(createCodexTurnState(projector).finish({ code: 1, interrupted: false }).subtype, 'agent_exited')
  assert.equal(createCodexTurnState(projector).finish({ code: null, interrupted: true }).subtype, 'interrupted')
})

const SESSION = '0f0e0d0c-0b0a-4908-8706-050403020100'

test('managed Codex queues turns, resumes after idle and waits for turn/started before interrupting', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nessie-codex-driver-'))
  try {
    const paths = codingSessionPaths(dir, SESSION)
    await mkdir(paths.dir, { recursive: true })
    const state: CodingSessionState = { ...initialCodingSessionState(new Date().toISOString()), status: 'starting' }
    let driver: AgentDriver | undefined
    let probed = false
    const observed: { running: boolean; busy: boolean }[] = []
    const context: AgentDriverContext = {
      agent: { command: [process.execPath, SCRIPTED_AGENT], args: ['--approve-for-me'], allowedTools: [], disallowedTools: [] },
      control: createCodingProcessControl(process.platform, {
        jobHelper: process.platform === 'win32' ? codingJobHelper() : undefined,
      }),
      env: { ...process.env, NESSIE_SCRIPTED_RECORD_DIR: dir, NESSIE_SCRIPTED_TURN_START_DELAY_MS: '150',
        NESSIE_SCRIPTED_RESOLVED_MODEL: 'gpt-6.2-sol' },
      folder: dir, roots: [dir], paths, projector,
      // Slow, so the gap between one turn's exit and the next turn's spawn is wide.
      stillOwner: () => new Promise((settle) => { setTimeout(() => settle(true), 300) }),
      emit: () => undefined,
      update: (patch) => {
        Object.assign(state, patch)
        // The turn's end clears the queue and starts the next turn in one go. Right after that,
        // in the very gap the race lived in, the driver must not look idle and a send must queue.
        if (patch.queued === 0 && patch.status === undefined && driver && !probed) {
          probed = true
          queueMicrotask(() => {
            observed.push({ running: driver!.running(), busy: driver!.busy() })
            void driver!.send('third', 'u-3')
          })
        }
      },
      state: () => state,
      log: () => undefined,
      requests: new SessionRequestBook(() => undefined),
    }
    context.control.stopTree = async () => { throw new Error('ordinary sessions cannot release protected custody') }
    driver = createCodexDriver(context)
    await driver.send('#sleep=800 first', 'u-1')
    await driver.send('second', 'u-2')
    await waitUntil(async () => (state.turn === 3 && state.status === 'waiting_for_input' ? true : undefined), 40_000, 'three turns')
    assert.deepEqual(observed, [{ running: true, busy: true }])
    assert.equal(state.lastResult?.providerModel, 'gpt-6.2-sol')
    const lines = (await readFile(join(dir, 'agents.jsonl'), 'utf8')).split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as { event: string; pid: number })
    assert.equal(lines.filter((entry) => entry.event === 'start').length, 1, 'one app-server serves every turn')
    assert.deepEqual(lines.filter((entry) => entry.event === 'message').map((entry) => (entry as { text?: string }).text),
      ['#sleep=800 first', 'second', 'third'])
    await driver.endIdle()
    assert.equal(driver.running(), false)
    await driver.send('after idle', 'u-4')
    await waitUntil(async () => state.turn === 4 && state.status === 'waiting_for_input' ? true : undefined,
      40_000, 'resumed turn')
    const threads = (await readFile(join(dir, 'agents.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line)).filter(entry => entry.event === 'thread')
    const policies = threads.map(entry => [entry.resume, entry.sandbox, entry.approvalPolicy, entry.approvalsReviewer])
    assert.deepEqual(policies, [
      [false, 'workspace-write', 'on-request', 'auto_review'], [true, 'workspace-write', 'on-request', 'auto_review'],
    ])
    await driver.send('#sleep=1000 interrupt this turn', 'u-5')
    await driver.interrupt('person')
    await waitUntil(async () => state.status === 'interrupted' ? true : undefined, 10_000, 'early interrupt')
    await driver.send('after interrupt', 'u-6')
    await waitUntil(async () => state.turn === 6 && state.status === 'waiting_for_input' ? true : undefined,
      10_000, 'recovery after interrupt')
    await driver.close('person')
    assert.equal(state.status, 'closed')
    assert.equal(state.agentIdentity, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

test('a managed Codex session starts its thread on the chosen model and asks every turn for its effort', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nessie-codex-choice-'))
  try {
    const paths = codingSessionPaths(dir, SESSION)
    await mkdir(paths.dir, { recursive: true })
    const state: CodingSessionState = { ...initialCodingSessionState(new Date().toISOString()), status: 'starting' }
    const context: AgentDriverContext = {
      agent: {
        command: [process.execPath, SCRIPTED_AGENT], args: [], allowedTools: [], disallowedTools: [],
        model: 'gpt-5.5', effort: 'xhigh',
      },
      control: createCodingProcessControl(process.platform, {
        jobHelper: process.platform === 'win32' ? codingJobHelper() : undefined,
      }),
      env: { ...process.env, NESSIE_SCRIPTED_RECORD_DIR: dir },
      folder: dir, roots: [dir], paths, projector,
      stillOwner: async () => true,
      emit: () => undefined,
      update: (patch) => { Object.assign(state, patch) },
      state: () => state,
      log: () => undefined,
      requests: new SessionRequestBook(() => undefined),
    }
    const driver = createCodexDriver(context)
    await driver.send('first', 'u-1')
    await waitUntil(async () => (state.turn === 1 && state.status === 'waiting_for_input' ? true : undefined), 20_000, 'turn')
    assert.equal(state.resolvedModel, 'gpt-5.5-resolved')
    assert.equal(state.lastResult?.resolvedModel, 'gpt-5.5-resolved')
    await driver.send('second #reroute', 'u-2')
    await waitUntil(async () => (state.turn === 2 && state.status === 'waiting_for_input' ? true : undefined), 20_000, 'turn')
    const lines = (await readFile(join(dir, 'agents.jsonl'), 'utf8')).split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as { event: string; model?: string; effort?: string })
    assert.deepEqual(lines.filter((entry) => entry.event === 'thread').map((entry) => entry.model), ['gpt-5.5'])
    assert.deepEqual(lines.filter((entry) => entry.event === 'message').map((entry) => entry.effort), ['xhigh', 'xhigh'])
    assert.equal(state.resolvedModel, 'gpt-5.5-rerouted')
    assert.equal(state.lastResult?.resolvedModel, 'gpt-5.5-rerouted')
    await driver.close('person')
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
