import { z } from 'zod'
import { T3LocalThreadIdSchema } from './t3-local-sessions.js'

// A heartbeat names only registered ticket writers. A reply names a subset
// that needs another read. No commands, child identities or request data.
export const T3_TICKET_WATCH_LIMIT = 64
export const T3TicketWatchSchema = z.object({
  environmentId: z.string().uuid(),
  threadIds: z.array(T3LocalThreadIdSchema).min(1).max(T3_TICKET_WATCH_LIMIT),
}).strict()
export type T3TicketWatch = z.infer<typeof T3TicketWatchSchema>
