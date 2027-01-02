import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  EXISTING_CODING_SESSION_OWNER_KEY, ExecutorSessionConversationSchema,
  type ExecutorSessionRequest,
} from '@nessie/executor-protocol'

import { ownerRequestsLeaseWriter } from '../src/coding-session/owner-requests-lease.js'
import { codingSessionPaths } from '../src/coding-session/session-files.js'
import { alive, createCodingHarness, SCRIPTED_AGENT, waitUntil, type CodingHarness } from './coding-session-harness.js'

/**
 * Live questions, approvals and secrets, through the real bridge and host,
 * with the scripted agent speaking Claude Code's permission prompts and
 * Codex's app-server requests. Every answer goes the way the daemon sends it:
 * `session_user_action` with an `answer`.
 */

const OWNER = `sha256:${'a'.repeat(64)}`

const profiledQuestionHarness = async (t: TestContext, agent: 'claude' | 'codex') => {
  const profile = await mkdtemp(join(tmpdir(), 'nessie-question-profile-'))
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 5 }))
  await writeFile(join(profile, 'fixture.json'), JSON.stringify({ name: 'original-organization', model: 'role-model', used: 20 }))
  const entry = agent === 'claude' ? join(profile, '@anthropic-ai', 'claude-code', 'cli.js')
    : join(profile, '@openai', 'codex', 'bin', 'codex.js')
  await mkdir(dirname(entry), { recursive: true })
  await writeFile(entry, `void import(${JSON.stringify(pathToFileURL(SCRIPTED_AGENT).href)})\n`)
  let command = [process.execPath, entry]
  if (agent === 'claude' && process.platform === 'darwin') {
    const executable = join(profile, 'claude')
    const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'"
    await writeFile(executable, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(entry) + ' "$@"\n', { mode: 0o700 })
    command = [executable]
  }
  return createCodingHarness({ reviewedDigest: true, ownerRequests: true,
    codingSessions: { ticketQuestions: true,
      agents: { [agent]: { command, accountProfiles: [profile], discoverModels: true } } },
    agentEnv: { inheritUserSession: false, set: { NESSIE_SCRIPTED_PROFILES: '1' } },
  })
}

type Receipt = { id: string; state: string; code: string }

const startSession = async (harness: CodingHarness, agent: 'claude' | 'codex', prompt: string): Promise<string> => {
  const started = await harness.call('session_start', { agent, root: 'work', prompt }, { owner: OWNER })
  assert.equal(started.ok, true, JSON.stringify(started.body))
  return String(started.body.sessionId)
}

const conversation = async (harness: CodingHarness, sessionId: string) => ExecutorSessionConversationSchema.parse(
  (await harness.call('session_conversation', { sessionId, ownerKey: OWNER }, { daemon: true })).body.conversation,
)

const requestWhere = (
  harness: CodingHarness, sessionId: string, accept: (request: ExecutorSessionRequest) => boolean, what: string,
): Promise<ExecutorSessionRequest> => waitUntil(async () => (
  await conversation(harness, sessionId).catch(() => undefined))?.requests?.find(accept), 30_000, what)

const pendingOf = (harness: CodingHarness, sessionId: string, kind?: ExecutorSessionRequest['kind']) => requestWhere(
  harness, sessionId, (request) => request.status === 'pending' && (!kind || request.kind === kind), `a pending ${kind ?? 'request'}`,
)

const act = async (
  harness: CodingHarness, sessionId: string, body: Record<string, unknown>, id: string = randomUUID(),
): Promise<Receipt> => {
  const answer = await harness.call('session_user_action', {
    id, ownerKey: OWNER, sessionId, expiresAt: new Date(Date.now() + 60_000).toISOString(), ...body,
  }, { daemon: true })
  return answer.body.receipt as Receipt
}

const reply = (harness: CodingHarness, sessionId: string, answer: Record<string, unknown>, id?: string) => (
  act(harness, sessionId, { kind: 'answer', answer }, id)
)

const recorded = (harness: CodingHarness, agent: string, event: string) => waitUntil(async () => (
  await harness.agents())
  .find((entry) => entry.agent === agent && entry.event === event), 30_000, `the agent to record ${event}`)

const reportedPending = async (harness: CodingHarness, sessionId: string) => {
  const report = await harness.call('session_list_all', {}, { daemon: true, owner: '' })
  const sessions = report.body.sessions as { sessionId: string; pending?: unknown }[]
  return sessions.find((row) => row.sessionId === sessionId)?.pending
}

