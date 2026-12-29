import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import test from 'node:test'
import { T3ThreadUsageReportSchema, type T3RunUsage } from '@nessie/executor-protocol'
import { ExecutorApiError } from '../src/api-client.js'
import { heartbeatExecutor } from '../src/daemon-connection.js'
import type { ExecutorLocalState } from '../src/state-store.js'
import { projectThreadUsageDetail } from '../src/t3-thread-usage.js'
import { createT3ThreadUsageHeartbeat } from '../src/t3-thread-usage-heartbeat.js'

const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const environmentId = '84c37ca7-90fe-4d15-b59c-32f9bad72e88'
const apps = { mode: 'installed' as const, disabled: [] }
const rules = { mode: 'all' as const, allowlist: [], denylist: [] }

type Usage = Record<string, unknown>
const claude = (inputTokens: number, cachedInputTokens: number, cacheCreationTokens: number, outputTokens: number,
  more: Usage = {}): Usage => ({
  usageScope: 'main_agent', usageStatus: 'complete', hasSubagents: false, models: ['claude-opus-5-6'],
  inputTokens, cachedInputTokens, cacheCreationTokens, outputTokens,
  otherUsage: { inputTokens: 0, outputTokens: 0 }, ...more,
})
/** One run with one list of turns per attempt. An undefined usage is a turn T3 stored none for. */
const run = (ordinal: number, status: string, attempts: (Usage | undefined)[][], options: unknown = []) => ({
  run: { id: 'run:' + ordinal, ordinal, status, startedAt: attempts.length ? '2026-12-25T01:41:58.263Z' : null,
    completedAt: status === 'running' ? null : '2026-12-25T01:43:05.163Z', modelSelection: { model: 'set', options } },
  attempts: attempts.map((_, i) => ({ id: `${ordinal}/${i + 1}`, runId: 'run:' + ordinal, attemptOrdinal: i + 1 })),
  turns: attempts.flatMap((turns, i) => turns.map((turnTokenUsage, n) => ({
    id: `${ordinal}/${i + 1}/${n}`, runAttemptId: `${ordinal}/${i + 1}`, turnTokenUsage }))),
})
const snapshot = (...rows: ReturnType<typeof run>[]) => ({ projection: {
  thread: { id: 't' }, runs: rows.map(row => row.run), attempts: rows.flatMap(row => row.attempts),
  providerTurns: rows.flatMap(row => row.turns),
} })
const counts = (row: T3RunUsage | undefined) => row && [row.coverage, row.inputTokens, row.cacheReadTokens,
  row.cacheWriteTokens, row.outputTokens, row.otherInputTokens]

// Counters recorded from T3 Code 0.1.16 on 25 December 2026; identifiers are replaced.
test('finished runs keep the counters T3 recorded, and a running one waits', () => {
  const high = [{ id: 'effort', value: 'high' }]
  const runs = projectThreadUsageDetail(snapshot(
    run(1, 'completed', [[claude(723_942, 603_493, 120_435, 3_744)]], [{ id: 'effort', value: 'xhigh' }]),
    run(3, 'completed', [[claude(792_686, 757_377, 35_301, 3_775,
      { otherUsage: { inputTokens: 174_945, outputTokens: 20 } })]], high),
    run(4, 'failed', [[claude(0, 0, 0, 0, { usageStatus: 'partial', models: undefined,
      otherUsage: { inputTokens: 211_707, outputTokens: 19 } })]], high),
    run(6, 'running', [[undefined]], high),
  ), 't').runs
  assert.deepEqual(runs.map(row => [row.ordinal, row.status, row.effort, row.models]), [
    [1, 'completed', 'xhigh', ['claude-opus-5-6']], [3, 'completed', 'high', ['claude-opus-5-6']],
    [4, 'failed', 'high', []],
  ])
  assert.deepEqual(runs.map(counts), [
    ['complete', 723_942, 603_493, 120_435, 3_744, 0], ['complete', 792_686, 757_377, 35_301, 3_775, 174_945],
    ['partial', 0, 0, 0, 0, 211_707],
  ])
  assert.throws(() => projectThreadUsageDetail(snapshot(), 'other'), /different session/u)
})

