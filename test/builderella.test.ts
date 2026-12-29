import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, createECDH, randomBytes } from 'node:crypto'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import { createBuilderellaHeartbeat } from '../src/builderella-heartbeat.js'
import { findController, localHosts, localRequest } from '../src/builderella-local.js'
import { allowedDashboardPath, answerDashboard } from '../src/builderella-dashboard.js'

const installed = { mode: 'installed' as const, disabled: [] }
const local = { host: '127.0.0.1', fleetId: 'flt_' + 'a'.repeat(32), port: 7420, fingerprint: 'b'.repeat(64) }

test('a DNS name or an old login address never sends discovery off this Computer', async () => {
  const hosts = localHosts({ en0: [{
    family: 'IPv4' as const, address: '192.0.2.10', netmask: '255.255.255.0',
    mac: '00:00:00:00:00:00', internal: false, cidr: '192.0.2.10/24',
  }, {
    family: 'IPv6' as const, address: '2001:db8::7', netmask: 'ffff:ffff:ffff:ffff::',
    mac: '00:00:00:00:00:00', internal: false, scopeid: 0, cidr: '2001:db8::7/64',
  }] })
  assert.deepEqual([...hosts], ['127.0.0.1', '::1', '192.0.2.10', '2001:db8::7'])
  for (const name of ['controller.local', '192.0.2.11', '0.0.0.0', '[::1]', '::ffff:192.0.2.10']) {
    const tried: string[] = []
    const result = await findController(hosts, name, async host => {
      tried.push(host)
      if (host !== '192.0.2.10') throw new Error('Unrelated listener')
      return local.fleetId
    })
    assert.deepEqual(result, { host: '192.0.2.10', fleetId: local.fleetId })
    assert.ok(tried.every(host => hosts.has(host)))
  }
  const first = await findController(hosts, '[2001:db8::7]', async () => local.fleetId)
  assert.equal(first.host, '2001:db8::7')
  await assert.rejects(findController(hosts, 'worker.local', async () => { throw new Error('Wrong pin') }))
})

test('a stale nonlocal address is refused before opening a socket', async () => {
  await assert.rejects(localRequest({ ...local, host: '203.0.113.74' }, 'GET', '/whoami', 'fixture'),
    /no longer local/)
})

test('only a supported, permitted, unpaused connection publishes the detected fleet', async () => {
  let probes = 0
  const heartbeat = createBuilderellaHeartbeat(() => undefined, async () => { probes++; return local })
  assert.equal(heartbeat('1', false, { ...installed, mode: 'listed' }, []), undefined)
  assert.equal(heartbeat('1', false, { ...installed, disabled: ['bella'] }, []), undefined)
  heartbeat('1', false, installed, [])!.accepted(false)
  assert.equal(probes, 0)
  const first = heartbeat('1', false, installed, [])!
  assert.equal(first.report, undefined)
  first.accepted(true)
  await new Promise<void>(resolve => setImmediate(resolve))
  const report = heartbeat('1', false, installed, [])!.report!
  assert.equal(report.fleetId, local.fleetId)
  assert.equal(report.publicKey.length, 87)
  assert.deepEqual(Object.keys(report).sort(), ['fleetId', 'publicKey'])
  assert.equal(heartbeat('2', false, installed, [])!.report, undefined)
  heartbeat('2', false, installed, [])!.accepted(true)
  assert.equal(heartbeat('2', true, installed, []), undefined)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(heartbeat('2', false, installed, [])!.report, undefined)
})

test('no fleet is advertised after a failed local probe', async () => {
  const heartbeat = createBuilderellaHeartbeat(() => undefined, async () => { throw new Error() })
  heartbeat('1', false, installed, [])!.accepted(true)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(heartbeat('1', false, installed, [])!.report, undefined)
})

test('the Computer accepts only dashboard routes and methods', () => {
  const job = '/jobs/job_' + 'a'.repeat(32)
  const machine = '/machines/mch_' + 'b'.repeat(32)
  const reservation = '/reservations/rsv_' + 'c'.repeat(32)
  assert.equal(allowedDashboardPath('GET', job + '/logs?cursor=0&tail=true'), true)
  assert.equal(allowedDashboardPath('POST', job + '/cancel'), true)
  assert.equal(allowedDashboardPath('GET', '/events?after=103'), true)
  assert.equal(allowedDashboardPath('GET', '/reservations'), true)
  assert.equal(allowedDashboardPath('GET', '/reservations?machine=maxis'), true)
  assert.equal(allowedDashboardPath('GET', reservation), true)
  assert.equal(allowedDashboardPath('POST', machine + '/reservations'), true)
  assert.equal(allowedDashboardPath('POST', reservation + '/renew'), true)
  assert.equal(allowedDashboardPath('DELETE', reservation), true)
  for (const path of ['/jobs', '//elsewhere', '/jobs/../tokens', '/tokens?extra=true', '/worker', '/jobs/new', '/reservations']) {
    assert.equal(allowedDashboardPath('POST', path), false)
  }
  assert.equal(allowedDashboardPath('POST', machine + '/reservations?force=true'), false)
  assert.equal(allowedDashboardPath('POST', reservation + '/renew?extra=1'), false)
  assert.equal(allowedDashboardPath('POST', reservation + '/release'), false)
  assert.equal(allowedDashboardPath('POST', '/machines/not-an-id/reservations'), false)
  assert.equal(allowedDashboardPath('GET', reservation + '?include=all'), false)
  assert.equal(allowedDashboardPath('GET', '/reservations/not-an-id'), false)
  assert.equal(allowedDashboardPath('DELETE', reservation + '?force=1'), false)
  assert.equal(allowedDashboardPath('DELETE', '/machines/mch_' + 'b'.repeat(32)), false)
  assert.equal(allowedDashboardPath('DELETE', '/jobs/job_' + 'a'.repeat(32)), false)
  assert.equal(allowedDashboardPath('DELETE', '/reservations/not-an-id'), false)
  assert.equal(allowedDashboardPath('PATCH', reservation), false)
  assert.equal(allowedDashboardPath('PUT', '/projects/%2e%2e'), false)
  assert.equal(allowedDashboardPath('GET', '/tokens'), false)
})

