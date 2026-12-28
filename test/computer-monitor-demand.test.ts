import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID, verify } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { canonicalExecutorPayload, EXECUTOR_MONITOR_VIEW_TTL_MS, ExecutorDaemonHeartbeatResponseSchema,
  type ExecutorMonitorSnapshot } from '@nessie/executor-protocol'
import { startComputerMonitor } from '../src/computer-monitor.js'
import { createPlacementMonitor, placementAllowances } from '../src/t3-placement-allowances.js'
import { appendMonitorHistory } from '../src/system-monitor.js'
import { createDaemonCadence, type CadenceTask } from '../src/daemon-cadence.js'
import { heartbeatExecutor } from '../src/daemon-connection.js'
import type { ExecutorLocalState } from '../src/state-store.js'

const sampleAt = (at: number): Omit<ExecutorMonitorSnapshot, 'subscriptions'> => ({
  capturedAt: new Date(at).toISOString(), os: 'windows', processor: 'Measured CPU', cpu: 23, gpu: 10,
  history: [], memoryUsedBytes: 100, memoryTotalBytes: 1000, diskUsedBytes: 1000, diskTotalBytes: 2000,
  uptimeSeconds: 500, processes: [],
})

test('the local history retains only the measured last minute and discards gaps after sleep', () => {
  let history: ExecutorMonitorSnapshot['history'] = []
  for (let at = 0; at <= 90_000; at += 3_000) {
    history = appendMonitorHistory(history, { at: new Date(at).toISOString(), cpu: at / 1000, gpu: null })
  }
  assert.equal(history.length, 20)
  assert.equal(history[0]?.at, new Date(33_000).toISOString())
  assert.equal(history.at(-1)?.cpu, 90)
  const resumed = appendMonitorHistory(history, { at: new Date(160_000).toISOString(), cpu: null, gpu: null })
  assert.deepEqual(resumed, [{ at: new Date(160_000).toISOString(), cpu: null, gpu: null }])
  assert.equal(history.length, 20, 'previous snapshots remain immutable')
})

test('idle local sampling sends nothing; first demand returns cached history, expires and survives reconnection', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let now = 1_800_000_000_000
  let history: ExecutorMonitorSnapshot['history'] = []
  let probes = 0
  let samples = 0
  const monitor = startComputerMonitor('unused', {
    now: () => now, enabled: async () => true,
    sample: async () => {
      samples += 1
      const current = sampleAt(now)
      history = appendMonitorHistory(history, { at: current.capturedAt, cpu: 23, gpu: 10 })
      return { ...current, history }
    },
    probe: async () => { probes += 1; return { accounts: [], incomplete: false } },
  })
  const advance = async (ms: number) => { now += ms; t.mock.timers.tick(ms); await setImmediate() }
  try {
    await setImmediate()
    monitor.connected(true)
    for (let tick = 0; tick < 21; tick += 1) await advance(3_000)
    assert.equal(monitor.current(), undefined)
    assert.equal(probes, 0, 'no provider subprocess is needed without a viewer')
    const sampled = samples
    assert.equal(monitor.request({ expiresAt: new Date(now + EXECUTOR_MONITOR_VIEW_TTL_MS).toISOString() }), true)
    const first = monitor.current()!
    assert.equal(first.history.length, 20, 'first upload already contains the previous minute')
    assert.equal(samples, sampled, 'opening the view does not restart or oversample the history')
    await setImmediate()
    assert.equal(probes, 1)
    assert.equal(monitor.current()?.ci, undefined, 'computer readings never collect GitHub checks')
    assert.equal(monitor.request({ expiresAt: new Date(now + EXECUTOR_MONITOR_VIEW_TTL_MS).toISOString() }), false,
      'renewing another viewer does not open a second stream')
    await advance(15_000)
    assert.equal(monitor.current(), undefined, 'an abandoned viewer cannot keep reporting')
    assert.ok(samples > sampled, 'local history continues while reporting is idle')
    monitor.request({ expiresAt: new Date(now + 1_000_000).toISOString() })
    await advance(15_000)
    assert.equal(monitor.watching(), false, 'even an oversized server deadline is locally bounded')
    monitor.request({ expiresAt: new Date(now + 10_000).toISOString() })
    monitor.connected(false)
    monitor.connected(true)
    assert.equal(monitor.current(), undefined, 'a reconnected epoch must receive a new viewing request')
    assert.equal(monitor.request({ expiresAt: new Date(now + 10_000).toISOString() }), true)
    assert.ok(monitor.current()?.history.length)
    monitor.request(null)
    assert.equal(monitor.current(), undefined, 'old or refusing servers cannot leave a previous stream active')
  } finally { await monitor.stop() }
})

