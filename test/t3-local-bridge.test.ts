import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { T3LocalBridgeOperationSchema, T3LocalBridgeReportSchema } from '@nessie/executor-protocol'
import { ExecutorApiError } from '../src/api-client.js'
import { heartbeatExecutor } from '../src/daemon-connection.js'
import type { ExecutorLocalState } from '../src/state-store.js'
import { createT3LocalBridgeHeartbeat } from '../src/t3-local-bridge-heartbeat.js'
import { projectBridgeCatalogue } from '../src/t3-bridge-catalogue.js'
import { projectBridgeSnapshot } from '../src/t3-bridge-projection.js'
import { createLocalT3BridgeClient, type LocalT3BridgeClient } from '../src/t3-local-bridge.js'

const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const envId = '84c37ca7-90fe-4d15-b59c-32f9bad72e88'
const apps = { mode: 'installed' as const, disabled: [] }
const rules = { mode: 'all' as const, allowlist: [], denylist: [] }

test('only the first snapshot gets 30 seconds and its deadline closes the T3 HTTP request',
  { timeout: 5_000, skip: process.platform === 'win32' ? 'Uses a POSIX executable fixture' : false }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 't3-bridge-deadline-')))
    const directory = join(root, 'userdata')
    const cli = join(root, 't3')
    const previousCli = process.env.T3_CLI_PATH
    const previousTitle = process.title
    process.env.T3_CLI_PATH = cli
    if (process.platform === 'linux') process.title = 'node'
    const client = createLocalT3BridgeClient(() => directory)
    let hold = false
    let closeRead: (() => void) | undefined
    const server = createServer((req, res) => {
      if (req.url === '/.well-known/t3/environment') {
        res.end(JSON.stringify({ environmentId: envId }))
      } else if (req.url?.includes('/usage-thread/bounded?')) {
        res.end(JSON.stringify({ projection: { thread: { id: 'usage-thread' }, attempts: [], providerTurns: [],
          runs: [{ id: 'retained', ordinal: 1, status: 'completed', startedAt: '2027-01-01T08:00:00.000Z' }] } }))
      } else if (req.url?.includes('/bounded?') && !hold) {
        res.end(JSON.stringify({ snapshotSequence: 1, hasMoreHistory: false, projection: {
          thread: { id: 'test-thread', title: 'Fixture' }, runs: [], runtimeRequests: [],
          visibleTurnItems: [], turnItems: [], messages: [], checkpoints: [],
        } }))
      } else if (req.url?.includes('/history?') && !hold) {
        res.end(JSON.stringify({ items: [] }))
      } else {
        res.once('close', () => closeRead?.())
      }
    })
    t.after(async () => {
      server.closeAllConnections()
      server.close()
      await client.dispose()
      if (previousCli === undefined) delete process.env.T3_CLI_PATH
      else process.env.T3_CLI_PATH = previousCli
      if (process.platform === 'linux') process.title = previousTitle
      await rm(root, { recursive: true, force: true })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    await mkdir(directory, { mode: 0o700 })
    await writeFile(join(directory, 'environment-id'), envId, { mode: 0o600 })
    await writeFile(join(directory, 'statev2.sqlite'), '', { mode: 0o600 })
    await writeFile(join(directory, 'server-runtime.json'), JSON.stringify({
      version: 1, pid: process.pid, port: address.port, origin: `http://127.0.0.1:${address.port}`,
    }), { mode: 0o600 })
    const grant = JSON.stringify({ subject: 'nessie-computer-t3-bridge', method: 'bearer-access-token',
      token: 'fixture', sessionId: 'fixture',
      scopes: ['orchestration:read', 'orchestration:operate', 'filesystem:read'],
    })
    await writeFile(cli, `#!/bin/sh\n[ "$3" = issue ] && printf '%s\\n' '${grant}'\nexit 0\n`, { mode: 0o700 })

    const timeout = AbortSignal.timeout
    const deadlines: number[] = []
    t.mock.method(AbortSignal, 'timeout', (ms: number) => {
      deadlines.push(ms)
      return timeout(hold && ms === 30_000 ? 75 : ms)
    })
    const request = { id: randomUUID(), environmentId: envId, expiresAt: Date.now() + 50_000 }
    const operation = { kind: 'bounded_snapshot', threadId: 'test-thread', includeConfig: false } as const
    const execute = (op: Parameters<typeof client.execute>[0]['operation']) =>
      client.execute({ ...request, operation: op }, () => true, rules)
    assert.equal((await execute(operation)).ok, true)
    assert.equal(deadlines.at(-1), 30_000)
    assert.equal((await execute({ kind: 'history_page', threadId: 'test-thread', cursor: 'earlier' })).ok, true)
    assert.equal(deadlines.at(-1), 15_000)

    // A contiguous but empty run must reach history. Even a failed SQLite
    // read (this fixture has no projection) must check the live gate again.
    let checks = 0
    await assert.rejects(client.usage(envId, 'usage-thread', rules, () => ++checks === 1), /Connection closed/)
    assert.equal(checks, 2)

    hold = true
    const closed = new Promise<void>(resolve => { closeRead = resolve })
    const failure = await execute(operation)
    assert.deepEqual(failure, { id: request.id, ok: false, status: 504, code: 'bridge_timeout',
      error: 'Timed out waiting for T3 Code on this computer.' })
    await closed
  })

