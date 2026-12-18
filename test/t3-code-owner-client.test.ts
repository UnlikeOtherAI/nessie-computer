import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import type { T3LocalSnapshot } from '@nessie/executor-protocol'
import { mayOrganizeT3, sendT3OwnerCommand, t3OwnerCommandFailure, t3OwnerOrganizePayload,
  t3OwnerRevokeArgs } from '../src/t3-code-owner-client.js'
import { organizeLocalT3Thread } from '../src/t3-code-organize.js'

const environmentId = '40000000-0000-4000-8000-000000000002'
const command = { id: '40000000-0000-4000-8000-000000000003', environmentId, threadId: 'thread-1',
  expiresAt: '2035-01-01T00:00:00Z', input: { action: 'pin' } } as const
const row = { id: command.threadId, title: 'Checkout', running: false, updatedAt: '2026-12-18T00:00:00Z' }

test('creation requires both the issue and every possible revoke argv to be permitted', () => {
  const directory = process.platform === 'win32' ? 'C:\\test\\userdata' : '/test/userdata'
  assert.equal(mayOrganizeT3({ mode: 'allowlist', allowlist: ['t3 auth session issue *'], denylist: [] },
    directory), false)
  const allowlist = ['t3 auth session issue *', 't3 auth session revoke *']
  assert.equal(mayOrganizeT3({ mode: 'allowlist', allowlist, denylist: [] }, directory), true)
  assert.equal(mayOrganizeT3({ mode: 'allowlist', allowlist, denylist: ['t3 auth session revoke *'] },
    directory), false)
  const oneIdOnly = ['t3 auth session issue *', ['t3', ...t3OwnerRevokeArgs(directory, 'temporary-session'), '*'].join(' ')]
  assert.equal(mayOrganizeT3({ mode: 'allowlist', allowlist: oneIdOnly, denylist: [] }, directory), false)
  const denyId = ['t3', ...t3OwnerRevokeArgs(directory, 'specific-session')].join(' ')
  assert.equal(mayOrganizeT3({ mode: 'allowlist', allowlist, denylist: [denyId] }, directory), false)
})

test('loopback owner RPC binds the exact command and distinguishes refusal from a lost reply', async t => {
  const payload = t3OwnerOrganizePayload(command)
  const server = createServer()
  const received: unknown[] = []
  const replies = [
    { code: 'refused', reason: 'That change requires a new session.' },
    { code: 'unknown' },
    { code: 'access_too_low' },
    { code: 'success' },
    { code: 'lost' },
  ]
  server.on('upgrade', (req, socket) => {
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + key + '\r\n\r\n')
    socket.once('data', (frame: Buffer) => {
      const start = (frame[1]! & 127) === 126 ? 4 : 2
      const body = frame.subarray(start + 4).map((byte, index) => byte ^ frame[start + index % 4]!)
      received.push(JSON.parse(body.toString()))
      const reply = replies.shift()!
      if (reply.code === 'lost') { socket.destroy(); return }
      const dispatch = { _tag: 'OrchestrationV2DispatchCommandError', commandId: command.id, commandType: 'thread.pin',
        detail: reply.reason, ...(reply.code === 'unknown' ? { cause: { _tag: 'SqlError' } } : {}) }
      const exit = reply.code === 'success' ? { _tag: 'Success', value: { sequence: 5 } }
        : { _tag: 'Failure', cause: [{ _tag: 'Fail', error: reply.code === 'access_too_low'
          ? { _tag: 'EnvironmentAuthorizationError' } : dispatch }] }
      const text = Buffer.from(JSON.stringify({ _tag: 'Exit', requestId: '1', exit }))
      socket.write(text.length < 126 ? Buffer.from([129, text.length])
        : Buffer.from([129, 126, text.length >> 8, text.length & 255]))
      socket.write(text)
      socket.once('data', () => socket.end())
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = new URL('ws://127.0.0.1:' + address.port + '/ws')
  const run = () => sendT3OwnerCommand(url, payload, () => true)
  assert.deepEqual(await run(), { code: 'refused', reason: 'That change requires a new session.' })
  assert.deepEqual(await run(), { code: 'unknown' })
  assert.equal(await run(), 'access_too_low')
  assert.equal(await run(), 'applied')
  assert.equal(await run(), 'unknown')
  assert.deepEqual(received, Array.from({ length: 5 }, () =>
    ({ _tag: 'Request', id: '1', tag: 'orchestration.dispatchCommand', payload, headers: [] })))
})

test('the owner classifies state and policy changes without depending on the refusal sentence', async () => {
  const sample: T3LocalSnapshot = { environmentId, more: false, rows: [row], supportsGroups: true }
  const group = { ...command, input: { action: 'create_group', name: 'Checkout' } } as const
  const snooze = { ...command, input: { action: 'snooze', snoozedUntil: command.expiresAt } } as const
  const check = async (args: typeof group | typeof snooze | typeof command, after: typeof sample) => {
    const snapshots = [sample, after]
    return organizeLocalT3Thread(args, {
      read: async () => snapshots.shift(), dispatch: async () => ({ code: 'refused', reason: 'Reason from T3' }),
    })
  }
  const disabled = await check(group, { ...sample, supportsGroups: false, groupsAvailability: 'disabled' })
  assert.deepEqual(disabled, { ok: false, code: 'groups_disabled', row })
  assert.deepEqual(await check(command, { ...sample, rows: [] }), { ok: false, code: 'gone' })
  const approval = { ...row, status: 'approval' as const }
  assert.deepEqual(await check(snooze, { ...sample, rows: [approval] }), { ok: false, code: 'approval', row: approval })
  const archived = { ...row, archived: true }
  assert.deepEqual(await check(command, { ...sample, rows: [archived] }), { ok: false, code: 'archived', row: archived })
  const beforeGroup = { id: 'checkout', name: 'Checkout', icon: { kind: 'monogram', text: 'A', color: 'blue' } } as const
  const changed = { ...row, group: { ...beforeGroup, icon: { ...beforeGroup.icon, text: 'B' } } }
  const reads = [{ ...sample, rows: [{ ...row, group: beforeGroup }] }, { ...sample, rows: [changed] }]
  const result = await organizeLocalT3Thread(group, { read: async () => reads.shift(),
    dispatch: async () => ({ code: 'refused', reason: 'Reason from T3' }) })
  assert.deepEqual(result, { ok: false, code: 'group_changed', row: changed })
})

test('owner RPC fault classification checks name in addition to _tag', () => {
  const payload = t3OwnerOrganizePayload(command)
  assert.equal(t3OwnerCommandFailure({ name: 'EnvironmentAuthorizationError' }, payload), 'access_too_low')
  assert.equal(t3OwnerCommandFailure({
    name: 'OrchestrationV2DispatchCommandError', commandId: payload.commandId, commandType: payload.type,
    cause: { name: 'ProjectionStoreThreadNotFoundError' },
  }, payload), 'gone')
  assert.deepEqual(t3OwnerCommandFailure({
    name: 'OrchestrationV2DispatchCommandError', commandId: payload.commandId, commandType: payload.type,
    cause: { name: 'SqlError' },
  }, payload), { code: 'unknown' })
})
