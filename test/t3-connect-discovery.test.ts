import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID, verify } from 'node:crypto'
import test from 'node:test'
import { canonicalExecutorPayload, ExecutorDaemonHeartbeatRequestSchema, type T3SessionsReport } from '@nessie/executor-protocol'
import { ExecutorApiError } from '../src/api-client.js'
import { heartbeatExecutor } from '../src/daemon-connection.js'
import { t3ConnectHost, windowsMetricsPortScript } from '../src/t3-connect-discovery.js'
import { createT3ConnectHeartbeat, ownerNamedApps } from '../src/t3-connect-heartbeat.js'
import type { ExecutorLocalState } from '../src/state-store.js'

const host = 'studio.t3coderelay.com'
const origin = 'http://127.0.0.1:3773'
const ready = { readyConnections: 1 }
const report = (hostname: string, service = origin) => ({ config: { ingress: [{ hostname, service }, { service: 'http_status:404' }] } })

test('only a ready T3 tunnel to this runtime can supply a hostname', () => {
  assert.equal(t3ConnectHost(origin, ready, report(host)), host)
  assert.equal(t3ConnectHost(origin, { readyConnections: 0 }, report(host)), undefined)
  assert.equal(t3ConnectHost(origin, ready, report(host, 'http://127.0.0.1:8080')), undefined)
  assert.equal(t3ConnectHost(origin, ready, {}), undefined)
  for (const value of [host, 'localhost', host + '.example', 'token@' + host, 'https://' + host, host + '/mcp']) {
    assert.equal(t3ConnectHost(origin, ready, report(value)), value === host ? host : undefined)
    assert.equal(ExecutorDaemonHeartbeatRequestSchema.shape.t3ConnectHost.safeParse(value).success, value === host)
  }
})

const apps = { mode: 'installed' as const, disabled: [] }
const rules = { mode: 'allowlist' as const, allowlist: ['t3 *'], denylist: [] }
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

test('a strict old replica receives one signed legacy retry while the sampler keeps its receipt', async () => {
  const keys = generateKeyPairSync('ed25519')
  const state = { executorId: randomUUID(), apiBaseUrl: 'http://fixture.test', connectionEpoch: '1',
    machinePrivateKey: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  } as ExecutorLocalState
  const key = randomUUID()
  const bare: T3SessionsReport = { key, digest: 'sha256:' + 'a'.repeat(64) }
  const original: T3SessionsReport = { ...bare,
    organized: { id: randomUUID(), result: { ok: false, code: 'approval' } } }
  const sent: unknown[] = []
  const permissions: unknown[] = []
  await heartbeatExecutor(state, undefined, undefined, undefined, {
    heartbeat: async (_url, input) => {
      const { signature, ...payload } = input
      assert.ok(verify(null, Buffer.from(canonicalExecutorPayload('nessie.executor.daemon.heartbeat.v1', payload)),
        keys.publicKey, Buffer.from(signature, 'base64url')))
      sent.push(input.t3Sessions)
      if (sent.length === 1) throw new ExecutorApiError('Unrecognized key in session feed.', { status: 400,
        code: 'VALIDATION_ERROR', details: { fieldErrors: { t3Sessions: ["Unrecognized key(s) in object: 'organized'"] } } })
      return { connectionEpoch: '1', status: 'online', t3Discovery: true, t3ThreadOrganizeSupported: true }
    },
  }, undefined, undefined, undefined, undefined, undefined, { sessions: original,
    legacySessions: () => bare, accepted: (_, _request, _support, canOrganize) => permissions.push(canOrganize) })
  assert.deepEqual(sent, [original, bare])
  assert.deepEqual(permissions, [false])
  assert.equal(original.organized?.result.ok, false)
})

test('only an opted-in, permitted connection reports the host and pause invalidates outstanding reads', async () => {
  let reads = 0
  const heartbeat = createT3ConnectHeartbeat(async () => { reads++; return host })
  assert.equal(heartbeat('1', false, { ...rules, allowlist: [] }, apps), undefined)
  assert.equal(heartbeat('1', false, { ...rules, denylist: ['t3 *'] }, apps), undefined)
  assert.equal(heartbeat('1', false, rules, { ...apps, mode: 'listed' })?.host, undefined)
  assert.equal(heartbeat('1', false, rules, { ...apps, disabled: ['t3-code'] }), undefined)
  heartbeat('1', false, rules, apps)?.accepted(false)
  assert.equal(reads, 0)
  heartbeat('1', false, rules, apps)?.accepted(true)
  assert.equal(heartbeat('1', true, rules, apps), undefined)
  await tick()
  assert.equal(heartbeat('1', false, rules, apps)?.host, undefined)
  heartbeat('1', false, rules, apps)?.accepted(true)
  await tick()
  assert.equal(heartbeat('1', false, rules, apps)?.host, host)
  assert.equal(heartbeat('2', false, rules, apps)?.host, undefined)
})

test('a listed connection reports the host only when its owner named T3 Code', async () => {
  let reads = 0
  const listed = { mode: 'listed' as const, disabled: [] }
  const heartbeat = createT3ConnectHeartbeat(async () => { reads++; return host })
  heartbeat('1', false, rules, listed, ['kelpie'])?.accepted(true)
  await tick()
  assert.equal(reads, 0)
  assert.equal(heartbeat('1', false, rules, listed, ['kelpie'])?.host, undefined)
  heartbeat('1', false, rules, listed, ['kelpie', 't3-code'])?.accepted(true)
  await tick()
  assert.equal(reads, 1)
  assert.equal(heartbeat('1', false, rules, listed, ['kelpie', 't3-code'])?.host, host)
  assert.notEqual(heartbeat('1', false, rules, listed, ['kelpie', 't3-code']), undefined)
  // Removing it from the list withdraws the host and the session list at once, as switching it off does.
  assert.equal(heartbeat('1', false, rules, listed, ['kelpie']), undefined)
  assert.equal(heartbeat('1', false, rules, { ...listed, disabled: ['t3-code'] }, ['t3-code']), undefined)
})

test('only the apps the owner listed count, not ones discovery found', () => {
  assert.deepEqual(ownerNamedApps([{ name: 'kelpie' }, { name: 't3-code', source: 'unlikeotherai' }, { name: 't3' }]),
    ['kelpie', 't3'])
  assert.deepEqual(ownerNamedApps(undefined), [])
})

test('windowsMetricsPortScript suppresses progress output and round-trips through UTF-16LE base64', () => {
  const script = windowsMetricsPortScript({ pid: 5604 }, 'C:\\Users\\a\\.t3\\userdata')
  assert.match(script, /\$ProgressPreference = 'SilentlyContinue'/)
  assert.match(script, /-Filter "ParentProcessId = 5604 AND Name = 'cloudflared\.exe'"/)
  const roundTripped = Buffer.from(Buffer.from(script, 'utf16le').toString('base64'), 'base64').toString('utf16le')
  assert.equal(roundTripped, script)
})

test('discovering a new T3 Connect host wakes the heartbeat immediately without redundant wakes', async () => {
  let wakes = 0
  const heartbeat = createT3ConnectHeartbeat(async () => host, () => { wakes++ })
  heartbeat('1', false, rules, apps)?.accepted(true)
  await tick()
  assert.equal(wakes, 1)
  assert.equal(heartbeat('1', false, rules, apps)?.host, host)
})
