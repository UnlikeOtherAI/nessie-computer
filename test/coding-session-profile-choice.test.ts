import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { ExecutorSubscription } from '@nessie/executor-protocol'
import { highestComparableAllowance } from '../src/coding-session/connection-allowance.js'
import { createCodingHarness, SCRIPTED_AGENT } from './coding-session-harness.js'

test('remaining allowance requires current, comparable provider windows across every eligible route', () => {
  const now = Date.now()
  const reading = (session: number, weekly: number): ExecutorSubscription => ({
    provider: 'codex', status: 'ready', plan: 'pro', checkedAt: new Date(now).toISOString(), account: null,
    windows: [{ id: 'codex:primary', kind: 'session', durationMinutes: 300, remainingPercent: session,
      resetsAt: new Date(now + 60_000).toISOString() }, { id: 'codex:secondary', kind: 'weekly', durationMinutes: 10080,
      remainingPercent: weekly, resetsAt: new Date(now + 86_400_000).toISOString() }],
  })
  const low = reading(20, 30)
  const high = reading(80, 70)
  assert.equal(highestComparableAllowance([low, high], now), 1)
  assert.equal(highestComparableAllowance([high, high], now), 0)
  assert.equal(highestComparableAllowance([low], now), undefined)
  for (const rival of [undefined, reading(19, 90), { ...high, plan: 'other' },
    { ...high, checkedAt: new Date(now - 60_000).toISOString() }, { ...high, windows: high.windows.slice(1) },
    { ...high, windows: high.windows.map(window => ({ ...window, durationMinutes: 100 })) },
    { ...high, windows: high.windows.map(window => ({ ...window, resetsAt: new Date(now - 1).toISOString() })) }]) {
    assert.equal(highestComparableAllowance([low, rival], now), undefined)
  }
})

test('a managed start ranks eligible profiles on the computer and keeps its connection for a follow-up', {
  timeout: 150_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'nessie-profile-choice-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const entry = join(root, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
  await mkdir(dirname(entry), { recursive: true })
  await writeFile(entry, `void import(${JSON.stringify(pathToFileURL(SCRIPTED_AGENT).href)})\n`)
  const providers = ['fixture-first', 'fixture-second', 'fixture-other']
  const profiles = providers.map(name => join(root, name))
  const setUsage = async (index: number, used: number | null, name = providers[index]) => {
    await mkdir(profiles[index]!, { recursive: true })
    await writeFile(join(profiles[index]!, 'fixture.json'), JSON.stringify({
      name, used, model: index === 2 ? 'different-model' : 'role-model',
    }))
  }
  await Promise.all([setUsage(0, 80), setUsage(1, 20), setUsage(2, 0)])
  const harness = await createCodingHarness({ reviewedDigest: true,
    codingSessions: { agents: { codex: {
      command: [process.execPath, entry], discoverModels: true, accountProfiles: profiles,
    } } },
    agentEnv: { inheritUserSession: false, set: {
      NESSIE_SCRIPTED_PROFILES: '1', OPENAI_API_KEY: '', CODEX_API_KEY: '',
    } } })
  try {
    const supplied = await harness.call('session_start', { agent: 'codex', root: 'work', model: 'role-model',
      accountProfile: 'ungranted', prompt: 'Trying to name a connection' })
    assert.equal(supplied.ok, false)
    const listed = await harness.call('session_list', {})
    assert.match(JSON.stringify(listed.body), /role-model/u)
    assert.match(JSON.stringify(listed.body), /different-model/u)
    const start = await harness.call('session_start', { agent: 'codex', root: 'work', model: 'role-model',
      effort: 'high', prompt: 'First message' })
    assert.equal(start.ok, true, JSON.stringify(start))
    assert.equal(start.body.connectionSelection, 'highest_comparable')
    const sessionId = String(start.body.sessionId)
    const first = await harness.waitForStatus(sessionId, body => body.status === 'waiting_for_input')
    assert.equal(first.resolvedModel, 'role-model-resolved')
    await Promise.all([setUsage(0, 1), setUsage(1, 99)])
    assert.equal((await harness.call('session_send', { sessionId, message: 'Follow-up' })).ok, true)
    const second = await harness.waitForStatus(sessionId, body =>
      body.status === 'waiting_for_input' && body.turn === 2)
    assert.equal(second.resolvedModel, 'role-model-resolved')
    const connections = (await harness.agents()).filter(row => row.event === 'profile-thread')
    assert.deepEqual(connections.map(row => row.name), ['fixture-second'])
    const one = await harness.call('session_start', { agent: 'codex', root: 'work', model: 'different-model',
      effort: 'high', prompt: 'A role offered by only one route' })
    assert.equal(one.body.connectionSelection, 'only_eligible')
    await setUsage(0, null)
    const uncertain = await harness.call('session_start', { agent: 'codex', root: 'work', model: 'role-model',
      effort: 'high', prompt: 'A comparison has incomplete readings' })
    assert.equal(uncertain.body.connectionSelection, 'unknown')
    await setUsage(1, 10, 'reconnected-login')
    const rejected = await harness.call('session_send', { sessionId, message: 'Do not forward to another login' })
    assert.equal(rejected.ok, true)
    const stopped = await harness.waitForStatus(sessionId, body => body.reason === 'agent_connection_changed')
    assert.equal(stopped.turn, 2)
    assert.doesNotMatch(harness.outputs.join('\n'), /fixture-(?:first|second|other)|remainingPercent|@example\.test/u)
  } finally { await harness.cleanup() }
})
