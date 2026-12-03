import assert from 'node:assert/strict'
import { ExecutorCodingSessionSummarySchema, type ExecutorCodingSessionSummary } from '@nessie/executor-protocol'
import { createCodingHarness, waitUntil } from './coding-session-harness.js'

/** Exercise the daemon transport with the original dispatched command and ticket owner. */
export const withLostTicketStartReply = async (command: string, owner: string, launch: Record<string, unknown>,
  check: (result: Record<string, unknown>, session: ExecutorCodingSessionSummary) => Promise<void>) => {
  const harness = await createCodingHarness({ reviewedDigest: true })
  try {
    const refused = await harness.call('session_start', { ...launch, root: 'unavailable' }, { owner, localTicket: true })
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'coding_session_root_unknown')
    await harness.restartBridge()
    const preload = new URL('./fixtures/drop-session-start-reply.mjs', import.meta.url).href
    harness.server.command.splice(1, 0, '--import', preload)
    const lost = await harness.call('session_start', launch, { owner, command, localTicket: true })
    assert.deepEqual(lost.body, { success: false, code: 'EXECUTOR_COMMAND_UNKNOWN_OUTCOME' })
    harness.server.command.splice(1, 2)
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
    await check(lost.body, session)
  } finally {
    await harness.cleanup()
  }
}
