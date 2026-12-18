import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createCodingBridge } from '../src/coding-session/managed-bridge.js'
import { loadCodingSessionsConfig } from '../src/coding-session/config.js'
import { codingSessionPaths, ensurePrivateDir } from '../src/coding-session/session-files.js'
import { hostRequests, listRequests, writeRequest } from '../src/coding-session/session-requests.js'

const OWNER = `sha256:${'a'.repeat(64)}`

test('system close fences expired non-isolated starts and coalesces duplicate closes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'close-recovery-'))
  try {
    const paths = codingSessionPaths(dir, randomUUID())
    await mkdir(paths.inbox, { recursive: true })
    const expired = new Date(Date.now() - 60_000).toISOString()
    await writeRequest(paths, {
      id: randomUUID(),
      kind: 'start',
      text: '',
      at: expired,
      sessionAuthority: {
        version: 1,
        executorId: randomUUID(),
        originalOwnerGeneration: randomUUID(),
        ownerKey: OWNER,
        commandId: randomUUID(),
        operation: 'session_start',
        purpose: 'control',
        issuedAt: expired,
        expiresAt: expired,
        connectionEpoch: '1',
        authorizationRevision: 1,
        filter: {},
        admissions: [],
      },
    })
    const firstClose = `close-all-daemon-${randomUUID()}`
    await writeRequest(paths, { id: firstClose, kind: 'close', reason: 'access_revoked', at: new Date(Date.now() - 5_000).toISOString() })
    for (let i = 0; i < 5; i += 1) {
      await writeRequest(paths, { id: `close-all-daemon-${randomUUID()}`, kind: 'close', reason: 'access_revoked', at: new Date().toISOString() })
    }
    const batch = await hostRequests(paths, false)
    assert.deepEqual(batch.map((request) => [request.id, request.kind, request.reason]), [[firstClose, 'close', 'access_revoked']])
    const remaining = await listRequests(paths)
    assert.equal(remaining.length, 1)
    assert.equal(remaining[0]!.id, firstClose)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('owner close fences an already-expired start request on a non-isolated session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'close-expired-'))
  try {
    const paths = codingSessionPaths(dir, randomUUID())
    await mkdir(paths.inbox, { recursive: true })
    const expired = new Date(Date.now() - 60_000).toISOString()
    await writeRequest(paths, {
      id: randomUUID(),
      kind: 'start',
      text: '',
      at: expired,
      sessionAuthority: { expiresAt: expired },
    })
    const closeId = randomUUID()
    await writeRequest(paths, { id: closeId, kind: 'close', at: new Date().toISOString() })
    const batch = await hostRequests(paths, false)
    assert.deepEqual(batch.map((request) => request.id), [closeId])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('repeated session_close_all retries do not accumulate duplicate inbox files', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'close-dedupe-'))
  const entry = process.argv[1]
  try {
    const configPath = join(stateDir, 'coding-sessions.json')
    await writeFile(configPath, JSON.stringify({ codingSessions: { roots: [], agents: {} } }))
    const loaded = await loadCodingSessionsConfig(configPath)
    const sessionId = randomUUID()
    const paths = codingSessionPaths(loaded.stateDir, sessionId)
    await ensurePrivateDir(paths.dir)
    await ensurePrivateDir(paths.inbox)
    await writeFile(paths.meta, JSON.stringify({
      version: 1, sessionId, ownerKey: OWNER, agent: 'terminal', rootName: 'terminal',
      path: '.', title: 'stuck', createdAt: new Date().toISOString(),
    }))
    await writeFile(paths.state, JSON.stringify({
      version: 1, status: 'starting', updatedAt: new Date().toISOString(),
      turn: 0, permissionDenials: [], eventsGeneration: 0, lastSeq: 0, queued: 0,
    }))
    // Pretend a host was already started recently so ensureCodingSessionHost returns 'starting'.
    await writeFile(paths.spawnMarker, JSON.stringify({ at: Date.now(), attempts: 1 }))
    process.argv[1] = join(process.cwd(), 'src', 'index.ts')
    const bridge = await createCodingBridge(loaded)
    for (let i = 0; i < 4; i += 1) {
      const answer = await bridge.call('session_close_all', { ownerKey: OWNER, reason: 'access_revoked' }, {
        daemonControl: true, commandId: `daemon-${randomUUID()}`,
      })
      assert.equal(answer.closing, 1)
    }
    const files = (await readdir(paths.inbox)).filter((name) => name.endsWith('.json'))
    assert.deepEqual(files, ['close-all-access_revoked.json'])
  } finally {
    process.argv[1] = entry
    await rm(stateDir, { recursive: true, force: true })
  }
})
