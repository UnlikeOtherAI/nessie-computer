import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs, { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { EXISTING_CODING_SESSION_OWNER_KEY, ExecutorCodingSessionSummarySchema,
  ExecutorSessionInventoryPageSchema } from '@nessie/executor-protocol'

import {
  CODING_SESSIONS_CONFIG_DIGEST_ENV,
  codingSessionsConfigDigest,
  loadCodingSessionsConfig,
  normalizeCodingSessionsConfig,
} from '../src/coding-session/config.js'
import { initialCodingSessionState } from '../src/coding-session/types.js'
import { createCodingBridge } from '../src/coding-session/bridge.js'
import { codingSessionPaths, writeJsonAtomic } from '../src/coding-session/session-files.js'
import { acquireHostLock } from '../src/coding-session/session-lock.js'
import { removeRequest, writeRequest } from '../src/coding-session/session-requests.js'
import { ExistingSessions } from '../src/existing-session/manager.js'
import { createCodingSessionsDaemon } from '../src/coding-sessions-daemon.js'
import { newLocalCommandPolicy } from '../src/command-policy.js'
import { codingSessionsFacts } from '../src/coding-sessions-policy.js'
import { createCodingHarness, waitUntil, type CodingHarness } from './coding-session-harness.js'

/**
 * The daemon's teardown and report against a real bridge: a heartbeat's
 * `codingSessionClose` for one owner closes that owner's sessions and leaves
 * everyone else's running, a close naming one session closes only it, and the
 * report lists open sessions by title and owner with nothing they said.
 */

const OWNER_A = `sha256:${'a'.repeat(64)}`
const OWNER_B = `sha256:${'b'.repeat(64)}`

const daemonFor = async (harness: CodingHarness) => {
  const config = normalizeCodingSessionsConfig(JSON.parse(await readFile(harness.configPath, 'utf8')))
  const digest = codingSessionsConfigDigest(config)
  return createCodingSessionsDaemon({
    executorId: '00000000-0000-4000-8000-000000000901',
    commandRules: newLocalCommandPolicy,
    facts: codingSessionsFacts(config, digest),
    // The harness started this same bridge; the daemon needs only its name and its reviewed digest.
    servers: [{
      name: 'coding-sessions',
      command: [process.execPath, 'index.ts', 'serve-coding-session-mcp', '--config', harness.configPath],
      env: { [CODING_SESSIONS_CONFIG_DIGEST_ENV]: digest },
    }],
    sessions: harness.manager,
  })
}

test('managed report and inventory distinguish complete empty scans from unreadable metadata and directory failures', async () => {
  const harness = await createCodingHarness({ reviewedDigest: true })
  try {
    const daemon = await daemonFor(harness)
    const check = async (complete: boolean, ids: string[]) => {
      const report = await daemon.report()
      assert.ok(report)
      assert.equal(report.complete, complete)
      assert.deepEqual(report.sessions.map(row => row.sessionId), ids)
      const page = await daemon.inventory()
      assert.ok(page)
      assert.equal(page.inventory.verifiedScanComplete, complete)
      assert.equal(page.inventory.complete, complete)
      assert.deepEqual(page.sessions.map(row => row.sessionId), ids)
    }
    await check(true, [])
    const directory = join(harness.stateDir, 'sessions')
    const good = randomUUID(), bad = randomUUID()
    await mkdir(join(directory, good))
    await writeFile(join(directory, good, 'meta.json'), JSON.stringify({
      version: 1, sessionId: good, ownerKey: OWNER_A, agent: 'claude', rootName: 'work',
      path: '.', title: 'Retained', createdAt: new Date().toISOString(),
    }))
    const initial = initialCodingSessionState(new Date().toISOString())
    await writeFile(join(directory, good, 'session.json'), JSON.stringify(initial))
    await mkdir(join(directory, bad))
    await check(false, [good])
    await writeFile(join(directory, bad, 'meta.json'), '{')
    await check(false, [good])
    await rename(directory, directory + '-saved')
    try {
      await writeFile(directory, 'not a directory')
      await check(false, [])
    } finally {
      await rm(directory, { force: true })
      await rename(directory + '-saved', directory)
    }
    await rm(join(directory, bad), { recursive: true })
    await check(true, [good])
  } finally {
    await harness.cleanup()
  }
})

test('a retired bridge keeps its managed scan start while native discovery and later pages finish', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nessie-inventory-order-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const config = join(directory, 'coding-sessions.json')
  await writeJsonAtomic(config, { codingSessions: { agents: {}, roots: [] } })
  const loaded = await loadCodingSessionsConfig(config)
  const entry = process.argv[1]!
  process.argv[1] = fileURLToPath(new URL('../src/index.ts', import.meta.url))
  const [retired, current] = await Promise.all([createCodingBridge(loaded), createCodingBridge(loaded)])
    .finally(() => { process.argv[1] = entry })
  const now = Date.now()
  const at = (offset: number) => new Date(now + offset).toISOString()
  const native = Array.from({ length: 33 }, () => ({ origin: 'external', ownerKey: EXISTING_CODING_SESSION_OWNER_KEY,
    sessionId: randomUUID(), agent: 'codex', status: 'working', title: 'Native', root: 'existing', updatedAt: at(0) }))
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let calls = 0
  t.mock.method(ExistingSessions.prototype, 'inventory', async () => {
    if (++calls === 1) {
      entered.resolve()
      await resume.promise
    }
    return native
  })
  t.mock.timers.enable({ apis: ['Date'], now })
  const control = { daemonControl: true }
  const oldPage = retired.call('session_inventory', {}, control)
  await entered.promise
  t.mock.timers.setTime(now + 1000)
  try {
    const report = await current.call('session_list_all', {}, control)
    assert.equal(report.scanStartedAt, at(1000))
    t.mock.timers.setTime(now + 2000)
  } finally {
    resume.resolve()
  }
  const first = ExecutorSessionInventoryPageSchema.parse(await oldPage)
  assert.equal(first.inventory.scanStartedAt, at(0))
  assert.equal(first.inventory.observedAt, at(2000))
  assert.ok(first.nextCursor)
  t.mock.timers.setTime(now + 3000)
  const rest = ExecutorSessionInventoryPageSchema.parse(await retired.call('session_inventory',
    { cursor: first.nextCursor }, control))
  assert.equal(rest.inventory.id, first.inventory.id)
  assert.equal(rest.inventory.observedAt, first.inventory.observedAt)
  assert.equal(rest.inventory.scanStartedAt, first.inventory.scanStartedAt)
  assert.equal(calls, 2)
})

