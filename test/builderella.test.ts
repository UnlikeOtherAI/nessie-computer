import assert from 'node:assert/strict'
import test from 'node:test'
import { createBuilderellaHeartbeat } from '../src/builderella-heartbeat.js'
import { findController, localHosts, localRequest } from '../src/builderella-local.js'
import { allowedDashboardPath } from '../src/builderella-dashboard.js'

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
  assert.equal(allowedDashboardPath('DELETE', '/machines/mch_' + 'b'.repeat(32)), false)
  assert.equal(allowedDashboardPath('DELETE', '/reservations/not-an-id'), false)
  assert.equal(allowedDashboardPath('PUT', '/projects/%2e%2e'), false)
  assert.equal(allowedDashboardPath('GET', '/tokens'), false)
})
