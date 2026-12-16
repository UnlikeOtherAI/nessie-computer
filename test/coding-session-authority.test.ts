import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ExecutorCodingSessionAuthoritySchema, type ExecutorCodingSessionAuthority } from '@nessie/executor-protocol'
import { managedSessionEvidence, requireManagedSessionEvidence } from '../src/coding-session/session-authority.js'
import { executorSessionCommandArgumentProjection, executorCodingSessionResultScope } from '@nessie/executor-protocol'
import { validateScopedCodingResult } from '../src/coding-session/session-result-authority.js'
import { publishExecutorMcpResult } from '../src/mcp-result-publication.js'

const scope = (): ExecutorCodingSessionAuthority => ({ version: 1, executorId: randomUUID(),
  originalOwnerGeneration: randomUUID(), ownerKey: `sha256:${'a'.repeat(64)}`, commandId: randomUUID(),
  operation: 'session_list', purpose: 'read', issuedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 25_000).toISOString(), connectionEpoch: '1', authorizationRevision: 1,
  filter: {}, admissions: [] })

test('session wire is strict, bounded, operation-specific and separates read from control', () => {
  const base = scope()
  assert.ok(ExecutorCodingSessionAuthoritySchema.safeParse(base).success)
  for (const patch of [{ purpose: 'control' }, { daemonControl: true }, { operation: 'session_queue' },
    { expiresAt: new Date(Date.now() + 60_000).toISOString() }, { operation: 'session_status' }]) {
    assert.equal(ExecutorCodingSessionAuthoritySchema.safeParse({ ...base, ...patch }).success, false)
  }
})

test('duplicate, conflicting and oversized session selections cannot authorize a list', () => {
  const base = scope()
  const evidence = managedSessionEvidence({ executorId: base.executorId,
    originalOwnerGeneration: base.originalOwnerGeneration, startCommandId: randomUUID() }, randomUUID(), base.ownerKey)
  for (const admissions of [[evidence, evidence], [{ ...evidence, originalOwnerGeneration: randomUUID() }],
    Array.from({ length: 33 }, () => ({ ...evidence, sessionId: randomUUID() }))]) {
    assert.equal(ExecutorCodingSessionAuthoritySchema.safeParse({ ...base, admissions }).success, false)
  }
})

test('a digest and matching namespace do not adopt a legacy row without independently persisted actual start', () => {
  const base = scope(), sessionId = randomUUID()
  const start = { executorId: base.executorId, originalOwnerGeneration: base.originalOwnerGeneration,
    startCommandId: randomUUID() }
  const evidence = managedSessionEvidence(start, sessionId, base.ownerKey)
  const authority = { ...base, operation: 'session_status' as const, admissions: [evidence] }
  assert.throws(() => requireManagedSessionEvidence(authority, { sessionId, ownerKey: base.ownerKey }))
  assert.throws(() => requireManagedSessionEvidence(authority, { sessionId, ownerKey: base.ownerKey,
    originalManagedStart: { ...start, originalOwnerGeneration: randomUUID() } }))
  assert.throws(() => requireManagedSessionEvidence(authority, { sessionId: randomUUID(), ownerKey: base.ownerKey,
    originalManagedStart: start }))
  assert.throws(() => requireManagedSessionEvidence({ ...authority,
    expiresAt: new Date(Date.now() - 1).toISOString() }, { sessionId, ownerKey: base.ownerKey,
    originalManagedStart: start }))
})

test('command projection excludes only validated lease dates and retains arguments and every semantic scope field', () => {
  const authority = scope()
  const payload = { args: { tool: 'session_list', arguments: { search: 'original' } }, owner: { actorUserId: randomUUID() },
    codingSessionAuthority: authority }
  const projected = executorSessionCommandArgumentProjection(payload)
  assert.deepEqual(executorSessionCommandArgumentProjection({ ...payload, codingSessionAuthority: { ...authority,
    issuedAt: new Date(Date.now() + 1_000).toISOString(),
    expiresAt: new Date(Date.now() + 26_000).toISOString() } }), projected)
  for (const patch of [{ ownerKey: `sha256:${'b'.repeat(64)}` }, { originalOwnerGeneration: randomUUID() },
    { filter: { search: 'changed' } }, { nextCursor: 'changed' }, { authorizationRevision: 2 }, { connectionEpoch: '2' }]) {
    assert.notDeepEqual(executorSessionCommandArgumentProjection({ ...payload,
      codingSessionAuthority: { ...authority, ...patch } }), projected)
  }
  assert.notDeepEqual(executorSessionCommandArgumentProjection({ ...payload, args: {} }), projected)
  const invalid = { ...payload, codingSessionAuthority: { ...authority, unexpected: true } }
  assert.equal(executorSessionCommandArgumentProjection(invalid), invalid, 'invalid authority cannot shed any fields')
})

