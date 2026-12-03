import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { withLostTicketStartReply } from './coding-session-lost-reply-fixture.js'

test('a dropped start reply preserves the original ticket host and lets a queued role retry', async () => {
  await withLostTicketStartReply(randomUUID(), `sha256:${'a'.repeat(64)}`,
    { agent: 'claude', root: 'work', prompt: 'Review this change' }, async () => {})
})