test('update drain checks the entire managed registry independently of a saturated display page', async () => {
  const harness = await createCodingHarness({ reviewedDigest: true })
  try {
    const daemon = await daemonFor(harness)
    assert.equal(await daemon.isIdle(), true)
    const now = new Date().toISOString()
    const directory = join(harness.stateDir, 'sessions')
    const ids = Array.from({ length: 33 }, () => randomUUID())
    const state = { ...initialCodingSessionState(now), status: 'failed' }
    for (const id of ids) {
      const dir = join(directory, id)
      await mkdir(join(dir, 'inbox'), { recursive: true })
      await writeFile(join(dir, 'meta.json'), JSON.stringify({ version: 1, sessionId: id, ownerKey: OWNER_A,
        agent: 'terminal', rootName: 'terminal', path: '.', title: id, createdAt: now }))
      await writeFile(join(dir, 'session.json'), JSON.stringify(state))
    }
    assert.equal((await daemon.report())?.complete, false)
    assert.equal(await daemon.isIdle(), true, 'terminal outcomes can outnumber the display limit')
    const live = join(directory, ids[32]!, 'session.json')
    await writeFile(live, JSON.stringify({ ...state, status: 'waiting_for_input' }))
    assert.equal(await daemon.isIdle(), false, 'an open managed terminal still blocks an update')
    await writeFile(live, '{"status":"closed"}')
    assert.equal(await daemon.isIdle(), false, 'unknown managed work blocks an update')
    // The fixture did not launch a host for these rows.
    await Promise.all(ids.map(id => rm(join(directory, id), { recursive: true })))
  } finally {
    await harness.cleanup()
  }
})

