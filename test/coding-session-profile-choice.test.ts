import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { ExecutorSubscription } from '@nessie/executor-protocol'
import { highestComparableAllowance } from '../src/coding-session/connection-allowance.js'
import { createCodingHarness, SCRIPTED_AGENT, waitUntil } from './coding-session-harness.js'
import { codexCodingPrincipal, codexProfileObservation } from '../src/coding-session/profile-identity.js'
import { hostCodingProfile } from '../src/coding-session/host-profile.js'
import { codingProfiles } from '../src/coding-session/profile-environment.js'
import { confirmedAllowanceChoice } from '../src/coding-session/profile-choice.js'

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

test('a comparison requires the same confirmed model and effective effort', () => {
  const config = { command: ['claude'], args: [], allowedTools: [], disallowedTools: [] }
  const alias = { id: 'default', displayName: 'Default', isDefault: true, selectable: true, defaultEffort: 'high',
    efforts: [{ level: 'high' }] } as const
  const row = { ...alias, efforts: [...alias.efforts], resolvedModel: 'model-v1' }
  const selected = { model: 'default', effort: 'high' } as const
  const bucket = confirmedAllowanceChoice('claude', config, selected, row)
  assert.ok(bucket)
  assert.notEqual(confirmedAllowanceChoice('claude', config, selected, { ...row, resolvedModel: 'model-v2' }), bucket)
  assert.equal(confirmedAllowanceChoice('claude', config, { model: 'default' }, row), undefined)
  assert.equal(confirmedAllowanceChoice('codex', config, { effort: 'high' }, row), undefined)
  assert.equal(confirmedAllowanceChoice('codex', config, selected, { ...row, resolvedModel: undefined }), undefined)
  assert.equal(confirmedAllowanceChoice('claude', { ...config, model: 'default', args: ['--effort', 'high'] }, {}, row), bucket)
})

test('Codex account identity survives missing quota and cannot take its authority from another workspace', () => {
  const account = { account: { type: 'chatgpt', email: 'owner@example.test' }, workspaceRouting: { chatgptAccountId: 'work' } }
  const reading: ExecutorSubscription = { provider: 'codex', status: 'ready', account: null, plan: 'pro',
    windows: [], checkedAt: new Date().toISOString() }
  const current = { accountId: 'work', ordinaryUsageAllowed: true, rateLimits: {} }
  const principal = codexCodingPrincipal(account)
  assert.ok(principal)
  for (const quota of [null, { ordinaryUsageAllowed: true }, { ...current, ordinaryUsageAllowed: null },
    { ...current, accountId: 'other', ordinaryUsageAllowed: false }]) {
    const observed = codexProfileObservation(account, quota, reading)
    assert.equal(observed.identity, principal)
    assert.equal(observed.reading.status, 'unavailable')
    assert.equal(observed.blocked, false)
  }
  for (const quota of [{ ...current, ordinaryUsageAllowed: false },
    { ...current, rateLimits: { rateLimitReachedType: 'workspace_owner_credits_depleted' } },
    { ...current, rateLimits: { spendControlReached: true } }]) {
    assert.equal(codexProfileObservation(account, quota, reading).blocked, true)
  }
  assert.ok(!codexProfileObservation({ account: account.account }, current, reading).identity)
})

