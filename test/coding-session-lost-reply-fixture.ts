import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { ExecutorCodingSessionSummarySchema, type ExecutorCodingSessionSummary } from '@nessie/executor-protocol'
import { createCodingHarness, waitUntil } from './coding-session-harness.js'

/** Exercise the daemon transport with the original dispatched command and ticket owner. */
export const withLostTicketStartReply = async (command: string, owner: string, launch: Record<string, unknown>,
  check: (result: Record<string, unknown>, session: ExecutorCodingSessionSummary) => Promise<void>) => {
  const harness = await createCodingHarness({
    reviewedDigest: true,
    bridgeLog: (message, cause) => console.error(message, cause),
  })
  try {
    const refused = await harness.call('session_start', { ...launch, root: 'unavailable' }, { owner, localTicket: true })
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'coding_session_root_unknown', JSON.stringify(refused.body))
    await harness.restartBridge()
    const preload = new URL('./fixtures/drop-session-start-reply.mjs', import.meta.url).href
    harness.server.command.splice(1, 0, '--import', preload)
    harness.server.env!.NESSIE_TEST_DROP_START_REPLY_DIR = harness.dir
    const first = harness.call('session_start', launch, { owner, command, localTicket: true })
    await waitUntil(async () => existsSync(join(harness.dir, 'start-reply-ready')) || undefined,
      30_000, 'the bridge to prepare its first start reply')

    const reviewer = { owner: `sha256:${'b'.repeat(64)}`, command: randomUUID(), localTicket: true } as const
    const review = { ...launch, prompt: 'Review this change independently' }
    const queued = harness.call('session_start', review, reviewer)
    // Let the second call join the live session's queue before the bridge exits.
    await setImmediate()
    await writeFile(join(harness.dir, 'drop-start-reply'), '')
    const [lost, unsent] = await Promise.all([first, queued])
    harness.server.command.splice(1, 2)
    assert.deepEqual(lost.body, { success: false, code: 'EXECUTOR_COMMAND_UNKNOWN_OUTCOME' })
    assert.equal(unsent.ok, false)
    assert.equal(unsent.code, 'EXECUTOR_MCP_UNAVAILABLE')
    assert.match(String(unsent.body.message), /stopped before the call was sent/u)
    const session = await waitUntil(async () => {
      const list = await harness.call('session_list_all', {}, { daemon: true })
      if (!list.ok) return undefined
      const sessions = ExecutorCodingSessionSummarySchema.array().parse(list.body.sessions)
      if (sessions.length === 0) return undefined
      assert.equal(sessions.length, 1)
      return sessions[0]?.status === 'waiting_for_input' ? sessions[0] : undefined
    }, 30_000, 'the original ticket session to report its first completed turn')
    assert.equal(session.localStartCommandId, command)
    assert.equal(session.ownerKey, owner)

    const retried = await harness.call('session_start', review, reviewer)
    assert.equal(retried.ok, true, JSON.stringify(retried.body))
    const reviewerSessionId = retried.body.sessionId
    assert.ok(typeof reviewerSessionId === 'string')
    assert.notEqual(reviewerSessionId, session.sessionId)
    await harness.waitForStatus(reviewerSessionId, (body) => body.status === 'waiting_for_input', reviewer.owner)
    await check(lost.body, session)
  } finally {
    await harness.cleanup()
  }
}