for (const agent of ['claude', 'codex'] as const) {
  test(`ticket question reaches the same ${agent} turn after a bridge reconnect`, { timeout: 150_000 }, async t => {
    const harness = await profiledQuestionHarness(t, agent)
    try {
      const prompt = agent === 'claude' ? '#permit #question #concurrent-permit' : '#permit #question'
      const sessionId = await startSession(harness, agent, prompt)
      const target = { sessionId, role: 'implementer' }
      const status = async () => (await harness.call('session_question_status', target, { owner: OWNER })).body
      const permission = await pendingOf(harness, sessionId, 'command')
      assert.equal((await status()).providerQuestion, undefined)
      const answer = (args: Record<string, unknown>, command = randomUUID()) =>
        harness.call('session_question_answer', { ...target, ...args }, { owner: OWNER, command })
      assert.equal((await answer({ requestId: permission.id, providerRequestId: '1', answers: [] })).ok, false)
      await reply(harness, sessionId, { requestId: permission.id, decision: 'decline' })
      type Question = { requestId: string; providerRequestId: string; questions: { id: string; question: string;
        options: { label: string }[] }[] }
      const question = await waitUntil(async () => (await status()).providerQuestion as Question | undefined)
      assert.equal(question.questions[0]?.question, 'Which database?')
      assert.deepEqual(question.questions[0]?.options.map(o => o.label), ['Postgres', 'SQLite'])
      const lease = ownerRequestsLeaseWriter(harness.stateDir)
      if (agent === 'claude') {
        const sibling = await pendingOf(harness, sessionId, 'command')
        await lease(false)
        await reply(harness, sessionId, { requestId: sibling.id, decision: 'decline' })
        const received = await recorded(harness, agent, 'concurrent-permit')
        assert.equal((received.response as { behavior: string }).behavior, 'deny')
      } else {
        await lease(false)
      }
      await harness.restartBridge()
      assert.deepEqual((await status()).providerQuestion, question)
      await lease(true)
      const args = { requestId: question.requestId, providerRequestId: question.providerRequestId,
        answers: [{ questionId: question.questions[0]!.id, values: ['SQLite'] }] }
      assert.equal((await answer({ ...args, providerRequestId: 'wrong' })).ok, false)
      assert.equal((await answer({ ...args, answers: [] })).ok, false)
      assert.equal((await answer({ ...args, sessionId: randomUUID() })).ok, false)
      assert.equal((await harness.call('session_question_answer', { ...target, ...args }, { owner: 'other-owner' })).ok, false)
      const inputId = randomUUID()
      assert.equal((await answer(args, inputId)).body.delivery, 'queued_for_host')
      const evidence = async () => ((await status()).inputReceipts as {
        inputId: string; requestId: string; turn: number; kind: string; result?: { text: string }
      }[]).find(r => r.inputId === inputId && r.result)
      const receipt = await waitUntil(evidence)
      assert.deepEqual(receipt, { inputId, requestId: args.requestId, turn: 1, kind: 'question_reply_written',
        result: { text: 'Selected database: SQLite', isError: false } })
      assert.deepEqual(((await status()).inputReceipts as unknown[]), [receipt],
        'the initial prompt and the owner permission answer do not mint agent input receipts')
      await harness.restartBridge()
      assert.deepEqual(await evidence(), receipt)
      // Reconstruct the exact on-disk cut between queuing and updating the bridge claim.
      const claimPath = join(codingSessionPaths(harness.stateDir, sessionId).answers, question.requestId + '.json')
      const claim = JSON.parse(await readFile(claimPath, 'utf8'))
      const stopped = { ...claim, stage: 'delivering', at: '2000-01-01T00:00:00.000Z' }
      await writeFile(claimPath, JSON.stringify(stopped))
      assert.equal((await answer(args, inputId)).body.delivery, 'queued_for_host')
      assert.equal((await answer({ ...args, role: 'reviewer' }, inputId)).ok, false)
      assert.equal((await answer({ ...args, answers: [{ questionId: question.questions[0]!.id, values: ['Postgres'] }] }, inputId)).ok, false)
      const unconfirmed = randomUUID()
      await writeFile(claimPath, JSON.stringify({ ...stopped, commandId: unconfirmed }))
      assert.equal((await answer(args, unconfirmed)).code, 'coding_session_question_uncertain')
      await writeFile(claimPath, JSON.stringify({
        ...stopped, commandId: unconfirmed, pid: process.pid, at: new Date().toISOString(),
      }))
      assert.equal((await answer(args, unconfirmed)).code, 'coding_session_question_in_progress')
      assert.equal((await answer(args, inputId)).ok, false)
      await writeFile(claimPath, JSON.stringify(claim))
      assert.equal((await answer(args)).ok, false)
      assert.equal((await harness.agents()).filter(e => e.event === 'question').length, 1)
      const original = JSON.parse(await readFile(codingSessionPaths(harness.stateDir, sessionId).state, 'utf8'))
      const frames = (await harness.agents()).filter(e => e.providerRequestId === question.providerRequestId)
      const asker = frames.find(e => e.event === 'provider-question')
      assert.equal(asker?.sessionId, original.agentSessionId)
      assert.deepEqual(frames.filter(e => e.event === 'provider-reply').map(e => [e.pid, e.sessionId]), [[asker!.pid, original.agentSessionId]])
      const follow = randomUUID()
      const sent = await harness.call('session_send', { sessionId, message: 'follow up' }, { owner: OWNER, command: follow })
      assert.equal(sent.body.inputId, follow)
      await harness.waitForStatus(sessionId, s => s.turn === 2 && s.status === 'waiting_for_input', OWNER)
      const followReceipt = await waitUntil(async () => ((await status()).inputReceipts as {
        inputId: string; turn: number; result?: { text: string }
      }[]).find(r => r.inputId === follow), 30_000, 'the provider to confirm the original follow-up command')
      assert.equal(followReceipt.turn, 2)
      assert.match(followReceipt.result?.text ?? '', /follow up/u, JSON.stringify(followReceipt))
      const viewerId = randomUUID()
      assert.equal((await act(harness, sessionId, { kind: 'managed', message: 'owner follow up' }, viewerId)).state, 'accepted')
      await harness.waitForStatus(sessionId, s => s.turn === 3 && s.status === 'waiting_for_input', OWNER)
      assert.equal(((await status()).inputReceipts as { inputId: string }[]).some(r => r.inputId === viewerId), false)
    } finally { await harness.cleanup() }
  })

  test(`ticket answer refuses changed or unverified ${agent} accounts on the original pending question`,
    { timeout: 150_000 }, async t => {
      const harness = await profiledQuestionHarness(t, agent)
      try {
        const override = join(harness.root, 'fixture-routing.json')
        for (const [name, reason] of [['another-organization', 'agent_connection_changed'],
          [null, 'agent_connection_unverified']] as const) {
          const sessionId = await startSession(harness, agent, '#question')
          const target = { sessionId, role: 'reviewer' }
          const status = async () => (await harness.call('session_question_status', target, { owner: OWNER })).body
          type Question = { requestId: string; providerRequestId: string; turn: number; status: string;
            reason?: string; questions: { id: string }[] }
          const question = await waitUntil(async () => (await status()).providerQuestion as Question | undefined)
          const paths = codingSessionPaths(harness.stateDir, sessionId)
          const original = JSON.parse(await readFile(paths.state, 'utf8'))
          const args = { ...target, requestId: question.requestId, providerRequestId: question.providerRequestId,
            answers: [{ questionId: question.questions[0]!.id, values: ['SQLite'] }] }
          const inputId = randomUUID()
          const answer = (command: string) => harness.call('session_question_answer', args, { owner: OWNER, command })
          await writeFile(override, JSON.stringify({ name }))
          const first = await answer(inputId)
          assert.ok(['coding_session_question_stale', 'coding_session_question_in_progress'].includes(first.code!), JSON.stringify(first))
          const expired = await waitUntil(async () => {
            const row = (await status()).providerQuestion as Question
            return row?.status === 'expired' ? row : undefined
          })
          assert.deepEqual(expired, { requestId: question.requestId, providerRequestId: question.providerRequestId,
            turn: question.turn, status: 'expired', reason })
          await rm(override)
          await harness.restartBridge()
          for (const command of [inputId, randomUUID()]) assert.equal((await answer(command)).code, 'coding_session_question_stale')
          const after = await status()
          assert.equal(after.reason, reason)
          assert.deepEqual(after.inputReceipts, [])
          const frames = (await harness.agents()).filter(e =>
            e.sessionId === original.agentSessionId && e.providerRequestId === question.providerRequestId)
          assert.deepEqual(frames.map(e => e.event), ['provider-question'])
          assert.doesNotMatch(JSON.stringify(after), /original-organization|another-organization|@example\.com/u)
          await harness.call('session_close', { sessionId }, { owner: OWNER })
        }
      } finally { await harness.cleanup() }
    })
}

