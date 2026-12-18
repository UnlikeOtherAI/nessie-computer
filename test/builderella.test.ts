import assert from 'node:assert/strict'
import test from 'node:test'
import { createBuilderellaHeartbeat } from '../src/builderella-heartbeat.js'
import { allowedDashboardPath } from '../src/builderella-dashboard.js'

const installed = { mode: 'installed' as const, disabled: [] }
const local = { fleetId: 'flt_' + 'a'.repeat(32), port: 7420, fingerprint: 'b'.repeat(64) }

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
  assert.equal(allowedDashboardPath('GET', job + '/logs?cursor=0&tail=true'), true)
  assert.equal(allowedDashboardPath('POST', job + '/cancel'), true)
  assert.equal(allowedDashboardPath('GET', '/events?after=103'), true)
  for (const path of ['/jobs', '//elsewhere', '/jobs/../tokens', '/tokens?extra=true', '/worker', '/jobs/new']) {
    assert.equal(allowedDashboardPath('POST', path), false)
  }
  assert.equal(allowedDashboardPath('PUT', '/projects/%2e%2e'), false)
  assert.equal(allowedDashboardPath('GET', '/tokens'), false)
})