test('an expired request cannot start a provider probe after the local setting resolves', async () => {
  let now = Date.now()
  let allow!: (enabled: boolean) => void
  let probes = 0
  const setting = new Promise<boolean>(resolve => { allow = resolve })
  const monitor = startComputerMonitor('unused', {
    now: () => now, sample: async () => sampleAt(now), enabled: () => setting,
    probe: async () => { probes += 1; return { accounts: [], incomplete: false } },
  })
  try {
    monitor.connected(true)
    monitor.request({ expiresAt: new Date(now + EXECUTOR_MONITOR_VIEW_TTL_MS).toISOString() })
    now += EXECUTOR_MONITOR_VIEW_TTL_MS
    allow(true)
    await setImmediate()
    assert.equal(probes, 0)
  } finally { await monitor.stop() }
})

test('heartbeat negotiates demand under its signature and does not let malformed offers fail liveness', async () => {
  const keys = generateKeyPairSync('ed25519')
  const state = { executorId: randomUUID(), apiBaseUrl: 'http://fixture.test', connectionEpoch: '1',
    machinePrivateKey: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  } as ExecutorLocalState
  const expiresAt = new Date(Date.now() + 15_000).toISOString()
  let offer: unknown = { expiresAt }
  let received: unknown
  const api = { heartbeat: async (_url: string, input: Record<string, unknown>) => {
    const { signature, ...payload } = input
    const valid = (value: Record<string, unknown>) => verify(null,
      Buffer.from(canonicalExecutorPayload('nessie.executor.daemon.heartbeat.v1', value)), keys.publicKey,
      Buffer.from(signature as string, 'base64url'))
    assert.equal(valid(payload), true)
    const { monitorVersion, ...unnegotiated } = payload
    assert.equal(monitorVersion, 1)
    assert.equal(valid(unnegotiated), false, 'negotiation cannot be stripped')
    return { connectionEpoch: '1', status: 'online', monitorRequest: offer }
  } }
  const receive = (value: unknown) => { received = value }
  await heartbeatExecutor(state, undefined, undefined, undefined, api, undefined, undefined, receive)
  assert.deepEqual(received, { expiresAt })
  offer = { expiresAt: 'invalid' }
  await heartbeatExecutor(state, undefined, undefined, undefined, api, undefined, undefined, receive)
  assert.equal(received, null)
})

test('one cadence owns quiet heartbeats and switches to five-second uploads only while viewed', async () => {
  let now = 0
  let hot = false
  let heartbeats = 0
  const noop: CadenceTask = { current: () => null, run: async () => undefined }
  const heartbeat: CadenceTask = { current: () => null, run: async () => { heartbeats += 1 } }
  const cadence = createDaemonCadence({ commands: noop, sessions: noop, heartbeat,
    sessionsHot: () => false, monitorHot: () => hot, now: () => now })
  cadence.tick()
  assert.equal(heartbeats, 1)
  now = 19_999; cadence.tick()
  assert.equal(heartbeats, 1)
  now = 20_000; cadence.tick()
  assert.equal(heartbeats, 2)
  hot = true
  now = 24_999; cadence.tick()
  assert.equal(heartbeats, 2)
  now = 25_000; cadence.tick()
  assert.equal(heartbeats, 3)
  hot = false
  now = 40_000; cadence.tick()
  assert.equal(heartbeats, 3)
  now = 45_000; cadence.tick()
  assert.equal(heartbeats, 4)
})