test('Codex ticket follow-ups keep their native turn result in either start reply order', { timeout: 120_000 }, async () => {
  const harness = await createCodingHarness({ reviewedDigest: true, codingSessions: { ticketQuestions: true } })
  try {
    const sessionId = await startSession(harness, 'codex', 'first turn')
    await harness.waitForStatus(sessionId, s => s.turn === 1 && s.status === 'waiting_for_input', OWNER)
    await harness.restartBridge()
    const send = (message: string, command: string) =>
      harness.call('session_send', { sessionId, message }, { owner: OWNER, command })
    const receipts = async () => {
      const status = await harness.call('session_question_status', { sessionId, role: 'implementer' }, { owner: OWNER })
      assert.equal(status.ok, true, JSON.stringify(status.body))
      return status.body.inputReceipts as {
        inputId: string; turn: number; kind: string; result?: { text: string; isError: boolean }
      }[]
    }
    const early = { command: randomUUID(), text: 'ack first #foreign-completions #hold=finish', turn: 2 }
    const late = { command: randomUUID(), text: 'result first #late-start-reply', turn: 3 }
    for (const input of [early, late]) {
      assert.equal((await send(input.text, input.command)).body.inputId, input.command)
      if (input === early) {
        const accepted = await waitUntil(async () => (await receipts()).find(r => r.inputId === input.command))
        assert.deepEqual(accepted, { inputId: input.command, turn: input.turn, kind: 'provider_input_seen' })
        await harness.release('finish')
      } else {
        await waitUntil(async () => {
          const { body } = await harness.call('session_status', { sessionId, detail: 'events', cursor: '0.0.0' },
            { owner: OWNER })
          return (body.events as { kind: string; text?: string }[]).find(e =>
            e.kind === 'assistant' && e.text?.includes(input.text))
        })
        assert.equal((await receipts()).some(r => r.inputId === input.command), false)
        await harness.release('start-reply')
      }
      await harness.waitForStatus(sessionId, s => s.turn === input.turn && s.status === 'waiting_for_input', OWNER)
      const acknowledged = await waitUntil(async () => (await receipts()).find(r => r.inputId === input.command))
      assert.deepEqual(acknowledged, { inputId: input.command, turn: input.turn, kind: 'provider_input_seen',
        result: { text: `Codex done: ${input.text}`, isError: false } })
    }
    await harness.restartBridge()
    assert.equal((await send(late.text, late.command)).body.replayed, true)
    const mismatch = { command: randomUUID(), text: 'wrong turn #late-start-reply #wrong-start-id' }
    assert.equal((await send(mismatch.text, mismatch.command)).body.inputId, mismatch.command)
    await harness.waitForStatus(sessionId, s => s.turn === 4 && s.status === 'interrupted', OWNER)
    assert.deepEqual((await receipts()).map(r => [r.inputId, r.turn, r.result?.text]), [
      [early.command, 2, `Codex done: ${early.text}`], [late.command, 3, `Codex done: ${late.text}`],
    ])
    const messages = (await harness.agents()).filter(e => e.agent === 'codex' && e.event === 'message')
    assert.deepEqual(messages.map(m => m.text), ['first turn', early.text, late.text, mismatch.text])
    assert.equal(new Set(messages.map(m => m.threadId)).size, 1)
    assert.equal(new Set(messages.map(m => m.turnId)).size, 4)
  } finally { await harness.cleanup() }
})

