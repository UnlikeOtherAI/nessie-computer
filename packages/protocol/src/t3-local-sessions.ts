import { z } from 'zod'

// Only top-level session metadata. Reports never supply a URL, transcript,
// working directory, token or authority to act on a thread.
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
export const T3LocalSnapshotSchema = z.object({
  environmentId: z.string().uuid(),
  rows: z.array(z.object({
    id: z.string().max(512).regex(/^[A-Za-z0-9_][A-Za-z0-9_.:%-]*$/u),
    title: z.string().max(280),
    updatedAt: z.string().datetime(),
    running: z.boolean(),
  }).strict()).max(1000),
  more: z.boolean(),
}).strict()
export type T3LocalSnapshot = z.infer<typeof T3LocalSnapshotSchema>

export const T3SessionsRequestSchema = z.object({ key: z.string().uuid(), digest: digest.optional() }).strict()
export type T3SessionsRequest = z.infer<typeof T3SessionsRequestSchema>
export const T3SessionsReportSchema = T3SessionsRequestSchema.extend({
  digest, snapshot: T3LocalSnapshotSchema.optional(),
})
export type T3SessionsReport = z.infer<typeof T3SessionsReportSchema>