test('update drain ignores a full external page and sees a retained host consume a resume', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nessie-update-drain-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const config = join(directory, 'coding-sessions.json')
  await writeJsonAtomic(config, { codingSessions: { agents: {}, roots: [] } })
  const loaded = await loadCodingSessionsConfig(config)
  const entry = process.argv[1]!
  process.argv[1] = fileURLToPath(new URL('../src/index.ts', import.meta.url))
  const bridge = await createCodingBridge(loaded).finally(() => { process.argv[1] = entry })
  const now = new Date().toISOString()
  const native = Array.from({ length: 33 }, () => ({ origin: 'external', ownerKey: EXISTING_CODING_SESSION_OWNER_KEY,
    sessionId: randomUUID(), agent: 'codex', status: 'working', title: 'Native', root: 'existing', updatedAt: now }))
  const discovery = t.mock.method(ExistingSessions.prototype, 'inventory', async () => native)
  const list = (args: Record<string, unknown>) => bridge.call('session_list_all', args, { daemonControl: true })
  const idle = async () => (await list({ managedOnly: true })).managedIdle
  const sample = await list({})
  assert.equal((sample.sessions as typeof native).length, 32)
  assert.ok((sample.sessions as typeof native).every(row => row.origin === 'external'))
  assert.equal(sample.verifiedScanComplete, false)
  assert.equal(await idle(), true)
  assert.equal(discovery.mock.callCount(), 1, 'drain needs only the managed registry')

  const id = randomUUID()
  const paths = codingSessionPaths(loaded.stateDir, id)
  await mkdir(paths.inbox, { recursive: true })
  await writeJsonAtomic(paths.meta, { version: 1, sessionId: id, ownerKey: OWNER_A, agent: 'claude',
    title: 'Resumable', rootName: 'work', path: '.', createdAt: now })
  const state = { ...initialCodingSessionState(now), sessionId: id, turn: 1, status: 'interrupted' }
  await writeJsonAtomic(paths.state, state)
  assert.ok(await acquireHostLock(paths.lock, loaded.digest))
  assert.equal(await idle(), true, 'a retained interrupted host has no work yet')
  const resume = randomUUID()
  await writeRequest(paths, { kind: 'send', id: resume, at: now, text: 'resume' })
  assert.equal(await idle(), false, 'the pending request prevents drain')
  const original = fs.readdir
  let consumed = false
  fs.readdir = (async (...args: Parameters<typeof original>) => {
    if (args[0] === paths.inbox && !consumed) {
      // host.ts handles a request, flushes its turn and only then removes the inbox entry.
      await writeJsonAtomic(paths.state, { ...state, status: 'working', turn: 2, turnStartedAt: now })
      await removeRequest(paths, resume)
      consumed = true
    }
    return original(...args)
  }) as typeof original
  syncBuiltinESMExports()
  try {
    assert.equal(await idle(), false, 'the empty inbox belongs to the new working turn')
    assert.equal(consumed, true)
  } finally {
    fs.readdir = original
    syncBuiltinESMExports()
  }
})