test('usage T3 did not report stays unknown and is never zero', () => {
  const codex = { ...claude(100, 80, 0, 5), otherUsage: undefined }
  const [silent, noTurn, noCacheWrite, subagents, unfamiliar, command, queued] = projectThreadUsageDetail(snapshot(
    run(1, 'completed', [[{ usageScope: 'main_agent', usageStatus: 'unavailable', hasSubagents: false }]]),
    run(2, 'failed', [[]]),
    run(3, 'completed', [[{ ...codex, cacheCreationTokens: undefined }]]),
    run(4, 'completed', [[{ ...codex, hasSubagents: true }]]),
    run(5, 'completed', [[{ usageStatus: 'complete', inputTokens: -1 }]]),
    run(6, 'completed', [[{ ...claude(0, 0, 0, 0), localCommand: true }]]),
    run(7, 'cancelled', []),
  ), 't').runs
  for (const row of [silent, noTurn, unfamiliar, command]) {
    assert.deepEqual(counts(row), ['unavailable', null, null, null, null, null])
  }
  assert.deepEqual(counts(noCacheWrite), ['complete', 100, 80, null, 5, null])
  // T3 says subagents ran but not what they used.
  assert.deepEqual(counts(subagents), ['partial', 100, 80, 0, 5, null])
  assert.equal(queued?.coverage, 'not_started')
})

test('a run adds up every turn of every attempt once', () => {
  const steered = run(1, 'completed', [[claude(100, 60, 30, 5), claude(200, 150, 10, 7)], [claude(50, 40, 0, 3)]],
    { reasoningEffort: 'xhigh' })
  const raw = snapshot(steered)
  raw.projection.providerTurns.push(...steered.turns)
  const [whole] = projectThreadUsageDetail(raw, 't').runs
  assert.deepEqual(counts(whole), ['complete', 350, 250, 40, 15, 0])
  assert.deepEqual([whole?.attempts, whole?.effort], [2, 'xhigh'])
  // The first attempt fell outside the snapshot, so the rest is only a lower bound.
  raw.projection.attempts.shift()
  assert.deepEqual(counts(projectThreadUsageDetail(raw, 't').runs[0]), ['partial', 50, 40, 0, 3, 0])
})

test('the computer answers only what Nessie asks, once, and forgets it on a pause', async () => {
  let wakes = 0
  let disposed = 0
  const asked: string[] = []
  const finished = projectThreadUsageDetail(snapshot(run(1, 'completed', [[claude(10, 5, 1, 2)]])), 't').runs
  const usage = createT3ThreadUsageHeartbeat(() => { wakes++ }, {
    usage: async (_environment, threadId) => {
      asked.push(threadId)
      if (threadId === 'unreadable') throw new Error('T3 Code is unavailable.')
      return { runs: finished, childThreads: [{ threadId: 'child-1' }] }
    },
    dispose: async () => { disposed++ },
  })
  const quiet = usage('1', false, apps, rules)
  assert.equal(quiet?.report, undefined)
  quiet?.accepted(undefined)
  await tick()
  assert.deepEqual([asked, wakes], [[], 0])

  quiet?.accepted({ environmentId, threadIds: ['a', 'unreadable', 'a'] })
  // A second heartbeat before the read ends starts no second read.
  usage('1', false, apps, rules)?.accepted({ environmentId, threadIds: ['b'] })
  await tick()
  assert.deepEqual([asked, wakes, disposed], [['a', 'unreadable'], 1, 1])
  const answer = usage('1', false, apps, rules)
  assert.deepEqual(T3ThreadUsageReportSchema.parse(answer?.report),
    { environmentId, threads: [{ threadId: 'a', runs: finished, childThreads: [{ threadId: 'child-1' }] }] })
  // Undelivered, it is sent again; delivered, it is gone.
  assert.ok(usage('1', false, apps, rules)?.report)
  answer?.accepted(undefined)
  assert.equal(usage('1', false, apps, rules)?.report, undefined)

  usage('1', false, apps, rules)?.accepted({ environmentId, threadIds: ['a'] })
  assert.equal(usage('1', true, apps, rules), undefined)
  await tick()
  assert.equal(usage('1', false, apps, rules)?.report, undefined)
  assert.equal(usage('1', false, { mode: 'installed', disabled: ['t3-code'] }, rules), undefined)
})