test('enabling reviewed profiles preserves the observed original route or reports that owner recovery is required', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nessie-original-profile-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const first = join(root, 'first')
  const original = join(root, 'original')
  await Promise.all([mkdir(first), mkdir(original)])
  const env = { CODEX_HOME: original }
  const config = { command: ['codex'], args: [], allowedTools: [], disallowedTools: [] }
  let observed: { key: string; identity: string } | undefined
  const remember = (route: { key: string; identity: string }) => { observed = route }
  const before = await hostCodingProfile('codex', config, config.command, env, root, undefined, undefined, remember)
  before.observe?.('a'.repeat(64))
  const key = (await codingProfiles('codex', [original], env))[0]!.key
  assert.deepEqual(observed, { key, identity: 'a'.repeat(64) })
  const pool = { ...config, accountProfiles: [first, original] }
  const preserved = await hostCodingProfile('codex', pool, config.command, env, root, undefined, observed, remember)
  assert.equal(await realpath(preserved.env.CODEX_HOME!), await realpath(before.env.CODEX_HOME!))
  assert.equal(preserved.currentPrincipal, observed!.identity)
  await assert.rejects(hostCodingProfile('codex', pool, config.command, env, root, undefined, undefined, remember),
    { reason: 'agent_connection_recovery_required' })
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
  const setUsage = async (index: number, used: number | null, extra: Record<string, unknown> = {}) => {
    await mkdir(profiles[index]!, { recursive: true })
    await writeFile(join(profiles[index]!, 'fixture.json'), JSON.stringify({
      name: providers[index], used, model: index === 2 ? 'different-model' : 'role-model', ...extra,
    }))
  }
  await Promise.all([setUsage(0, 80), setUsage(1, 20), setUsage(2, 0)])
  const harness = await createCodingHarness({ reviewedDigest: true,
    codingSessions: { idleMinutes: 0.15, maxLiveSessionsPerOwner: 6, agents: { codex: {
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
    await Promise.all([setUsage(0, 1), setUsage(1, 99, { quotaError: true })])
    assert.equal((await harness.call('session_send', { sessionId, message: 'Follow-up' })).ok, true)
    const second = await harness.waitForStatus(sessionId, body =>
      body.status === 'waiting_for_input' && body.turn === 2)
    assert.equal(second.resolvedModel, 'role-model-resolved')
    const connections = (await harness.agents()).filter(row => row.event === 'profile-thread')
    assert.ok(connections.length && connections.every(row => row.name === 'fixture-second'))
    const prior = connections.at(-1)!
    await waitUntil(async () => (await harness.agents()).find(row => row.pid === prior.pid && row.event === 'exit'),
      45_000, 'the idle Codex process to exit')
    await setUsage(1, 99, { missingQuotaId: true })
    await harness.call('session_send', { sessionId, message: 'Resume with the same identity and no quota ID' })
    const resumed = await harness.waitForStatus(sessionId, body => body.status === 'waiting_for_input' && body.turn === 3)
    assert.equal(resumed.resolvedModel, 'role-model-resolved')
    assert.ok((await harness.agents()).some(row => row.event === 'profile-thread' && row.method === 'thread/resume'
      && row.name === 'fixture-second' && row.threadId === prior.threadId))
    await setUsage(2, 0, { quotaTimeout: true })
    const one = await harness.call('session_start', { agent: 'codex', root: 'work', model: 'different-model',
      effort: 'high', prompt: 'A role offered by only one route' })
    assert.equal(one.body.connectionSelection, 'only_eligible')
    await setUsage(2, 0)
    await setUsage(0, null)
    const uncertain = await harness.call('session_start', { agent: 'codex', root: 'work', model: 'role-model',
      effort: 'high', prompt: 'A comparison has incomplete readings' })
    assert.equal(uncertain.body.connectionSelection, 'unknown')
    await Promise.all([setUsage(0, 1, { blocked: true }), setUsage(1, 80)])
    const limitedPrompt = 'Exclude the blocked account despite its higher percentage'
    const limited = await harness.call('session_start', { agent: 'codex', root: 'work', model: 'role-model',
      effort: 'high', prompt: limitedPrompt })
    assert.equal(limited.body.connectionSelection, 'only_eligible')
    await harness.waitForStatus(String(limited.body.sessionId), body => body.status === 'waiting_for_input')
    const delivery = (await harness.agents()).find(row => row.event === 'message' && row.text === limitedPrompt)
    assert.equal(delivery?.profile, 'fixture-second')
    await setUsage(1, 10, { reached: 'workspace_member_credits_depleted' })
    const exhausted = await harness.call('session_start', { agent: 'codex', root: 'work', model: 'role-model',
      effort: 'high', prompt: 'Both accounts are explicitly blocked' })
    assert.equal(exhausted.ok, false)
    await Promise.all([setUsage(0, 60), setUsage(1, 10)])
    const defaultEffort = await harness.call('session_start', { agent: 'codex', root: 'work', model: 'role-model',
      prompt: 'Keep the effort chosen by the local profile' })
    assert.equal(defaultEffort.body.connectionSelection, 'unknown')
    // Discovery sees the approved login; the actual provider's project routes to a different one.
    await writeFile(join(harness.root, 'fixture-routing.json'), JSON.stringify({ name: 'reconnected-login' }))
    const rejected = await harness.call('session_send', { sessionId, message: 'Do not forward to another login' })
    assert.equal(rejected.ok, true)
    const stopped = await harness.waitForStatus(sessionId, body => body.reason === 'agent_connection_changed')
    assert.equal(stopped.turn, 3)
    assert.ok(!(await harness.agents()).some(row => row.event === 'message' && row.text === 'Do not forward to another login'))
    assert.doesNotMatch(harness.outputs.join('\n'), /fixture-(?:first|second|other)|remainingPercent|@example\.test/u)
  } finally { await harness.cleanup() }
})