test('a heartbeat close ends one owner\'s sessions, or one session, and the report says what is open', {
  timeout: 180_000,
}, async () => {
  const harness = await createCodingHarness({ reviewedDigest: true })
  try {
    const daemon = await daemonFor(harness)
    const command = randomUUID()
    const start = async (owner: string, prompt: string, ticket = false) => {
      const started = await harness.call('session_start', { agent: 'claude', root: 'work', prompt },
        ticket ? { owner, command, localTicket: true } : { owner })
      const sessionId = started.body.sessionId as string
      await harness.waitForStatus(sessionId, (body) => body.status === 'waiting_for_input', owner)
      return sessionId
    }
    const a1 = await start(OWNER_A, 'Fix the flaky login test\nthen open a PR', true)
    const a2 = await start(OWNER_A, 'Upgrade the lint config')
    const b1 = await start(OWNER_B, 'Owner B work')

    const report = (await daemon.report())?.sessions
    assert.deepEqual(new Set(report?.map((session) => session.sessionId)), new Set([a1, a2, b1]))
    assert.equal(report?.find(row => row.sessionId === a1)?.localStartCommandId, command)
    assert.equal(report?.find(row => row.sessionId === a2)?.localStartCommandId, undefined)
    await rm(join(harness.stateDir, 'commands', `${command}.json`))
    assert.equal((await daemon.report())?.sessions.find(row => row.sessionId === a1)?.localStartCommandId, command)
    for (const session of report ?? []) {
      assert.equal(ExecutorCodingSessionSummarySchema.safeParse(session).success, true)
    }
    assert.deepEqual(report?.find((session) => session.sessionId === a1), {
      ...report?.find((session) => session.sessionId === a1),
      ownerKey: OWNER_A, title: 'Fix the flaky login test', agent: 'claude', root: 'work', status: 'waiting_for_input',
    })
    const listed = await harness.call('session_list_all', {}, { owner: OWNER_A })
    assert.equal(listed.code, 'coding_session_daemon_only', 'a model call cannot read every owner\'s sessions')

    await daemon.close([{ ownerKey: OWNER_A, sessionId: a2, reason: 'closed_by_person' }])
    await harness.waitForStatus(a2, (body) => body.status === 'closed', OWNER_A)
    const dir = join(harness.stateDir, 'sessions', a2)
    await waitUntil(async () => await stat(join(dir, 'host.lock')).then(() => undefined, () => true))
    const file = join(dir, 'session.json')
    const saved = await readFile(file, 'utf8')
    const closed = JSON.parse(saved)
    assert.equal(closed.sessionId, a2)
    const checkClosure = async (proven: boolean) => {
      const heartbeat = await daemon.report()
      assert.equal(heartbeat?.complete, proven)
      assert.equal(heartbeat?.sessions.some(row => row.sessionId === a2), false)
      const page = await daemon.inventory()
      assert.equal(page?.inventory.complete, proven)
      assert.equal(page?.sessions.find(row => row.sessionId === a2)?.status, proven ? 'closed' : undefined)
    }
    try {
      for (const invalid of [{ status: 'closed' }, { ...closed, sessionId: a1 },
        { ...closed, lastSeq: closed.lastSeq + 1 }, { ...closed, turnStartedAt: closed.updatedAt }]) {
        await writeFile(file, JSON.stringify(invalid))
        await checkClosure(false)
      }
      const { sessionId: _legacy, ...legacy } = closed
      await writeFile(file, JSON.stringify(legacy))
      await checkClosure(true)
    } finally {
      await writeFile(file, saved)
    }
    await checkClosure(true)
    assert.equal((await harness.call('session_status', { sessionId: a1 }, { owner: OWNER_A })).body.status, 'waiting_for_input')

    await daemon.close([{ ownerKey: OWNER_A, reason: 'lease_ended' }])
    await harness.waitForStatus(a1, (body) => body.status === 'closed', OWNER_A)
    const other = await harness.call('session_status', { sessionId: b1 }, { owner: OWNER_B })
    assert.equal(other.body.status, 'waiting_for_input', 'another owner\'s session keeps running')
    const after = await daemon.report()
    assert.deepEqual(after?.sessions.map((session) => session.sessionId), [b1], 'closed sessions leave the report')

    // A title the path rewrite lengthens past the report's limit is clipped, not dropped from the report.
    const titled = await harness.call('session_start', {
      agent: 'claude', root: 'work', prompt: 'titled', title: `${'x'.repeat(112)} /tmp/a`,
    }, { owner: OWNER_B })
    const titledId = titled.body.sessionId as string
    await harness.waitForStatus(titledId, (body) => body.status === 'waiting_for_input', OWNER_B)
    const entry = (await daemon.report())?.sessions.find((session) => session.sessionId === titledId)
    assert.ok(entry, 'still reported, so a person can still close it')
    assert.equal(entry.title.length, 120)
    assert.ok(entry.title.endsWith('…'))
  } finally {
    await harness.cleanup()
  }
})

