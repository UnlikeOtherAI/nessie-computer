import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { beforeEach, test } from 'node:test'

import { flushErrors, initializeExecutorErrorReporting } from '../src/error-reporting.js'
import { GuestVmControlClient } from '../src/guest-vm-control.js'
import { observeGuestChild } from '../src/guest-vm-faults.js'

const ready = Buffer.from('{"session":"ready","valid":true,"workspaceAttached":true}\n')
const frame = (body: object): Buffer => {
  const json = Buffer.from(JSON.stringify(body))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(json.length)
  return Buffer.concat([header, json])
}
const swiftFault = (code: string): Buffer => frame({ code, kind: 'fault', version: 1 })

const packets: unknown[] = []
initializeExecutorErrorReporting(
  { NESSIE_EXECUTOR_SENTRY_DSN: 'https://0123456789abcdef0123456789abcdef@sentry.example.test/123' },
  () => ({
    send: async (envelope) => {
      for (const [header, payload] of envelope[1]) {
        if (header.type === 'event') packets.push(payload)
      }
      return { statusCode: 200 }
    },
    flush: async () => true,
  }),
)

const setup = () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const control = new GuestVmControlClient(input, output)
  const child = new EventEmitter() as ChildProcess
  const lifecycle = observeGuestChild(child, 'macos_vm', control.drained)
  return { child, control, input, output, lifecycle, packets }
}

beforeEach(() => { packets.length = 0 })

for (const code of [
  'EXECUTOR_VM_UNSUPPORTED_HOST',
  'EXECUTOR_VM_UNSAFE_IMAGE',
  'EXECUTOR_VM_GUEST_HANDSHAKE_FAILED',
  'EXECUTOR_VM_CONFIGURATION_INVALID',
  'EXECUTOR_VM_STOPPED_WITH_ERROR',
  'EXECUTOR_VM_GUEST_SESSION_FAILED',
]) {
  test(`Swift startup refusal ${code} suppresses the generic child exit`, async () => {
    const { child, control, output, lifecycle, packets } = setup()
    child.emit('exit', 1, null)
    output.end(`{"code":"${code}","valid":false}\n`)
    await assert.rejects(control.waitForReady(100), new RegExp(code))
    await lifecycle.exited
    await flushErrors()
    assert.equal(packets.length, 1)
    assert.match(JSON.stringify(packets), new RegExp(code))
  })
}

for (const code of [
  'EXECUTOR_VM_STOPPED_WITH_ERROR',
  'EXECUTOR_VM_GUEST_SESSION_FAILED',
  'EXECUTOR_VM_GUEST_STOPPED_UNEXPECTEDLY',
  'EXECUTOR_VM_TEARDOWN_FAILED',
]) {
  test(`Swift terminal fault ${code} survives stdin failure and child exit`, async () => {
    const { child, control, input, output, lifecycle, packets } = setup()
    output.write(ready)
    await control.waitForReady(100)
    const pending = assert.rejects(control.inspectRuntime(), /unavailable/)
    input.emit('error', Object.assign(new Error('input closed'), { code: 'EPIPE' }))
    child.emit('exit', 1, null)
    const fault = swiftFault(code)
    output.write(fault.subarray(0, 2))
    output.end(fault.subarray(2))
    await pending
    await lifecycle.exited
    await flushErrors()
    assert.equal(packets.length, 1)
    assert.match(JSON.stringify(packets), new RegExp(code))
  })
}

test('the ready-line limit excludes coalesced binary frames', async () => {
  const { control, output, packets } = setup()
  output.end(Buffer.concat([ready, swiftFault('EXECUTOR_VM_STOPPED_WITH_ERROR'), Buffer.alloc(4_096)]))
  await control.waitForReady(100)
  await control.drained
  await flushErrors()
  assert.equal(packets.length, 1)
  assert.match(JSON.stringify(packets), /EXECUTOR_VM_STOPPED_WITH_ERROR/)
})

test('startup-only codes are invalid after ready', async () => {
  const { control, output, packets } = setup()
  output.end(Buffer.concat([ready, swiftFault('EXECUTOR_VM_UNSUPPORTED_HOST')]))
  await control.waitForReady(100)
  await control.drained
  await flushErrors()
  assert.equal(packets.length, 1)
  assert.match(JSON.stringify(packets), /invalid_framing/)
})

test('unexpected EOF with an incomplete frame reports invalid framing', async () => {
  const { child, control, output, lifecycle, packets } = setup()
  output.write(ready)
  await control.waitForReady(100)
  child.emit('exit', 1, null)
  output.end(swiftFault('EXECUTOR_VM_STOPPED_WITH_ERROR').subarray(0, 9))
  await lifecycle.exited
  await flushErrors()
  assert.equal(packets.length, 1)
  assert.match(JSON.stringify(packets), /invalid_framing/)
})

test('unexpected child exit after clean stdout drain has a generic fault', async () => {
  const { child, control, output, lifecycle, packets } = setup()
  output.end(ready)
  await control.waitForReady(100)
  child.emit('exit', 2, null)
  await lifecycle.exited
  await flushErrors()
  assert.equal(packets.length, 1)
  assert.match(JSON.stringify(packets), /unexpected_exit_status_2/)
})

test('an intentional stop can cut off an in-flight frame', async () => {
  const { control, output, packets } = setup()
  output.write(ready)
  await control.waitForReady(100)
  control.expectStop()
  output.end(swiftFault('EXECUTOR_VM_TEARDOWN_FAILED').subarray(0, 9))
  assert.equal(await control.drained, false)
  await flushErrors()
  assert.equal(packets.length, 0)
})