test('answerDashboard enforces route allowlist and per-user whoami permissions for reservations', async () => {
  const serverKey = createECDH('prime256v1')
  serverKey.generateKeys()
  const clientKey = createECDH('prime256v1')
  clientKey.generateKeys()
  const secret = clientKey.computeSecret(serverKey.getPublicKey())
  const publicKey = serverKey.getPublicKey('base64url')
  const machine = '/machines/mch_' + 'b'.repeat(32)
  const reservation = '/reservations/rsv_' + 'c'.repeat(32)

  async function callProxy(
    payload: { method: string; path: string; token: string; body?: Record<string, unknown> },
    sendLocal: typeof localRequest,
    expiresAt = Date.now() + 60_000,
  ) {
    const id = 'req_test'
    const context = [id, expiresAt, local.fleetId, publicKey].join('|')
    const iv = randomBytes(12)
    const writer = createCipheriv('aes-256-gcm', secret, iv)
    writer.setAAD(Buffer.from('request|' + context))
    const cipher = Buffer.concat([iv, writer.update(JSON.stringify(payload), 'utf8'), writer.final(), writer.getAuthTag()])
    const raw = await answerDashboard(local, serverKey, {
      id, expiresAt, fleetId: local.fleetId, publicKey,
      clientKey: clientKey.getPublicKey('base64url'),
      payload: cipher.toString('base64url'),
    }, sendLocal)
    const reply = Buffer.from(raw, 'base64url')
    const reader = createDecipheriv('aes-256-gcm', secret, reply.subarray(0, 12))
    reader.setAAD(Buffer.from('response|' + context))
    reader.setAuthTag(reply.subarray(-16))
    const clear = Buffer.concat([reader.update(reply.subarray(12, -16)), reader.final()])
    return JSON.parse(gunzipSync(clear).toString('utf8')) as { status: number; text: string }
  }

  // Disallowed route is rejected with 403 before contacting the controller.
  let calls: Array<{ method: string; path: string; token: string; body?: string }> = []
  const recorder: typeof localRequest = async (_endpoint, method, path, token, body) => {
    calls.push({ method, path, token, body })
    if (path === '/whoami') return { status: 200, text: JSON.stringify({ fleet_id: local.fleetId }) }
    return { status: 200, text: JSON.stringify({ ok: true }) }
  }
  const blocked = await callProxy({ method: 'POST', path: '/reservations', token: 'tok-user' }, recorder)
  assert.equal(blocked.status, 403)
  assert.equal(calls.length, 0)

  // Unauthenticated token is refused at /whoami before forwarding reservation create.
  const unauth: typeof localRequest = async (_endpoint, method, path, token, body) => {
    calls.push({ method, path, token, body })
    return { status: 401, text: '' }
  }
  const denied = await callProxy({
    method: 'POST', path: machine + '/reservations', token: 'bad-token',
    body: { share: { kind: 'whole' }, duration_secs: 3600 },
  }, unauth)
  assert.equal(denied.status, 401)
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), ['GET /whoami'])

  // Wrong fleet_id or expired request is rejected with 409 before forwarding.
  calls = []
  const wrongFleet: typeof localRequest = async (_endpoint, method, path, token, body) => {
    calls.push({ method, path, token, body })
    return { status: 200, text: JSON.stringify({ fleet_id: 'flt_' + 'f'.repeat(32) }) }
  }
  const conflict = await callProxy({ method: 'DELETE', path: reservation, token: 'tok-user' }, wrongFleet)
  assert.equal(conflict.status, 409)
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), ['GET /whoami'])

  // Allowed create, renew and release routes authenticate caller token and forward cleanly.
  calls = []
  const createRes = await callProxy({
    method: 'POST', path: machine + '/reservations', token: 'tok-dev',
    body: { share: { kind: 'percent', cpu_percent: 50, memory_percent: 50 }, duration_secs: 7200 },
  }, recorder)
  assert.equal(createRes.status, 200)
  const renewRes = await callProxy({
    method: 'POST', path: reservation + '/renew', token: 'tok-dev', body: { duration_secs: 7200 },
  }, recorder)
  assert.equal(renewRes.status, 200)
  const deleteRes = await callProxy({ method: 'DELETE', path: reservation, token: 'tok-dev' }, recorder)
  assert.equal(deleteRes.status, 200)
  assert.deepEqual(calls.map(c => `${c.method} ${c.path} [${c.token}]`), [
    'GET /whoami [tok-dev]',
    `POST ${machine}/reservations [tok-dev]`,
    'GET /whoami [tok-dev]',
    `POST ${reservation}/renew [tok-dev]`,
    'GET /whoami [tok-dev]',
    `DELETE ${reservation} [tok-dev]`,
  ])
})