test('withdrawing owner access refuses the original Claude waiter even after an immediate regrant',
  { timeout: 120_000 }, async () => {
    const harness = await createCodingHarness({
      reviewedDigest: true, ownerRequests: true, codingSessions: { ticketQuestions: true },
    })
    try {
      const sessionId = await startSession(harness, 'claude', '#question')
      const pending = await pendingOf(harness, sessionId, 'question')
      const lease = ownerRequestsLeaseWriter(harness.stateDir)
      await lease('revoked')
      await lease(true)
      const lost = await reply(harness, sessionId, { requestId: pending.id,
        answers: [{ questionId: pending.questions![0]!.id, values: ['SQLite'] }] })
      assert.equal(lost.code, 'request_not_pending')
      const event = await recorded(harness, 'claude', 'question')
      assert.deepEqual(event.response, {
        behavior: 'deny', message: 'This request ended before the owner answered (owner_access_revoked).',
      })
      const expired = await requestWhere(harness, sessionId,
        request => request.id === pending.id && request.status === 'expired', 'the old question to expire')
      assert.equal(expired.reason, 'owner_access_revoked')
    } finally { await harness.cleanup() }
  })

test('ticket question expires with the original host', { timeout: 120_000 }, async () => {
  const harness = await createCodingHarness({
    reviewedDigest: true, ownerRequests: true, codingSessions: { ticketQuestions: true },
  })
  try {
    const sessionId = await startSession(harness, 'claude', '#question')
    const target = { sessionId, role: 'implementer' }
    const status = async () => (await harness.call('session_question_status', target, { owner: OWNER })).body.providerQuestion as
      { requestId: string; providerRequestId: string; status: string; reason?: string } | undefined
    const pending = await waitUntil(status)
    const paths = codingSessionPaths(harness.stateDir, sessionId)
    const lock = JSON.parse(await readFile(paths.lock, 'utf8')) as { pid: number }
    process.kill(lock.pid, 'SIGKILL')
    const expired = await waitUntil(async () => { const row = await status(); return row?.status === 'expired' ? row : undefined })
    assert.equal(expired.reason, 'executor_restarted')
    assert.equal(expired.requestId, pending.requestId)
    const result = await harness.call('session_question_answer', { ...target, requestId: pending.requestId,
      providerRequestId: pending.providerRequestId, answers: [{ questionId: 'q1', values: ['SQLite'] }] }, { owner: OWNER })
    assert.equal(result.code, 'coding_session_question_stale')
  } finally { await harness.cleanup() }
})