test('an older replica can refuse Dev telemetry without losing the ordinary signed heartbeat', async () => {
  const { ExecutorApiError } = await import('../src/api-client.js')
  const keys = generateKeyPairSync('ed25519')
  const state = { executorId: randomUUID(), apiBaseUrl: 'http://fixture.test', connectionEpoch: '1',
    machinePrivateKey: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  } as ExecutorLocalState
  const now = Date.now()
  const sent: unknown[] = []
  await heartbeatExecutor(state, undefined, undefined, undefined, {
    heartbeat: async (_url, input) => {
      const { signature, ...payload } = input
      assert.ok(verify(null, Buffer.from(canonicalExecutorPayload('nessie.executor.daemon.heartbeat.v1', payload)),
        keys.publicKey, Buffer.from(signature, 'base64url')))
      const sample = (input as { monitor?: ExecutorMonitorSnapshot }).monitor
      sent.push(sample?.dev)
      if (sample?.dev) throw new ExecutorApiError('Unrecognized key in monitor.', { status: 400,
        code: 'VALIDATION_ERROR', details: { fieldErrors: { monitor: ["Unrecognized key(s) in object: 'dev'"] } } })
      return { connectionEpoch: '1', status: 'online' }
    },
  }, undefined, { ...sampleAt(now), subscriptions: [],
    dev: { capturedAt: new Date(now).toISOString(), activeT3Sessions: 1, toolchain: { git: 'available' } } })
  assert.equal(sent.length, 2)
  assert.ok(sent[0])
  assert.equal(sent[1], undefined)
})

const accountAt = (now: number, name: string, remainingPercent: number) => ({
  id: 'env:' + name, driver: 'codex', sourceLabel: null,
  displayName: 'do not emit', email: 'private@example.test', plan: 'private-plan',
  limits: { checkedAt: new Date(now).toISOString(), windows: [
    { id: 'primary', kind: 'weekly', remainingPercent, resetsAt: new Date(now + 86_400_000).toISOString(),
      windowDurationMins: 10_080 },
  ] },
})

test('T3 placement compares only native local accounts and reports the most constrained live window', () => {
  const now = Date.now()
  const one = accountAt(now, 'default', 95)
  one.limits.windows.push({ ...one.limits.windows[0]!, id: 'secondary', remainingPercent: 17 })
  const two = accountAt(now, 'other', 80)
  const three = accountAt(now, 'third', 1)
  three.limits.windows.push({ ...one.limits.windows[1]!, remainingPercent: 0 })
  const rows = placementAllowances({ accounts: [one, two, three, { ...two, id: 'elsewhere:other' },
    { ...two, id: 'env:hub', sourceLabel: 'external' }, accountAt(now - 300_000, 'old', 40),
    accountAt(now + 10, 'future', 80), { broken: true }] }, 'env', now)
  assert.deepEqual(rows.map(r => r.remainingPercent), [17, 80, 0])
  assert.deepEqual(rows.map(r => r.comparableGroup), [0, 1, 0])
  assert.notEqual(rows[0]!.providerKey, rows[1]!.providerKey)
  assert.equal(rows[0]!.expiresAt, new Date(now + 300_000).toISOString())
  assert.doesNotMatch(JSON.stringify(rows), /private|default|other|third|env:|example|do not emit/)
  assert.deepEqual(placementAllowances({ accounts: [one, one] }, 'env', now), [])
  two.limits.windows[0]!.resetsAt = new Date(now).toISOString()
  assert.deepEqual(placementAllowances({ accounts: [two] }, 'env', now), [])
})