test('captures canonical provider driver only, ignores malformed rows, and keeps newest app-owned children', () => {
  const remoteEnv = '11111111-1111-4111-8111-111111111111'
  const manyChildren = Array.from({ length: 55 }, (_, i) => ({
    origin: 'app_owned', childThreadId: `child-${String(i + 1).padStart(2, '0')}`,
  }))
  const raw = {
    projection: {
      thread: { id: 'root' },
      providerThreads: [
        { id: 'pt-codex', driver: 'codex' },
        { id: 'pt-claude', driver: 'claudeAgent' },
        { id: 'pt-bad', driver: 'not a valid slug!' },
        'malformed-provider-thread',
      ],
      runs: [
        {
          id: 'r1', ordinal: 1, status: 'completed', startedAt: '2026-12-25T01:00:00.000Z',
          completedAt: '2026-12-25T01:02:00.000Z', providerThreadId: 'pt-codex',
          modelSelection: { provider: 'claude_personal_slug', options: [{ id: 'effort', value: 'high' }] },
        },
        {
          id: 'r2', ordinal: 2, status: 'completed', startedAt: '2026-12-25T01:03:00.000Z',
          completedAt: '2026-12-25T01:05:00.000Z', providerThreadId: 'pt-bad',
          modelSelection: { provider: 'private_user_instance', options: [] },
        },
      ],
      attempts: [
        { id: 'a1', runId: 'r1', attemptOrdinal: 1 },
        { id: 'a2', runId: 'r2', attemptOrdinal: 1 },
      ],
      providerTurns: [
        { id: 't1', runAttemptId: 'a1', providerThreadId: 'pt-claude', turnTokenUsage: claude(100, 50, 0, 10) },
        {
          id: 't2', runAttemptId: 'a2', providerThreadId: null,
          turnTokenUsage: claude(200, 80, 0, 20, { models: ['gemini-neon'] }),
        },
      ],
      subagents: [
        'malformed-subagent',
        { origin: 'provider_native', childThreadId: 'native-child-ignored' },
        ...manyChildren,
        { origin: 'app_owned', childThreadId: 'root' },
        { origin: 'app_owned', remoteChild: { environmentId: remoteEnv, threadId: 'child-remote' } },
        { origin: 'app_owned', workflow: { agents: [{ childThreadId: 'child-wf' }, 'bad-agent'] } },
      ],
    },
  }
  const detail = projectThreadUsageDetail(raw, 'root')
  assert.deepEqual(detail.runs.map(r => [r.runId, r.provider, r.models]), [
    ['r1', 'claudeAgent', ['claude-opus-5-6']],
    ['r2', null, ['gemini-neon']],
  ])
  assert.equal(detail.childThreads.length, 50)
  assert.equal(detail.childThreads.some(c => c.threadId === 'native-child-ignored'), false)
  assert.equal(detail.childThreads.some(c => c.threadId === 'child-01'), false)
  assert.deepEqual(detail.childThreads.slice(-3), [
    { threadId: 'child-55' },
    { environmentId: remoteEnv, threadId: 'child-remote' },
    { threadId: 'child-wf' },
  ])
})