test('a Claude permission prompt waits for the owner, is answered once, and stale answers say why', { timeout: 120_000 },
  async () => {
    const harness = await createCodingHarness({ reviewedDigest: true, ownerRequests: true })
    try {
      const sessionId = await startSession(harness, 'claude', '#permit publish it')
      const request = await pendingOf(harness, sessionId, 'command')
      assert.deepEqual({ title: request.title, command: request.command, cwd: request.cwd, decisions: request.decisions,
        answerable: request.answerable, justification: request.justification }, {
        title: 'Run git push --force', command: 'git push --force', cwd: '.', answerable: true,
        decisions: ['accept', 'accept_for_session', 'decline', 'cancel'], justification: 'Publish the branch',
      })
      assert.deepEqual(await reportedPending(harness, sessionId),
        { kind: 'approval', count: 1, answerable: true, since: request.openedAt }, 'a list row learns the kind of wait')
      const shape = await reply(harness, sessionId, { requestId: request.id, answers: [{ questionId: 'q1', values: ['x'] }] })
      assert.deepEqual([shape.state, shape.code], ['failed', 'answer_shape_mismatch'])
      const unknown = await reply(harness, sessionId, { requestId: 'req-unknown', decision: 'accept' })
      assert.deepEqual([unknown.state, unknown.code], ['failed', 'request_not_pending'])
      const first = randomUUID()
      const accepted = await reply(harness, sessionId, { requestId: request.id, decision: 'accept_for_session' }, first)
      assert.deepEqual([accepted.state, accepted.code], ['accepted', 'answer_delivered'])
      const replayed = await reply(harness, sessionId, { requestId: request.id, decision: 'accept_for_session' }, first)
      assert.deepEqual([replayed.state, replayed.code], ['accepted', 'answer_delivered'], 'a retried action reads its first outcome')
      const twice = await reply(harness, sessionId, { requestId: request.id, decision: 'decline' })
      assert.deepEqual([twice.state, twice.code], ['failed', 'request_not_pending'], 'a request is answered once')
      const permission = await recorded(harness, 'claude', 'permission')
      assert.deepEqual(permission.response, {
        behavior: 'allow', updatedInput: { command: 'git push --force', description: 'Publish the branch' },
        updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git push --force' }],
          behavior: 'allow', destination: 'session' }],
      }, 'accepting for the session adds Claude\'s own rule for this session only')
      await harness.waitForStatus(sessionId, (body) => body.status === 'waiting_for_input', OWNER)
      const settled = await requestWhere(harness, sessionId, (entry) => entry.id === request.id, 'the settled request')
      assert.equal(settled.status, 'answered')
      assert.equal(await reportedPending(harness, sessionId), undefined)
    } finally {
      await harness.cleanup()
    }
  })

test('a Claude question is answered by its options, and a decline carries the owner\'s feedback', { timeout: 120_000 },
  async () => {
    const harness = await createCodingHarness({ reviewedDigest: true, ownerRequests: true })
    try {
      // The scripted agent asks its permission first, then its question.
      const sessionId = await startSession(harness, 'claude', '#question #permit pick one')
      const permit = await pendingOf(harness, sessionId, 'command')
      const declined = await reply(harness, sessionId, { requestId: permit.id, decision: 'decline',
        feedback: 'Open a pull request instead.' })
      assert.equal(declined.state, 'accepted')
      const permission = await recorded(harness, 'claude', 'permission')
      assert.deepEqual(permission.response, { behavior: 'deny', message: 'Open a pull request instead.' })
      const question = await pendingOf(harness, sessionId, 'question')
      assert.deepEqual(question.questions, [{ id: 'q1', header: 'Database', question: 'Which database?', multiSelect: false,
        allowCustomAnswer: true, secret: false,
        options: [{ label: 'Postgres', description: 'Relational' }, { label: 'SQLite', description: 'One file' }] }])
      assert.deepEqual(question.decisions, ['decline', 'cancel'])
      assert.equal((await reportedPending(harness, sessionId) as { kind: string }).kind, 'question')
      const two = await reply(harness, sessionId, { requestId: question.id, answers: [{ questionId: 'q1', values: ['A', 'B'] }] })
      assert.equal(two.code, 'answer_shape_mismatch', 'a single-choice question takes one answer')
      const answered = await reply(harness, sessionId, { requestId: question.id,
        answers: [{ questionId: 'q1', values: ['SQLite'] }] })
      assert.equal(answered.state, 'accepted')
      const asked = await recorded(harness, 'claude', 'question')
      assert.deepEqual((asked.response as { updatedInput: { answers: unknown } }).updatedInput.answers,
        { 'Which database?': 'SQLite' })
      await harness.waitForStatus(sessionId, (body) => body.status === 'waiting_for_input', OWNER)
    } finally {
      await harness.cleanup()
    }
  })

