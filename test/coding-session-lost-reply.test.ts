import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { withLostTicketStartReply } from './coding-session-lost-reply-fixture.js'

test('a ticket host survives a dropped start reply with its original command claim', async () => {
  await withLostTicketStartReply(randomUUID(), `sha256:${'a'.repeat(64)}`,
    { agent: 'claude', root: 'work', prompt: 'Review this change' }, async () => {})
})