test('T3 compares idle plan windows across equivalent seats without counting extra or scoped spend', () => {
  const now = Date.now()
  const checkedAt = new Date(now).toISOString()
  const account = (name: string, windows: unknown[], driver = 'codex', plan: string | null = 'Team') =>
    ({ ...accountAt(now, name, 40), limits: { checkedAt, windows }, driver, plan })
  const weekly = { id: 'primary', kind: 'weekly', remainingPercent: 100, windowDurationMins: 10_080 }
  const spare = { id: 'individual', kind: 'monthly', remainingPercent: 0 }
  const rolling = { ...weekly, id: 'seven_day', remainingPercent: 44 }
  const monthly = { ...spare, id: 'monthly_spend' }
  const rows = placementAllowances({ accounts: [
    account('idle', [weekly, spare]), account('other', [weekly], 'codex', ' TEAM '),
    account('third', [rolling, monthly, { ...rolling, id: 'seven_day_fable', remainingPercent: 0 },
      { ...weekly, id: 'five_hour', kind: 'session', windowDurationMins: 300 }], 'claudeAgent'),
    account('fourth', [spare]), account('fifth', [{ ...weekly, windowDurationMins: 0 }]),
    account('unpriced', [weekly], 'codex', null), account('scoped', [{ ...weekly, modelIds: ['m'] }]),
    account('source:unknown', [weekly]), account('overflow', [{ ...weekly, overageAllowed: true }]),
    account('future', [{ ...weekly, id: 'unrecognized' }]), account('repeat', [weekly, weekly]),
    account('provider', [{ ...weekly, providerIds: ['provider'] }]),
  ] }, 'env', now)
  assert.deepEqual(rows.map(r => r.remainingPercent), [100, 100, 44, 0, 100, 100])
  assert.deepEqual(rows.map(r => r.comparableGroup), [0, 0, 1, null, null, null])
  assert.equal(rows[0]?.providerKey, createHash('sha256').update('["codex","env:idle"]').digest('hex'))
  assert.equal(rows[0]?.expiresAt, new Date(now + 300_000).toISOString())
  const anonymous = { ...account('seat', [weekly], 'codex', ' Unknown '), sourceLabel: undefined }
  assert.equal(placementAllowances({ accounts: [anonymous] }, 'env', now)[0]?.comparableGroup, null)
  const one = account('one', [weekly])
  assert.deepEqual(placementAllowances({ accounts: [one, { id: one.id }] }, 'env', now), [])
  assert.deepEqual(placementAllowances({
    accounts: Array.from({ length: 65 }, (_, i) => account('a' + i, [weekly])),
  }, 'env', now), [])
})

test('a placement probe requires a current lease and local approval even after the probe has started', async () => {
  let now = Date.now()
  let enabled = true
  let permitted = true
  const access = () => permitted ? { rules: { mode: 'all' as const, allowlist: [], denylist: [] },
    apps: { mode: 'installed' as const, disabled: [] }, named: [] } : undefined
  const result = { launch: { program: 't3', prefix: [] },
    rows: placementAllowances({ accounts: [accountAt(now, 'one', 42)] }, 'env', now) }
  let attempts = 0
  const monitor = createPlacementMonitor('fixture', {
    now: () => now, enabled: async () => enabled, service: false,
    sample: async allowed => {
      if (!await allowed(result.launch)) return
      attempts++
      await setImmediate()
      return result
    },
  })
  const lease = () => new Date(now + 15_000).toISOString()
  const old = monitor.heartbeat('a', access)!
  assert.equal(await old.read(), undefined)
  assert.equal(attempts, 0)
  old.accepted(lease())
  await setImmediate()
  permitted = false
  assert.equal(monitor.heartbeat('a', access), undefined)
  await setImmediate()
  permitted = true
  old.accepted(lease())
  const current = monitor.heartbeat('b', access)!
  assert.equal(await current.read(), undefined)
  current.accepted(lease())
  await setImmediate()
  await setImmediate()
  assert.equal(attempts, 2)
  assert.deepEqual(await current.read(), result.rows)
  enabled = false
  assert.equal(await current.read(), undefined)
  enabled = true
  assert.equal(await current.read(), undefined, 'a withdrawn report cannot return when settings are restored')
  const fresh = monitor.heartbeat('b', access)!
  fresh.accepted(lease())
  await setImmediate()
  await setImmediate()
  assert.deepEqual(await fresh.read(), result.rows)
  now += 15_001
  assert.equal(await fresh.read(), undefined)
  monitor.stop()
})