test('an interrupt cancels what is pending, and a provider that exits expires it', { timeout: 150_000 }, async () => {
  const harness = await createCodingHarness({ reviewedDigest: true, ownerRequests: true })
  try {
    const sessionId = await startSession(harness, 'claude', '#permit stop me')
    const request = await pendingOf(harness, sessionId)
    const stop = await act(harness, sessionId, { kind: 'interrupt' })
    assert.equal(stop.state, 'accepted')
    const cancelled = await requestWhere(harness, sessionId, (entry) => entry.id === request.id && entry.status !== 'pending',
      'the interrupted request')
    assert.deepEqual([cancelled.status, cancelled.reason], ['cancelled', 'turn_interrupted'])
    const permission = await recorded(harness, 'claude', 'permission')
    assert.equal((permission.response as { behavior: string }).behavior, 'deny')
    await harness.waitForStatus(sessionId, (body) => body.status === 'interrupted', OWNER)
    const late = await reply(harness, sessionId, { requestId: request.id, decision: 'accept' })
    assert.deepEqual([late.state, late.code], ['failed', 'request_not_pending'])

    const exiting = await startSession(harness, 'claude', '#permit and then crash')
    const waiting = await pendingOf(harness, exiting)
    const agentPid = await waitUntil(async () => {
      const starts = (await harness.agents()).filter((entry) => entry.event === 'start' && entry.agent === 'claude')
      return starts.length >= 2 ? starts.at(-1)!.pid as number : undefined
    }, 30_000, 'the second agent')
    process.kill(agentPid, 'SIGKILL')
    const expired = await requestWhere(harness, exiting, (entry) => entry.id === waiting.id && entry.status !== 'pending',
      'the expired request')
    assert.deepEqual([expired.status, expired.reason], ['expired', 'provider_exited'])
  } finally {
    await harness.cleanup()
  }
})

test('Codex approvals and questions reach the owner; a decline steers the turn and a cancel stops it', { timeout: 150_000 },
  async () => {
    const harness = await createCodingHarness({ reviewedDigest: true, ownerRequests: true })
    try {
      const sessionId = await startSession(harness, 'codex', '#permit #question build it')
      const approval = await pendingOf(harness, sessionId, 'command')
      assert.deepEqual([approval.title, approval.command, approval.cwd, approval.justification],
        ['Run git push --force', 'git push --force', '.', 'Publish the branch.'])
      assert.deepEqual(approval.decisions, ['accept', 'accept_for_session', 'decline', 'cancel'])
      await reply(harness, sessionId, { requestId: approval.id, decision: 'decline', feedback: 'Not yet.' })
      assert.deepEqual((await recorded(harness, 'codex', 'permission')).answer, { decision: 'decline' })
      assert.equal((await recorded(harness, 'codex', 'steer')).text, 'Not yet.', 'the feedback reaches the running turn')
      const question = await pendingOf(harness, sessionId, 'question')
      assert.deepEqual(question.questions?.map((entry) => [entry.id, entry.allowCustomAnswer, entry.options.length]),
        [['db', true, 2]])
      await reply(harness, sessionId, { requestId: question.id, answers: [{ questionId: 'db', values: ['Postgres'] }] })
      assert.deepEqual((await recorded(harness, 'codex', 'question')).answer, { answers: { db: { answers: ['Postgres'] } } })
      await harness.waitForStatus(sessionId, (body) => body.status === 'waiting_for_input', OWNER)

      const cancelling = await startSession(harness, 'codex', '#permit cancel me')
      const second = await pendingOf(harness, cancelling, 'command')
      await reply(harness, cancelling, { requestId: second.id, decision: 'cancel' })
      await harness.waitForStatus(cancelling, (body) => body.status === 'interrupted', OWNER)
    } finally {
      await harness.cleanup()
    }
  })