test('unselected results, sidecars and unscoped errors are withheld before publication', async () => {
  const authority = scope(), resultScope = executorCodingSessionResultScope(authority)
  const valid = { content: [{ type: 'text', text: JSON.stringify({ resultScope, sessions: [] }) }] }
  assert.deepEqual(validateScopedCodingResult(valid, authority), valid)
  assert.deepEqual(validateScopedCodingResult({ ...valid, structuredContent: { secret: 'private side channel' },
    _meta: { history: 'private side channel' } }, authority), valid)
  for (const raw of [
    { content: [{ type: 'text', text: JSON.stringify({ resultScope, sessions: [{ sessionId: randomUUID() }] }) }] },
    { ...valid, content: [...valid.content, { type: 'image', data: 'forbidden', mimeType: 'image/png' }] },
    { isError: true, content: [{ type: 'text', text: 'unscoped private failure' }] },
  ]) {
    const published = await publishExecutorMcpResult(raw, { server: 'coding-sessions', tool: 'session_list',
      maxResultBytes: 65_536, log: () => { throw new Error('Private failures must not be logged') },
      validate: async result => validateScopedCodingResult(result, authority) })
    assert.equal(published.code, 'EXECUTOR_CODING_SESSION_RESULT_WITHHELD')
    assert.equal(JSON.stringify(published).includes('forbidden'), false)
    assert.equal(JSON.stringify(published).includes('private failure'), false)
  }
})

test('a delayed start acknowledges its admitted selection without extending any execution or publication lease', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'nessie-result-ack-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { acceptSessionPairingSource, prepareManagedBridgeCall, preparedManagedSessionAuthority } =
    await import('../src/coding-session/session-authority.js')
  const { callCodingBridgeTool } = await import('../src/coding-session/bridge-server.js')
  const keys = await import('../src/coding-session/meta-keys.js')
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const authority: ExecutorCodingSessionAuthority = { ...scope(), operation: 'session_start', purpose: 'control',
    issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 5_000).toISOString() }
  const source = { kind: 'bound' as const, executorId: authority.executorId,
    originalOwnerGeneration: authority.originalOwnerGeneration, machinePublicKeyDigest: 'c'.repeat(64),
    acceptedPairing: { kind: 'code' as const, id: randomUUID() } }
  await acceptSessionPairingSource(directory, source)
  const sessionId = randomUUID()
  const result = { sessionId, startPhase: 'request_and_host_created', startEvidence: managedSessionEvidence({
    executorId: authority.executorId, originalOwnerGeneration: authority.originalOwnerGeneration,
    startCommandId: authority.commandId }, sessionId, authority.ownerKey) }
  const request = { name: 'session_start', arguments: {}, _meta: {
    [keys.CODING_SESSION_COMMAND_META]: authority.commandId,
    [keys.CODING_SESSION_OWNER_META]: authority.ownerKey,
    [keys.CODING_SESSION_AUTHORITY_META]: authority,
    [keys.CODING_SESSION_PAIRING_SOURCE_META]: source,
    [keys.CODING_SESSION_CONNECTION_META]: authority.connectionEpoch,
  } }
  const identity = (text: string) => text
  const bridge = { rewriter: { rewrite: identity, rewritePaths: identity, rewriteBranch: identity },
    call: async (tool: string, args: unknown, meta: import('../src/coding-session/bridge.js').CodingBridgeCallMeta) => {
      await prepareManagedBridgeCall(directory, directory, tool, args, meta)
      now += 12_000
      assert.throws(() => preparedManagedSessionAuthority(meta), 'expired execution authority stays unusable')
      return result
    } }
  const raw = await callCodingBridgeTool(bridge, request)
  assert.notEqual('isError' in raw && raw.isError, true)
  const body = JSON.parse(raw.content[0]!.text)
  assert.deepEqual(body.resultScope, executorCodingSessionResultScope(authority))
  assert.equal(body.sessionId, sessionId)
  assert.equal('expiresAt' in body.resultScope, false, 'the acknowledgement is not a renewable lease')
  const publish = (grant: ExecutorCodingSessionAuthority) => publishExecutorMcpResult(raw, {
    server: 'coding-sessions', tool: 'session_start', maxResultBytes: 65_536, log: () => {},
    validate: async answer => validateScopedCodingResult(answer, grant),
  })
  assert.equal((await publish(authority)).code, 'EXECUTOR_CODING_SESSION_RESULT_WITHHELD')
  const renewed = { ...authority, issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 5_000).toISOString() }
  assert.deepEqual(validateScopedCodingResult(raw, renewed), raw)
  for (const patch of [{ originalOwnerGeneration: randomUUID() }, { ownerKey: 'sha256:' + 'b'.repeat(64) },
    { commandId: randomUUID() }, { connectionEpoch: '2' }, { authorizationRevision: 2 }]) {
    assert.equal((await publish({ ...renewed, ...patch })).code, 'EXECUTOR_CODING_SESSION_RESULT_WITHHELD')
  }
  now = Date.parse(authority.issuedAt)
  const { CodingBridgeError } = await import('../src/coding-session/bridge-tools.js')
  const failed = await callCodingBridgeTool({ ...bridge, call: async (...args) => {
    await bridge.call(...args)
    throw new CodingBridgeError('coding_session_unavailable', 'private delayed failure')
  } }, request)
  assert.equal(failed.isError, true)
  const refusal = validateScopedCodingResult(failed, renewed)
  assert.equal(JSON.stringify(refusal).includes('private delayed failure'), false)
  assert.match(JSON.stringify(refusal), /coding_session_call_refused/)
  const unprepared = await callCodingBridgeTool({ ...bridge, call: async () => result }, request)
  assert.equal((await publishExecutorMcpResult(unprepared, { server: 'coding-sessions', tool: 'session_start',
    maxResultBytes: 65_536, log: () => {},
    validate: async answer => validateScopedCodingResult(answer, renewed) })).code,
  'EXECUTOR_CODING_SESSION_RESULT_WITHHELD', 'wire fields alone cannot produce an acknowledgement')
})

