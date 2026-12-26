import { verifyInferenceTestState } from './fixtures/local-inference-security.js'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { ORPHANED_TURN_GRACE_MS, LocalInferenceCoordinator } from '../src/local-inference-coordinator.js'

const fixture = async (t: test.TestContext) => {
  const directory = await mkdtemp(join(tmpdir(), 'nessie-inference-coordinator-'))
  t.after(async () => { await rm(directory, { recursive: true, force: true }) })
  // This test exercises admission, not the separately tested Windows DACL helper.
  const security = process.platform === 'win32' ? { helper: verifyInferenceTestState } : {}
  const desktop = await LocalInferenceCoordinator.open({ directory, security })
  const executor = await LocalInferenceCoordinator.open({ directory, security })
  return { desktop, executor, directory, security }
}

test('a restarted transport reuses only its never-started poll token across OS processes', async (t) => {
  const { desktop, directory, security } = await fixture(t)
  const hostId = randomUUID()
  const child = fileURLToPath(new URL('./fixtures/local-inference-coordinator-child.mjs', import.meta.url))
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', child, directory, hostId])
  const reservation = JSON.parse(stdout) as { publicKey: string; requestId: string }
  assert.equal(reservation.publicKey, desktop.identity.publicKey)
  const waitingHost = randomUUID()
  assert.equal(await desktop.acquire(waitingHost), null)
  const restarted = await LocalInferenceCoordinator.open({ directory, security })
  const recovered = await restarted.acquire(hostId)
  assert.equal(recovered?.requestId, reservation.requestId)
  await recovered?.releaseIdle()
  assert.ok(await desktop.acquire(waitingHost), 'The waiting host can poll after the original token is reconciled.')
})

test('two OS processes racing first enrollment publish one key and admit only one poll', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'nessie-inference-process-race-'))
  t.after(async () => { await rm(directory, { recursive: true, force: true }) })
  const child = fileURLToPath(new URL('./fixtures/local-inference-coordinator-child.mjs', import.meta.url))
  const contenders = await Promise.all([randomUUID(), randomUUID()].map(async (hostId) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', child, directory, hostId])
    return JSON.parse(stdout) as { publicKey: string; requestId: string | null }
  }))
  assert.equal(contenders[0]?.publicKey, contenders[1]?.publicKey)
  assert.equal(contenders.filter((contender) => contender.requestId !== null).length, 1)
})

test('Desktop and executor share one key and one slot across all models', async (t) => {
  const { desktop, executor } = await fixture(t)
  assert.deepEqual(desktop.identity, executor.identity)
  const contenders = await Promise.all([desktop.acquire(), executor.acquire()])
  assert.equal(contenders.filter(Boolean).length, 1)
  await contenders.find((slot) => slot !== null)!.releaseIdle()
  assert.ok(await executor.acquire())
})

test('pause persists across restart; unacknowledged resume never admits work', async (t) => {
  const { desktop, directory, security } = await fixture(t)
  await desktop.pause()
  const restarted = await LocalInferenceCoordinator.open({ directory, security })
  assert.equal((await restarted.control()).paused, true)
  assert.equal(await restarted.acquire(), null)
  await restarted.resume()
  assert.equal(await restarted.acquire(), null)
  await restarted.syncControl({ resourceId: randomUUID(), capacity: 1, controlRevision: 2, paused: false, healthReason: null }, 'resume')
  assert.ok(await restarted.acquire())
})

test('uncertain termination remains occupied until explicit confirmation and acknowledgement', async (t) => {
  const { desktop, executor } = await fixture(t)
  const lease = await desktop.acquire()
  assert.ok(lease)
  const identity = { admissionId: randomUUID(), attemptId: randomUUID(), fence: randomUUID(), resourceId: randomUUID() }
  await lease.bind(identity)
  await lease.finish(false)
  assert.equal(await executor.healthReason(), 'termination_uncertain')
  await executor.flushTerminations(async (termination) => { assert.equal(termination.confirmed, false) })
  assert.equal(await executor.acquire(), null)
  await executor.confirmStopped()
  await assert.rejects(executor.flushTerminations(async () => { throw new Error('offline') }), /offline/)
  assert.equal(await executor.acquire(), null)
  await executor.flushTerminations(async (termination) => {
    assert.deepEqual(termination, { ...identity, confirmed: true })
  })
  assert.ok(await executor.acquire())
})

