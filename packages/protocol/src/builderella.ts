import { z } from 'zod'

// The heartbeat carries the route to a local fleet and opaque, short-lived
// dashboard exchanges. The daemon and the dashboard own the plaintext.
const encoded = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/)
export const BuilderellaHostSchema = z.object({
  fleetId: z.string().regex(/^flt_[a-f0-9]{32}$/),
  publicKey: encoded(87).length(87),
}).strict()
export const BuilderellaRequestSchema = BuilderellaHostSchema.extend({
  id: z.string().uuid(),
  expiresAt: z.number().int().positive(),
  clientKey: encoded(87).length(87),
  payload: encoded(32_768),
})
export const BuilderellaReplySchema = z.object({
  id: z.string().uuid(),
  payload: encoded(524_288),
}).strict()
export const BuilderellaReportSchema = BuilderellaHostSchema.extend({
  reply: BuilderellaReplySchema.optional(),
})
export type BuilderellaHost = z.infer<typeof BuilderellaHostSchema>
export type BuilderellaRequest = z.infer<typeof BuilderellaRequestSchema>
export type BuilderellaReply = z.infer<typeof BuilderellaReplySchema>
export type BuilderellaReport = z.infer<typeof BuilderellaReportSchema>