const policy = () => ({ rules: { mode: 'all' as const, allowlist: [], denylist: [] as string[] },
  apps: { mode: 'installed' as const, disabled: [] as string[] }, named: [] })

test('lease renewal discards late replies, expired samples and abandoned probes', async () => {
  let now = Date.now()
  const probes: AbortSignal[] = []
  const monitor = createPlacementMonitor('fixture', {
    now: () => now, enabled: async () => true, service: false,
    sample: async (_allowed, signal) => {
      probes.push(signal)
      const number = probes.length
      if (number === 1) await setImmediate()
      const acc = accountAt(now, 'one', number)
      acc.limits.windows[0]!.resetsAt = new Date(now + 2_000).toISOString()
      return { launch: { program: 't3', prefix: [] }, rows: placementAllowances({ accounts: [acc] }, 'env', now) }
    },
  })
  const lease = () => new Date(now + 15_000).toISOString()
  const open = () => monitor.heartbeat('same', policy)!
  const previous = open()
  previous.accepted(lease())
  await setImmediate()
  monitor.stop()
  assert.equal(probes[0]?.aborted, true)
  const late = open()
  const current = open()
  current.accepted(lease())
  late.accepted(undefined)
  await setImmediate()
  assert.equal((await current.read())?.[0]?.remainingPercent, 2)
  assert.equal(await late.read(), undefined)
  now += 2_000
  assert.deepEqual(await current.read(), [])
  now += 3_001
  const refreshed = open()
  refreshed.accepted(lease())
  await setImmediate()
  assert.equal((await refreshed.read())?.[0]?.remainingPercent, 3)
  const crossing = open()
  now += 15_001
  crossing.accepted(lease())
  assert.equal(await crossing.read(), undefined)
  await setImmediate()
  assert.equal((await crossing.read())?.[0]?.remainingPercent, 4)
  monitor.stop()
})

test('access is required before discovery and again when the CLI finishes', async () => {
  const now = Date.now()
  const gate = policy()
  let enabled = false
  let attempts = 0
  const dependencies = { now: () => now, enabled: async () => enabled, service: false,
    sample: async () => {
      attempts++
      await setImmediate()
      return { launch: { program: 'node', prefix: [] },
        rows: placementAllowances({ accounts: [accountAt(now, 'one', 62)] }, 'env', now) }
    } }
  const service = createPlacementMonitor('fixture', { ...dependencies, service: true })
  assert.equal(service.heartbeat('a', policy), undefined)
  const monitor = createPlacementMonitor('fixture', dependencies)
  const open = () => monitor.heartbeat('a', () => gate)
  const lease = new Date(now + 10_000).toISOString()
  open()!.accepted(lease)
  await setImmediate()
  assert.equal(attempts, 0)
  enabled = true
  gate.apps.disabled.push('t3-code')
  assert.equal(open(), undefined)
  gate.apps.disabled.pop()
  gate.rules.denylist.push('t3 *')
  assert.equal(open(), undefined)
  gate.rules.denylist.pop()
  const current = open()!
  current.accepted(lease)
  await setImmediate()
  gate.rules.denylist.push('node *')
  await setImmediate()
  gate.rules.denylist.pop()
  assert.equal(attempts, 1)
  assert.equal(await current.read(), undefined)
  monitor.stop()
})

