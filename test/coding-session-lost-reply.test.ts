import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { loseTicketStartReply } from './coding-session-lost-reply-fixture.js'

test('a ticket host survives a dropped start reply with its original command claim', async () => {
  await loseTicketStartReply(randomUUID(), `sha256:${'a'.repeat(64)}`)
})
