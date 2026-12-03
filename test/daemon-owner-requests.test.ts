import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createCodingSessionConnection } from '../src/coding-session-connection.js'
import { ownerRequestsLeaseIsLive, readOwnerRequestsLease } from '../src/coding-session/owner-requests-lease.js'
import { codingSessionsServer } from '../src/coding-sessions-policy.js'
import { newLocalCommandPolicy } from '../src/command-policy.js'
import { heartbeatExecutor } from '../src/daemon-connection.js'
import { createDaemonLiveState } from '../src/daemon-live-state.js'
import { beginCodingSessionHeartbeat } from '../src/daemon-session-heartbeat.js'
import { createDaemonToolbox } from '../src/daemon-tools.js'
import { existingAuthorityIsLive } from '../src/existing-session/authority.js'
import { createOwnerRequestsGate } from '../src/owner-requests-gate.js'
import type { ExecutorLocalState } from '../src/state-store.js'
import { waitUntil } from './coding-session-harness.js'

test('the daemon retires late heartbeats and withdraws both replaced bridge leases before refresh returns', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'nessie-daemon-lease-'))
  const original = join(scratch, 'original')
  const moved = join(scratch, 'moved')
  await Promise.all([mkdir(original), mkdir(moved)])
  const runtime = { entry: fileURLToPath(new URL('./fixtures/scripted-mcp-server.mjs', import.meta.url)),
    execPath: process.execPath, execArgv: [], packaged: false }
  const key = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
  const executorId = randomUUID()
  const digest = 'sha256:' + '1'.repeat(64)
  const state = (directory?: string, maxSessions = 1, connectionEpoch = '4'): ExecutorLocalState => {
    const servers = directory ? [codingSessionsServer(join(directory, 'coding-sessions.json'), digest, runtime)] : []
    return { apiBaseUrl: 'https://nessie.example.test', executorId, machinePrivateKey: key, machinePublicKey: 'fixture',
      connectionEpoch, mcpServers: servers, workspaceFolders: [], descriptor: {
        limits: { maxSessions, maxCommandRuntimeSeconds: 30, maxResultBytes: 65_536 },
        mcpServers: servers.map(s => s.name), operationKeys: ['mcp.call'], profiles: ['workspace_sandbox'], revision: 3,
        ...(directory ? { codingSessions: { serverName: 'coding-sessions', agents: ['claude'],
          permissionMode: { claude: 'default' }, allowedToolCount: 0, environmentNames: [], rootNames: ['work'],
          configDigest: digest, ownerAnswers: true, existingSessions: true } } : {}),
      } }
  }
  const live = createDaemonLiveState(state(original))
  const gate = createOwnerRequestsGate(() => live.current.connectionEpoch)
  const tools = createDaemonToolbox({ live, commandRules: newLocalCommandPolicy, ownerRequestsGate: gate,
    runtime, quiesce: async () => undefined })
  const capture = () => beginCodingSessionHeartbeat(tools, live)
  const owners = (directory: string) => ownerRequestsLeaseIsLive(join(directory, 'coding-sessions'))
  const old = tools.current.codingBridge
  const cleanup = Promise.withResolvers<void>()
  const response = Promise.withResolvers<void>()
  try {
    gate.ready('4')
    await old.ownerRequestsChanged()
    const attempt = capture()
    const late = heartbeatExecutor(attempt.state, undefined, attempt.accepted, undefined, {
      heartbeat: async () => {
        await response.promise
        return { status: 'online', connectionEpoch: '4', existingSessionsAllowed: true }
      },
    })
    assert.equal(await owners(original), true)
    const failure = capture().failed(new Error('offline'), () => cleanup.promise)
    await waitUntil(async () => await owners(original) ? undefined : true, 5_000, 'withdrawal during blocked cleanup')

    live.set(state(original, 2))
    assert.equal(await tools.refresh(), true)
    await tools.current.codingBridge.ownerRequestsChanged()
    response.resolve()
    await late
    await old.connectionHealthy(true)
    assert.equal(await owners(original), false, 'neither a fresh toolbox nor a retired callback restores the failed epoch')
    assert.equal(await existingAuthorityIsLive(original), false)
    cleanup.resolve()
    await failure
    await capture().accepted(true)
    assert.equal(await owners(original), true, 'an accepted current heartbeat recovers the same epoch')
    assert.equal(await existingAuthorityIsLive(original), true)

    const beforeEpoch = capture()
    live.set(state(original, 2, '5'))
    await tools.current.codingBridge.ownerRequestsChanged()
    await beforeEpoch.accepted(true)
    assert.equal(await owners(original), false)
    gate.ready('5')
    await tools.current.codingBridge.ownerRequestsChanged()
    assert.equal(await owners(original), true)

    const beforeMove = capture()
    live.set(state(moved, 2, '5'))
    await tools.refresh()
    await beforeMove.accepted(true)
    assert.equal((await readOwnerRequestsLease(join(original, 'coding-sessions')))?.revoked, true)
    assert.equal(await existingAuthorityIsLive(original), false)
    assert.equal(await owners(moved), true)
    const beforeRemoval = capture()
    live.set(state(undefined, 2, '5'))
    await tools.refresh()
    await beforeRemoval.accepted(true)
    assert.equal((await readOwnerRequestsLease(join(moved, 'coding-sessions')))?.revoked, true)
  } finally {
    cleanup.resolve()
    response.resolve()
    await tools.stopConnection()
    tools.current.localMcp.stop()
    await tools.current.mcpSessions.stopAll()
    await rm(scratch, { recursive: true, force: true })
  }
})

test('a failed permanent withdrawal is committed before the same directory can be granted again', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nessie-lease-retry-'))
  const stateDir = join(directory, 'coding-sessions')
  const file = join(stateDir, 'owner-requests.json')
  const errors: string[] = []
  const connection = createCodingSessionConnection({ readsRequests: () => true, log: message => errors.push(message) })
  const bind = (ownerAnswers: boolean) => connection.bind({
    directory, digest: 'review', ownerAnswers, existingSessions: false,
  }, async () => undefined)
  try {
    await bind(true).connectionHealthy()
    assert.equal((await readOwnerRequestsLease(stateDir))?.withdrawal, undefined)
    await rename(file, file + '.saved')
    await mkdir(file)
    bind(false)
    await connection.settled()
    assert.ok(errors.length > 0, 'the withdrawal could not be committed')
    await rmdir(file)
    await rename(file + '.saved', file)
    await bind(true).connectionHealthy()
    assert.ok((await readOwnerRequestsLease(stateDir))?.withdrawal, 'the earlier waiters remain revoked')
    assert.equal(await ownerRequestsLeaseIsLive(stateDir), true)
  } finally {
    await connection.stop()
    await rm(directory, { recursive: true, force: true })
  }
})