test('signed heartbeat retries only the unsupported T3 allowance field on a mixed-version deployment', async () => {
  const { ExecutorApiError } = await import('../src/api-client.js')
  const keys = generateKeyPairSync('ed25519')
  const state = { executorId: randomUUID(), apiBaseUrl: 'http://fixture.test', connectionEpoch: '1',
    machinePrivateKey: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  } as ExecutorLocalState
  const now = Date.now()
  let attempts = 0
  let stopped = false
  const rows = placementAllowances({ accounts: [accountAt(now, 'primary', 33)] }, 'env', now)
  await heartbeatExecutor(state, undefined, undefined, undefined, {
    heartbeat: async (_url, input) => {
      const { signature, ...payload } = input
      assert.ok(verify(null, Buffer.from(canonicalExecutorPayload('nessie.executor.daemon.heartbeat.v1', payload)),
        keys.publicKey, Buffer.from(signature, 'base64url')))
      const sample = (input as { monitor?: ExecutorMonitorSnapshot }).monitor
      assert.equal(sample?.dev?.activeT3Sessions, 2)
      if (++attempts === 1) {
        assert.deepEqual(sample?.dev?.t3Allowances, rows)
        throw new ExecutorApiError('Unrecognized key', { status: 400, code: 'VALIDATION_ERROR',
          details: { fieldErrors: { monitor: ["Unrecognized key(s) in object: 't3Allowances'"] } } })
      }
      assert.equal(sample?.dev?.t3Allowances, undefined)
      return { connectionEpoch: '1', status: 'online' }
    },
  }, undefined, { ...sampleAt(now), subscriptions: [],
    dev: { capturedAt: new Date(now).toISOString(), activeT3Sessions: 2, toolchain: {} } },
  undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
  { read: async () => rows, accepted: () => { stopped = true } })
  assert.equal(attempts, 2)
  assert.equal(stopped, true)
})

test('allowance negotiation requires the private online session grant and both monitor fields', async () => {
  const keys = generateKeyPairSync('ed25519')
  const state = { executorId: randomUUID(), apiBaseUrl: 'http://fixture.test', connectionEpoch: '1',
    machinePrivateKey: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  } as ExecutorLocalState
  const response = { connectionEpoch: '1', status: 'online', existingSessionsAllowed: true, monitorRequest: null,
    t3AllowancesSupported: true, devMonitorSupported: true }
  for (const [i, fields] of [{}, { existingSessionsAllowed: false }, { existingSessionsAllowed: undefined },
    { status: 'draining' }, { devMonitorSupported: undefined }, { t3AllowancesSupported: undefined }].entries()) {
    const reply = ExecutorDaemonHeartbeatResponseSchema.parse({ ...response, ...fields })
    let supported: boolean | undefined
    await heartbeatExecutor(state, undefined, undefined, undefined, { heartbeat: async () => reply },
      undefined, undefined, (_request, _dev, flag) => { supported = flag })
    assert.equal(supported, i === 0)
  }
})

test('a legacy pause retry cannot advertise or renew T3 allowances', async () => {
  const { ExecutorApiError } = await import('../src/api-client.js')
  const keys = generateKeyPairSync('ed25519')
  const state = { executorId: randomUUID(), apiBaseUrl: 'http://fixture.test', connectionEpoch: '1',
    machinePrivateKey: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  } as ExecutorLocalState
  const now = Date.now()
  const rows = placementAllowances({ accounts: [accountAt(now, 'primary', 33)] }, 'env', now)
  let refused = false
  let renewed: boolean | undefined
  let calls = 0
  await heartbeatExecutor(state, undefined, undefined, undefined, {
    heartbeat: async (_url, input) => {
      const sample = (input as { monitor?: ExecutorMonitorSnapshot }).monitor
      assert.equal(sample?.dev?.t3Allowances, undefined)
      if (++calls === 1) throw new ExecutorApiError('Unrecognized ownerPaused', {
        status: 400, code: 'VALIDATION_ERROR' })
      assert.equal('ownerPaused' in input, false)
      return { connectionEpoch: '1', status: 'online', existingSessionsAllowed: true,
        devMonitorSupported: true, t3AllowancesSupported: true }
    },
  }, undefined, { ...sampleAt(now), subscriptions: [],
    dev: { capturedAt: new Date(now).toISOString(), activeT3Sessions: 2, toolchain: {}, t3Allowances: rows } },
  (_request, _supported, allow) => { renewed = allow }, { paused: true, refused: () => { refused = true } },
  undefined, undefined, undefined, undefined, undefined, undefined,
  { read: async () => assert.fail('paused'), accepted: () => undefined })
  assert.equal(calls, 2)
  assert.equal(refused, true)
  assert.equal(renewed, false)
})