const SECRET = 'sk_test_51NessieNeverEchoesThisValue9876543210'

test('a secret reaches only its file: owner-only, one dotenv line, never echoed anywhere', { timeout: 150_000 }, async () => {
  const harness = await createCodingHarness({ reviewedDigest: true, ownerRequests: true })
  try {
    await writeFile(join(harness.root, '.env.local'), 'OTHER=1\nSTRIPE_KEY=old-value\n')
    const sessionId = await startSession(harness, 'claude', '#secret-tool connect stripe')
    const request = await pendingOf(harness, sessionId, 'secret')
    assert.deepEqual([request.secretName, request.destination, request.envName, request.decisions],
      ['Stripe test key', '.env.local', 'STRIPE_KEY', ['decline', 'cancel']])
    assert.equal((await reportedPending(harness, sessionId) as { kind: string }).kind, 'secret')
    const wrong = await reply(harness, sessionId, { requestId: request.id, decision: 'accept' })
    assert.equal(wrong.code, 'answer_shape_mismatch')
    const saved = await reply(harness, sessionId, { requestId: request.id, secret: SECRET })
    assert.deepEqual([saved.state, saved.code], ['accepted', 'secret_saved'])
    const file = join(harness.root, '.env.local')
    assert.equal(await readFile(file, 'utf8'), `OTHER=1\nSTRIPE_KEY=${SECRET}\n`)
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)
    const used = await recorded(harness, 'claude', 'secret')
    assert.equal(used.permission, 'allow', 'the session\'s own secret tool needs no second prompt')
    const text = JSON.stringify(used.result)
    assert.match(text, /saved to \.env\.local/u)
    assert.equal(text.includes(SECRET), false, 'the tool result says where, never what')
    await harness.waitForStatus(sessionId, (body) => body.status === 'waiting_for_input', OWNER)
    const paths = codingSessionPaths(harness.stateDir, sessionId)
    const leaks: string[] = []
    const scan = async (dir: string): Promise<void> => {
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        const path = join(dir, name)
        if ((await stat(path)).isDirectory()) await scan(path)
        else if ((await readFile(path, 'utf8')).includes(SECRET)) leaks.push(path)
      }
    }
    await scan(harness.stateDir)
    await scan(harness.recordDir)
    assert.deepEqual(leaks, [], 'no state, log, request, receipt or event file holds the value')
    assert.equal(harness.outputs.some((output) => output.includes(SECRET)), false, 'no bridge answer carries it')
    const settled = JSON.parse(await readFile(paths.requests, 'utf8')) as { requests: ExecutorSessionRequest[] }
    assert.equal(settled.requests.find((entry) => entry.id === request.id)?.status, 'answered')
  } finally {
    await harness.cleanup()
  }
})

test('a Codex secret request the owner declines tells the agent so; an external session cannot be answered', { timeout: 150_000 },
  async () => {
    const harness = await createCodingHarness({ reviewedDigest: true, ownerRequests: true })
    try {
      const sessionId = await startSession(harness, 'codex', '#secret-tool connect stripe')
      const request = await pendingOf(harness, sessionId, 'secret')
      await reply(harness, sessionId, { requestId: request.id, decision: 'decline' })
      const used = await recorded(harness, 'codex', 'secret')
      assert.equal((used.result as { isError?: boolean }).isError, true)
      assert.match(JSON.stringify(used.result), /did not provide Stripe test key/u)
      assert.equal(used.timeout, 86_400, 'a secret may wait a day for its owner')
      // An answer for a session found open on the computer belongs to its own client.
      const external = await harness.call('session_user_action', { id: randomUUID(), ownerKey: EXISTING_CODING_SESSION_OWNER_KEY,
        sessionId: randomUUID(), kind: 'answer', answer: { requestId: 'req-x', decision: 'accept' },
        expiresAt: new Date(Date.now() + 60_000).toISOString() }, { daemon: true })
      assert.deepEqual((external.body.receipt as Receipt).code, 'request_not_answerable')
    } finally {
      await harness.cleanup()
    }
  })