test('ticket question failures require the original scope and publish only fixed messages', () => {
  const base = scope()
  const evidence = managedSessionEvidence({
    executorId: base.executorId,
    originalOwnerGeneration: base.originalOwnerGeneration,
    startCommandId: randomUUID(),
  }, randomUUID(), base.ownerKey)
  for (const operation of ['session_question_answer', 'session_question_status'] as const) {
    const authority = ExecutorCodingSessionAuthoritySchema.parse({ ...base, operation, admissions: [evidence],
      purpose: operation === 'session_question_answer' ? 'control' : 'read' })
    const resultScope = executorCodingSessionResultScope(authority)
    for (const code of ['coding_session_question_in_progress', 'coding_session_question_uncertain', 'coding_session_question_stale']) {
      const hostile = { isError: true, content: [{ type: 'text',
        text: JSON.stringify({ resultScope, code, message: 'private provider text' }) }] }
      assert.throws(() => validateScopedCodingResult(hostile, { ...authority, commandId: randomUUID() }))
      const normalized = JSON.stringify(validateScopedCodingResult(hostile, authority))
      assert.doesNotMatch(normalized, /private provider text/)
      assert.equal(normalized.includes(code), operation === 'session_question_answer')
    }
  }
})

test('ticket question result before write acknowledgement survives managed status reconnect with private text redacted', async t => {
  const { createProjector } = await import('../src/coding-session/projection.js')
  const { TicketQuestionWrite } = await import('../src/coding-session/ticket-questions.js')
  const { acceptSessionPairingSource, prepareManagedBridgeCall } = await import('../src/coding-session/session-authority.js')
  const { callCodingBridgeTool } = await import('../src/coding-session/bridge-server.js')
  const { codingSessionPaths, readJson, writeJsonAtomic } = await import('../src/coding-session/session-files.js')
  const keys = await import('../src/coding-session/meta-keys.js')
  const directory = await mkdtemp(join(tmpdir(), 'nessie-question-ack-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const base = scope(), sessionId = randomUUID(), inputId = randomUUID(), requestId = 'req-' + randomUUID()
  const original = {
    executorId: base.executorId,
    originalOwnerGeneration: base.originalOwnerGeneration,
    startCommandId: randomUUID(),
  }
  const authority = ExecutorCodingSessionAuthoritySchema.parse({ ...base, operation: 'session_question_status',
    admissions: [managedSessionEvidence(original, sessionId, base.ownerKey)] })
  const source = { kind: 'bound' as const, executorId: base.executorId, originalOwnerGeneration: base.originalOwnerGeneration,
    acceptedPairing: { kind: 'code' as const, id: randomUUID() }, machinePublicKeyDigest: 'c'.repeat(64) }
  await acceptSessionPairingSource(directory, source)
  const paths = codingSessionPaths(directory, sessionId)
  await mkdir(paths.dir, { recursive: true })
  await writeJsonAtomic(paths.meta, { version: 1, sessionId, ownerKey: base.ownerKey, originalManagedStart: original,
    agent: 'codex', rootName: 'test', path: '.', title: 'Q&A', createdAt: new Date().toISOString() })
  const identity = (s: string) => s
  const rewriter = { rewrite: identity, rewritePaths: identity, rewriteBranch: identity }
  const projector = createProjector(rewriter)
  const canary = 'private-fixture-' + randomUUID()
  projector.redactSecrets([canary])
  const receipts: unknown[] = []
  const write = new TicketQuestionWrite(projector, row => receipts.push(row))
  let acknowledge!: () => void
  const handoff = write.deliver({ inputId, requestId, turn: 3, kind: 'question_reply_written' },
    () => new Promise<void>(resolve => { acknowledge = resolve }))
  write.finish(2, 'foreign turn', false)
  write.finish(3, 'Result ' + canary, false)
  assert.deepEqual(receipts, [])
  acknowledge()
  await handoff
  assert.deepEqual(receipts, [{ inputId, requestId, turn: 3, kind: 'question_reply_written',
    result: { text: 'Result <secret>', isError: false } }])
  await writeJsonAtomic(paths.state, { inputReceipts: receipts })
  // A fresh bridge reads only the persisted receipt. Its status operation has its own grant.
  const read = async (grant: ExecutorCodingSessionAuthority) => {
    const bridge = { rewriter, call: async (tool: string, args: unknown, meta: import('../src/coding-session/bridge.js').CodingBridgeCallMeta) => {
      await prepareManagedBridgeCall(directory, directory, tool, args, meta)
      return { sessionId, ...await readJson<{ inputReceipts: unknown[] }>(paths.state) }
    } }
    const raw = await callCodingBridgeTool(bridge, { name: 'session_question_status', arguments: { sessionId, role: 'implementer' },
      _meta: { [keys.CODING_SESSION_AUTHORITY_META]: grant, [keys.CODING_SESSION_COMMAND_META]: grant.commandId,
        [keys.CODING_SESSION_OWNER_META]: grant.ownerKey, [keys.CODING_SESSION_PAIRING_SOURCE_META]: source,
        [keys.CODING_SESSION_CONNECTION_META]: grant.connectionEpoch } })
    return validateScopedCodingResult(raw, grant)
  }
  const renewed = { ...authority, expiresAt: new Date(Date.now() + 20_000).toISOString() }
  assert.deepEqual(await read(authority), await read(renewed))
  assert.equal(JSON.stringify(await read(authority)).includes(canary), false)
  await assert.rejects(read({ ...authority, originalOwnerGeneration: randomUUID() }))
})

test('a scoped refusal distinguishes pre-spawn failures from an unknown start outcome', () => {
  const authority = { ...scope(), operation: 'session_start' as const, purpose: 'control' as const }
  const resultScope = executorCodingSessionResultScope(authority)
  for (const code of ['coding_session_quota_exceeded', 'coding_session_config_changed',
    'coding_session_start_outcome_unknown', 'coding_session_call_refused']) {
    const beforeSpawn = code === 'coding_session_quota_exceeded' || code === 'coding_session_config_changed'
    const raw = { isError: true, content: [{ type: 'text', text: JSON.stringify({ code, resultScope }) }] }
    const result = validateScopedCodingResult(raw, authority)
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify({
      code: 'coding_session_call_refused', message: 'The session operation was refused.',
      ...(beforeSpawn ? { startPhase: 'refused_before_spawn' } : {}), resultScope,
    }) }])
  }
})