const bound = () => ({
  admissionId: randomUUID(), attemptId: randomUUID(), fence: randomUUID(), resourceId: randomUUID(),
})

test('a CLI engine turn that was cancelled frees its slot, because its process has exited', async (t) => {
  const { directory, security } = await fixture(t)
  const pool = await LocalInferenceCoordinator.open({ directory, security, childProcesses: true })
  const lease = await pool.acquire()
  assert.ok(lease)
  const identity = bound()
  await lease.bind(identity)
  await lease.finish(false)
  assert.equal(await pool.healthReason(), null)
  await pool.flushTerminations(async (termination) => {
    assert.deepEqual(termination, { ...identity, confirmed: true })
  })
  assert.ok(await pool.acquire(), 'The next turn starts without anybody confirming the last one.')
})

test('a CLI engine pool closed by an earlier cancelled turn opens again with the daemon', async (t) => {
  const { desktop, directory, security } = await fixture(t)
  const lease = await desktop.acquire()
  assert.ok(lease)
  const identity = bound()
  await lease.bind(identity)
  await lease.finish(false)
  assert.equal(await desktop.healthReason(), 'termination_uncertain')
  const restarted = await LocalInferenceCoordinator.open({ directory, security, childProcesses: true })
  assert.equal(await restarted.acquire(), null, 'The old turn is reported first.')
  assert.equal(await restarted.healthReason(), null)
  await restarted.flushTerminations(async (termination) => {
    assert.deepEqual(termination, { ...identity, confirmed: true })
  })
  assert.ok(await restarted.acquire())
})

test('a CLI engine turn is over once its daemon died and its guard had time to end it', async (t) => {
  const { desktop, directory, security } = await fixture(t)
  const lease = await desktop.acquire()
  assert.ok(lease)
  await lease.bind(bound())
  let now = Date.now()
  const pool = await LocalInferenceCoordinator.open({ directory, security, childProcesses: true, now: () => now })
  const sent: boolean[] = []
  const poll = async (after = 0) => {
    now += after
    assert.equal(await pool.acquire(), null)
    await pool.flushTerminations(async (termination) => { sent.push(termination.confirmed) })
  }
  await poll()
  await poll(ORPHANED_TURN_GRACE_MS)
  assert.deepEqual(sent, [], 'The running turn of a daemon that lives is left alone.')
  const gone = await promisify(execFile)(process.execPath, ['-p', 'process.pid'])
  const slot = join(directory, 'slot-0.json')
  const stored = JSON.parse(await readFile(slot, 'utf8')) as Record<string, unknown>
  await writeFile(slot, JSON.stringify({ ...stored, pid: Number(gone.stdout) }), { mode: 0o600 })
  await poll()
  await poll(ORPHANED_TURN_GRACE_MS - 1)
  assert.deepEqual(sent, [], 'The turn may still be ending.')
  assert.equal(await pool.healthReason(), 'termination_uncertain')
  await poll(1)
  assert.deepEqual(sent, [true])
  assert.ok(await pool.acquire())
})

test('confirmed completion can be acknowledged by another transport without another model call', async (t) => {
  const { desktop, executor } = await fixture(t)
  const lease = await desktop.acquire()
  assert.ok(lease)
  await lease.bind({
    admissionId: randomUUID(), attemptId: randomUUID(), fence: randomUUID(), resourceId: randomUUID(),
  })
  await lease.finish(true)
  assert.equal(await executor.acquire(), null)
  let confirmations = 0
  await executor.flushTerminations(async () => { confirmations += 1 })
  await desktop.flushTerminations(async () => { confirmations += 1 })
  assert.equal(confirmations, 1)
  assert.ok(await executor.acquire())
})

test('lowering capacity drains occupied slots rather than starting work in an empty index', async (t) => {
  const { desktop, executor } = await fixture(t)
  const resourceId = randomUUID()
  await desktop.syncControl({ resourceId, capacity: 2, controlRevision: 1, paused: false, healthReason: null })
  const first = await desktop.acquire()
  const second = await executor.acquire()
  assert.ok(first); assert.ok(second)
  await desktop.syncControl({ resourceId, capacity: 1, controlRevision: 2, paused: false, healthReason: null })
  await first.releaseIdle()
  assert.equal(await executor.acquire(), null)
  await second.releaseIdle()
  assert.ok(await desktop.acquire())
})