test('until Nessie shows it reads requests, every prompt is turned down at once, as before', { timeout: 150_000 },
  async () => {
    const harness = await createCodingHarness({ reviewedDigest: true })
    try {
      const claude = await startSession(harness, 'claude', '#permit publish it')
      const permission = await recorded(harness, 'claude', 'permission')
      assert.deepEqual(permission.response, {
        behavior: 'deny', message: 'No person is at this terminal to approve this, so it was denied.',
      }, 'denied with the words a prompt got before it could reach the owner, and the turn goes on')
      await harness.waitForStatus(claude, (body) => body.status === 'waiting_for_input', OWNER)
      assert.equal((await conversation(harness, claude)).requests, undefined, 'nothing was put to the owner')
      assert.equal(await reportedPending(harness, claude), undefined)

      const codex = await startSession(harness, 'codex', '#permit build it')
      assert.deepEqual((await recorded(harness, 'codex', 'permission')).answer, { decision: 'decline' })
      await harness.waitForStatus(codex, (body) => body.status === 'waiting_for_input', OWNER)
      assert.equal((await harness.agents()).some((entry) => entry.event === 'steer'), false, 'no feedback is invented')

      const secret = await startSession(harness, 'claude', '#secret-tool connect stripe')
      const used = await recorded(harness, 'claude', 'secret')
      assert.match(JSON.stringify(used.result), /refused: owner_unreachable/u)
      await harness.waitForStatus(secret, (body) => body.status === 'waiting_for_input', OWNER)

      // Once the daemon says Nessie reads requests, the next prompt waits for the owner.
      await harness.ownerRequests(true)
      const send = () => harness.call('session_send', { sessionId: claude, message: '#permit again' }, { owner: OWNER })
      assert.equal((await send()).ok, true)
      const waiting = await pendingOf(harness, claude, 'command')
      assert.equal(waiting.answerable, true)
      assert.equal((await reply(harness, claude, { requestId: waiting.id, decision: 'decline' })).state, 'accepted')
      await harness.waitForStatus(claude, s => s.turn === 2 && s.status === 'waiting_for_input', OWNER)

      // A follow-up sent immediately after disconnect must not open a new owner prompt.
      await harness.ownerRequests(false)
      assert.equal((await send()).ok, true)
      await harness.waitForStatus(claude, s => s.turn === 3 && s.status === 'waiting_for_input', OWNER)
      const answers = (await harness.agents()).filter(a => a.agent === 'claude' && a.event === 'permission')
      assert.equal(answers.length, 3)
      assert.deepEqual(answers[2]?.response, permission.response)
    } finally {
      await harness.cleanup()
    }
  })

test('a supplied secret stays <secret> in what the agent prints, across a host restart', { timeout: 150_000 }, async () => {
  const harness = await createCodingHarness({ reviewedDigest: true, ownerRequests: true })
  try {
    const sessionId = await startSession(harness, 'claude', '#secret-tool connect stripe')
    const request = await pendingOf(harness, sessionId, 'secret')
    assert.equal((await reply(harness, sessionId, { requestId: request.id, secret: SECRET })).state, 'accepted')
    await harness.waitForStatus(sessionId, (body) => body.status === 'waiting_for_input', OWNER)
    const printed = async (message: string): Promise<string> => {
      const before = (await conversation(harness, sessionId)).messages.length
      await harness.call('session_send', { sessionId, message }, { owner: OWNER })
      const grew = async (): Promise<true | undefined> => (
        (await conversation(harness, sessionId)).messages.length > before ? true : undefined)
      await waitUntil(grew, 30_000, 'the agent to print the file')
      await harness.waitForStatus(sessionId, (body) => body.status === 'waiting_for_input', OWNER)
      return JSON.stringify((await conversation(harness, sessionId)).messages)
    }
    const first = await printed('#cat=.env.local show me')
    assert.equal(first.includes(SECRET), false, 'neither the tool output nor the prose carries the value')
    assert.match(first, /STRIPE_KEY=<secret>/u)
    const session = codingSessionPaths(harness.stateDir, sessionId)
    assert.equal((await readFile(session.events, 'utf8')).includes(SECRET), false)
    const records = await readdir(join(session.dir, 'secret-destinations'))
    assert.deepEqual(JSON.parse(await readFile(join(session.dir, 'secret-destinations', records[0]!), 'utf8')),
      { destination: '.env.local', envName: 'STRIPE_KEY' }, 'which file holds it, never the value')

    // A new host starts with an empty projector, and reads the value back from its file.
    const lock = JSON.parse(await readFile(join(session.dir, 'host.lock'), 'utf8')) as { pid: number }
    process.kill(lock.pid, 'SIGKILL')
    await waitUntil(async () => (alive(lock.pid) ? undefined : true), 10_000, 'the host to be gone')
    const second = await printed('#cat=.env.local once more')
    assert.equal(second.includes(SECRET), false, 'still redacted after the host restarted')
    assert.equal((await readFile(session.events, 'utf8')).includes(SECRET), false)
  } finally {
    await harness.cleanup()
  }
})