test('local T3 bridge probes after server negotiation, executes requests and resets on pause or disable', async () => {
  let wakes = 0
  let disposes = 0
  const executed: string[] = []
  const client: LocalT3BridgeClient = {
    probe: async () => ({ environmentId: envId }),
    execute: async req => {
      executed.push(req.id)
      return {
        id: req.id,
        ok: true,
        status: 200,
        payloadGzip: gzipSync(Buffer.from(JSON.stringify({ ok: true }))).toString('base64url'),
      }
    },
    usage: async () => [],
    dispose: async () => { disposes++ },
  }
  const bridge = createT3LocalBridgeHeartbeat(() => { wakes++ }, client)

  // Before server announces support, no report is emitted (rolling-upgrade safe).
  const first = bridge('1', false, apps, rules)
  assert.equal(first?.report, undefined)
  first?.accepted(true, [])
  await tick()
  assert.equal(wakes, 1)

  const second = bridge('1', false, apps, rules)
  assert.deepEqual(T3LocalBridgeReportSchema.parse(second?.report), { ready: true, environmentId: envId })

  const reqId = randomUUID()
  second?.accepted(true, [{
    id: reqId, environmentId: envId,
    expiresAt: Date.now() + 20_000,
    operation: { kind: 'bounded_snapshot', threadId: 'thread-1' },
  }])
  await tick()
  assert.deepEqual(executed, [reqId])
  assert.equal(wakes, 2)

  const third = bridge('1', false, apps, rules)
  assert.equal(third?.report?.reply?.id, reqId)
  assert.equal(third?.report?.reply?.ok, true)
  third?.accepted(true, [])
  assert.equal(bridge('1', false, apps, rules)?.report?.reply, undefined)

  // Pause and explicit disable clear state and dispose cached token.
  assert.equal(bridge('1', true, apps, rules), undefined)
  assert.equal(bridge('1', false, { mode: 'installed', disabled: ['t3-code'] }, rules), undefined)
  assert.ok(disposes >= 2)
})

test('heartbeat retries without t3LocalBridge when an older API replica rejects the unknown field', async () => {
  const keys = generateKeyPairSync('ed25519')
  const state = {
    executorId: randomUUID(),
    apiBaseUrl: 'http://fixture.test',
    connectionEpoch: '1',
    machinePrivateKey: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  } as ExecutorLocalState
  const sent: unknown[] = []
  await heartbeatExecutor(
    state, undefined, undefined, undefined,
    {
      heartbeat: async (_url, input) => {
        sent.push((input as { t3LocalBridge?: unknown }).t3LocalBridge)
        if (sent.length === 1) {
          throw new ExecutorApiError('Unrecognized key in heartbeat.', {
            status: 400,
            code: 'VALIDATION_ERROR',
            details: { fieldErrors: { t3LocalBridge: ["Unrecognized key(s) in object: 't3LocalBridge'"] } },
          })
        }
        return { connectionEpoch: '1', status: 'online' }
      },
    },
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { report: { ready: true, environmentId: envId }, accepted: () => undefined },
  )
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[0], { ready: true, environmentId: envId })
  assert.equal(sent[1], undefined)
})

test('bounded snapshots restore shared text and pending requests without exposing server state', () => {
  const projection = {
    thread: { id: 't', title: 'Work', nativeId: 'private' },
    runs: [], checkpoints: [], messages: [{ id: 'msg', text: 'message body' }],
    runtimeRequests: [{ id: 'pending', kind: 'command', status: 'pending' }],
    visibleTurnItems: [{
      sourceThreadId: 't', sourceItemId: 'i', position: 0, visibility: 'local',
      item: { type: 'assistant_message', messageId: 'msg', textOmitted: true },
    }],
    turnItems: [
      { id: 'a', type: 'approval_request', requestId: 'pending' },
      { id: 'b', type: 'approval_request', requestId: 'closed' },
    ],
  }
  const raw = { projection, snapshotSequence: 9, historyCursor: 'older', hasMoreHistory: true }
  const result = projectBridgeSnapshot(raw, 't')
  assert.deepEqual(result.projection.thread, { id: 't', title: 'Work' })
  assert.deepEqual(result.projection.visibleTurnItems.map(row => row.sourceItemId), ['i', 'a'])
  assert.equal(result.projection.visibleTurnItems[0]?.item.text, 'message body')
  assert.equal(result.projection.visibleTurnItems[0]?.item.textOmitted, undefined)
  assert.throws(() => projectBridgeSnapshot(raw, 'other'), /different session/u)
})