test('the report states each session\'s turn, when its last turn ended and what it has cost', {
  timeout: 150_000,
}, async () => {
  const harness = await createCodingHarness({ reviewedDigest: true })
  try {
    const daemon = await daemonFor(harness)
    const reported = async (sessionId: string) => {
      const entry = (await daemon.report())?.sessions.find((session) => session.sessionId === sessionId)
      assert.ok(entry, 'the daemon kept the entry, so its schema accepts both fields')
      return entry
    }
    const startCommand = randomUUID()
    const started = await harness.call('session_start', {
      agent: 'claude', root: 'work', prompt: '#hold=first the first turn',
    }, { owner: OWNER_A, command: startCommand })
    const sessionId = started.body.sessionId as string
    await harness.waitForStatus(sessionId, (body) => body.status === 'working', OWNER_A)
    const working = await reported(sessionId)
    assert.equal(working.turn, 1)
    assert.equal(working.lastTurnEndedAt, null, 'the first turn is still running, and none has ended')
    assert.equal('totalCostUsd' in working, false, 'no turn has reported a cost yet, so none is stated')

    await harness.release('first')
    await harness.waitForStatus(sessionId, (body) => body.status === 'waiting_for_input', OWNER_A)
    const first = await reported(sessionId)
    assert.equal(first.turn, 1)
    assert.ok(first.lastTurnEndedAt && Date.parse(first.lastTurnEndedAt) >= Date.parse(working.updatedAt))
    // The same cumulative figure session_status answers, carried through the report unchanged.
    assert.equal(first.totalCostUsd, 0.01)
    const replayedStart = await harness.call('session_start', {
      agent: 'claude', root: 'work', prompt: '#hold=first the first turn',
    }, { owner: OWNER_A, command: startCommand })
    assert.deepEqual([replayedStart.body.replayed, replayedStart.body.totalCostUsd], [true, 0.01])

    // A second turn ends between two reads: the status is the same, and the turn says it moved.
    const sent = await harness.call('session_send', { sessionId, message: 'a second, quick turn' }, { owner: OWNER_A })
    assert.equal(sent.body.totalCostUsd, 0.01, 'the send answer states what the session had cost when it was sent')
    await harness.waitForStatus(sessionId, (body) => body.status === 'waiting_for_input' && body.turn === 2, OWNER_A)
    const second = await reported(sessionId)
    assert.equal(second.status, first.status)
    assert.equal(second.turn, 2)
    assert.ok(Date.parse(second.lastTurnEndedAt!) > Date.parse(first.lastTurnEndedAt))
    assert.equal(second.totalCostUsd, 0.02, 'the cost is the session\'s across its turns, not the last turn\'s')

    // Codex reports no cost, so neither its report entry nor its answers state one.
    const codex = await harness.call('session_start', {
      agent: 'codex', root: 'work', prompt: 'a codex turn',
    }, { owner: OWNER_A })
    const codexId = codex.body.sessionId as string
    await harness.waitForStatus(codexId, (body) => body.status === 'waiting_for_input', OWNER_A)
    assert.equal('totalCostUsd' in await reported(codexId), false)
    const codexSent = await harness.call('session_send', { sessionId: codexId, message: 'again' }, { owner: OWNER_A })
    assert.equal(codexSent.ok, true, JSON.stringify(codexSent.body))
    assert.equal('totalCostUsd' in codexSent.body, false)
  } finally {
    await harness.cleanup()
  }
})