test('a heartbeat strips provider and childThreads then drops t3ThreadUsage on older Nessie errors', async () => {
  const keys = generateKeyPairSync('ed25519')
  const state = {
    executorId: randomUUID(), apiBaseUrl: 'http://fixture.test', connectionEpoch: '1',
    machinePrivateKey: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  } as ExecutorLocalState
  const payloads: unknown[] = []
  const finished = projectThreadUsageDetail(snapshot(run(1, 'completed', [[claude(10, 5, 1, 2)]])), 't').runs
  const report = { environmentId, threads: [{ threadId: 't', runs: finished, childThreads: [{ threadId: 'c1' }] }] }
  await heartbeatExecutor(state, undefined, undefined, undefined, {
    heartbeat: async (_url, input) => {
      payloads.push(input.t3ThreadUsage)
      if (payloads.length === 1) {
        throw new ExecutorApiError('Unrecognized key in heartbeat.', { status: 400, code: 'VALIDATION_ERROR',
          details: { fieldErrors: { t3ThreadUsage: ["Unrecognized key(s) in object: 'provider', 'childThreads'"] } } })
      }
      if (payloads.length === 2) {
        throw new ExecutorApiError('Unrecognized key in heartbeat.', { status: 400, code: 'VALIDATION_ERROR',
          details: { formErrors: ["Unrecognized key(s) in object: 't3ThreadUsage'"] } })
      }
      return { connectionEpoch: '1', status: 'online' }
    },
  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
  { report, accepted: () => {} })
  assert.equal(payloads.length, 3)
  const stripped = payloads[1] as { threads: Array<{ runs: Array<Record<string, unknown>> } & Record<string, unknown>> }
  assert.equal('childThreads' in stripped.threads[0]!, false)
  assert.equal('provider' in stripped.threads[0]!.runs[0]!, false)
  assert.equal(payloads[2], undefined)
})

test('a heartbeat drops the usage report when an older Nessie refuses the field', async () => {
  const keys = generateKeyPairSync('ed25519')
  const state = {
    executorId: randomUUID(), apiBaseUrl: 'http://fixture.test', connectionEpoch: '1',
    machinePrivateKey: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  } as ExecutorLocalState
  const sent: boolean[] = []
  const requests: unknown[] = []
  const report = { environmentId, threads: [{ threadId: 't', runs: [] }] }
  await heartbeatExecutor(state, undefined, undefined, undefined, {
    heartbeat: async (_url, input) => {
      sent.push('t3ThreadUsage' in input)
      if (sent.length === 1) {
        throw new ExecutorApiError('Unrecognized key in heartbeat.', { status: 400, code: 'VALIDATION_ERROR',
          details: { formErrors: ["Unrecognized key(s) in object: 't3ThreadUsage'"] } })
      }
      return { connectionEpoch: '1', status: 'online', t3ThreadUsageRequest: { environmentId, threadIds: ['next'] } }
    },
  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
  { report, accepted: request => { requests.push(request) } })
  assert.deepEqual(sent, [true, false])
  assert.deepEqual(requests, [])
})

test('a heartbeat retries a refused ticket field even if the watch expires while awaiting the reply', async () => {
  const keys = generateKeyPairSync('ed25519')
  const state = {
    executorId: randomUUID(), apiBaseUrl: 'http://fixture.test', connectionEpoch: '1',
    machinePrivateKey: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  } as ExecutorLocalState
  const sent: boolean[] = []
  const requests: unknown[] = []
  const report = { environmentId, threadIds: ['t'] }
  await heartbeatExecutor(state, undefined, undefined, undefined, {
    heartbeat: async (_url, input) => {
      sent.push('t3TicketAttention' in input)
      if (sent.length === 1) {
        throw new ExecutorApiError('Unrecognized key in heartbeat.', { status: 400, code: 'VALIDATION_ERROR',
          details: { formErrors: ["Unrecognized key(s) in object: 't3TicketAttention'"] } })
      }
      return { connectionEpoch: '1', status: 'online', t3TicketWatch: { environmentId, threadIds: ['next'] } }
    },
  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
  undefined, {
    get report() { return sent.length === 0 ? report : undefined },
    accepted: request => { requests.push(request) },
  })
  assert.deepEqual(sent, [true, false])
  assert.deepEqual(requests, [undefined])
})

test('a compatibility retry rechecks the watch after the server rejects an unrelated field', async () => {
  const keys = generateKeyPairSync('ed25519')
  const state = {
    executorId: randomUUID(), apiBaseUrl: 'http://fixture.test', connectionEpoch: '1',
    machinePrivateKey: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  } as ExecutorLocalState
  const sent: boolean[] = []
  await heartbeatExecutor(state, undefined, undefined, undefined, {
    heartbeat: async (_url, input) => {
      sent.push('t3TicketAttention' in input)
      if (sent.length === 1) {
        throw new ExecutorApiError('Unrecognized key in heartbeat.', { status: 400, code: 'VALIDATION_ERROR',
          details: { formErrors: ["Unrecognized key(s) in object: 't3ThreadUsage'"] } })
      }
      return { connectionEpoch: '1', status: 'online' }
    },
  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
  { report: { environmentId, threads: [{ threadId: 't', runs: [] }] }, accepted: () => {} },
  { get report() { return sent.length === 0 ? { environmentId, threadIds: ['t'] } : undefined }, accepted: () => {} })
  assert.deepEqual(sent, [true, false])
})