test('runs say when they started and what they ran on', () => {
  const modelSelection = { instanceId: 'claude', model: 'opus', options: [{ id: 'effort', value: 'xhigh' }] }
  const run = { id: 'r', ordinal: 1, status: 'running', startedAt: '2026-12-28T10:00:00Z', modelSelection }
  const raw = { snapshotSequence: 1, hasMoreHistory: false, projection: {
    thread: { id: 't', title: 'Work', modelSelection }, runs: [{ ...run, nativeId: 'private' }], runtimeRequests: [],
    messages: [], turnItems: [], visibleTurnItems: [], checkpoints: [],
  } }
  const { projection } = projectBridgeSnapshot(raw, 't')
  assert.deepEqual(projection.runs, [run])
  assert.deepEqual(projection.thread.modelSelection, modelSelection)
})

test('the model catalogue carries what a picker shows and nothing of the accounts behind it', () => {
  const effort = { id: 'effort', label: 'Reasoning', type: 'select', currentValue: 'high',
    options: [{ id: 'high', label: 'High', isDefault: true }] }
  const config = {
    homeDirectory: '/Users/person',
    providers: [{
      instanceId: 'work', driver: 'claudeAgent', displayName: 'Work', enabled: true, installed: true,
      auth: { status: 'authenticated', email: 'person@example.test' }, version: '1.0', skills: [{ path: '/private' }],
      continuation: { groupKey: 'claude:home:/Users/person/.claude' },
      models: [{ slug: 'opus', name: 'Opus', isDefault: true, capabilities: { optionDescriptors: [effort] } }, {}],
    }, { instanceId: 'off', driver: 'codex', enabled: false, models: [] }, 'unreadable'],
    settings: {
      favorites: [{ provider: 'work', model: 'opus' }], providerModelPreferences: { work: { hiddenModels: ['old'] } },
      providerInstances: { work: { environment: { API_KEY: 'secret' } } },
      projectSettingsOverrides: { p: { providerInstances: { off: { enabled: false, config: 'secret' } } }, q: {} },
    },
  }
  const { catalog, catalogKey, providers } = projectBridgeCatalogue(config)!
  assert.doesNotMatch(JSON.stringify(catalog), /secret|person|private|API_KEY/u)
  assert.deepEqual(catalog.providers.map(row => row.instanceId), ['work', 'off'])
  assert.deepEqual(catalog.providers[0]?.auth, { status: 'authenticated' })
  assert.deepEqual(catalog.providers[0]?.models[0]?.capabilities?.optionDescriptors, [effort])
  assert.deepEqual(catalog.settings.favorites, [{ provider: 'work', model: 'opus' }])
  assert.deepEqual(catalog.settings.projectSettingsOverrides, { p: { providerInstances: { off: { enabled: false } } } })
  assert.deepEqual(providers, [{ provider: 'work', label: 'Work', models: ['opus'], enabled: true }])
  assert.equal(projectBridgeCatalogue(config)?.catalogKey, catalogKey)
  config.settings.favorites = []
  assert.notEqual(projectBridgeCatalogue(config)?.catalogKey, catalogKey)
  assert.equal(projectBridgeCatalogue('nothing'), undefined)
})

test('a phone may set a model, a runtime mode and favourites, and no other setting', () => {
  const thread = { commandId: 'c', threadId: 't' }
  const allowed = [
    { kind: 'dispatch', command: { type: 'thread.model-selection.set', ...thread,
      modelSelection: { instanceId: 'work', model: 'opus', options: [{ id: 'fast', value: true }] } } },
    { kind: 'dispatch', command: { type: 'thread.runtime-mode.set', ...thread, runtimeMode: 'full-access' } },
    { kind: 'favorites', threadId: 't', changes: [{ provider: 'work', model: 'opus', favorite: true }] },
  ]
  for (const operation of allowed) assert.ok(T3LocalBridgeOperationSchema.safeParse(operation).success)
  assert.ok(!T3LocalBridgeOperationSchema.safeParse({ ...allowed[2], patch: { providers: {} } }).success)
  assert.ok(!T3LocalBridgeOperationSchema.safeParse({ kind: 'favorites', threadId: 't', changes: [] }).success)
})

test('thread diff uses the last completed run and skips failed and unfinished checkpoints', () => {
  const runs = ['completed', 'failed', 'running'].map((status, i) => ({ id: String(i), ordinal: i + 1, status }))
  const projection = {
    thread: { id: 't', title: 'Work' }, runs, runtimeRequests: [], messages: [], turnItems: [], visibleTurnItems: [],
    checkpoints: runs.map(run => ({
      id: run.id, runId: run.id, appRunOrdinal: run.ordinal, status: 'ready', files: [],
    })),
  }
  const raw = { projection, snapshotSequence: 5, hasMoreHistory: false }
  assert.equal(projectBridgeSnapshot(raw, 't').toTurnCount, 1)
  projection.checkpoints[0]!.status = 'pending'
  assert.equal(projectBridgeSnapshot(raw, 't').toTurnCount, 0)
})
