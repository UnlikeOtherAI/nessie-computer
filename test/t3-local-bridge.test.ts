import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { T3LocalBridgeReportSchema } from '@nessie/executor-protocol'
import { ExecutorApiError } from '../src/api-client.js'
import { heartbeatExecutor } from '../src/daemon-connection.js'
import type { ExecutorLocalState } from '../src/state-store.js'
import { createT3LocalBridgeHeartbeat } from '../src/t3-local-bridge-heartbeat.js'
import { projectBridgeSnapshot } from '../src/t3-bridge-projection.js'
import type { LocalT3BridgeClient } from '../src/t3-local-bridge.js'

const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const envId = '84c37ca7-90fe-4d15-b59c-32f9bad72e88'
const apps = { mode: 'installed' as const, disabled: [] }
const rules = { mode: 'all' as const, allowlist: [], denylist: [] }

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
