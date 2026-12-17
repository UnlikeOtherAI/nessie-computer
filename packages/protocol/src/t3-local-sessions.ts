import { z } from 'zod'

// Only top-level session metadata. Reports never supply a URL, transcript,
// working directory, token or authority to act on a thread.
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)

export const T3LocalProjectIconColorSchema = z.enum([
  'gray', 'red', 'orange', 'amber', 'yellow', 'lime', 'green', 'emerald',
  'teal', 'cyan', 'sky', 'blue', 'indigo', 'violet', 'purple', 'fuchsia', 'pink', 'rose',
])
export type T3LocalProjectIconColor = z.infer<typeof T3LocalProjectIconColorSchema>

export const T3LocalProjectIconSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('emoji'), emoji: z.string().min(1).max(16) }).strict(),
  z.object({ kind: z.literal('monogram'), text: z.string().min(1).max(4), color: T3LocalProjectIconColorSchema }).strict(),
  z.object({ kind: z.literal('lucide'), name: z.string().min(1).max(60), color: T3LocalProjectIconColorSchema }).strict(),
])
export type T3LocalProjectIcon = z.infer<typeof T3LocalProjectIconSchema>

export const T3LocalThreadStatusSchema = z.enum([
  'approval', 'input', 'action', 'request', 'preparing', 'working', 'waiting',
  'failed', 'limited', 'done', 'ready', 'woke',
])
export type T3LocalThreadStatus = z.infer<typeof T3LocalThreadStatusSchema>

export const T3LocalThreadSectionSchema = z.enum(['pinned', 'active', 'working', 'snoozed', 'settled'])
export type T3LocalThreadSection = z.infer<typeof T3LocalThreadSectionSchema>

export const T3LocalSessionRowSchema = z.object({
  id: z.string().max(512).regex(/^[A-Za-z0-9_][A-Za-z0-9_.:%-]*$/u),
  title: z.string().max(280),
  updatedAt: z.string().datetime(),
  running: z.boolean(),
  section: T3LocalThreadSectionSchema.optional(),
  status: T3LocalThreadStatusSchema.optional(),
  workingStartedAt: z.string().datetime().nullable().optional(),
  activityAt: z.string().datetime().optional(),
  activeOrderKey: z.string().max(120).nullable().optional(),
  pinnedAt: z.string().datetime().nullable().optional(),
  snoozedUntil: z.string().datetime().nullable().optional(),
  settledAt: z.string().datetime().nullable().optional(),
  projectTitle: z.string().max(120).optional(),
  projectMonogram: z.string().min(1).max(4).optional(),
  projectColor: T3LocalProjectIconColorSchema.optional(),
  projectIcon: T3LocalProjectIconSchema.nullable().optional(),
  isScratch: z.boolean().optional(),
  provider: z.string().max(60).optional(),
  model: z.string().max(120).optional(),
  branch: z.string().max(160).optional(),
  pullRequestCount: z.number().int().nonnegative().max(999).optional(),
  pullRequestState: z.enum(['open', 'merged', 'closed', 'draft']).optional(),
}).strict()
export type T3LocalSessionRow = z.infer<typeof T3LocalSessionRowSchema>

export const T3LocalSnapshotSchema = z.object({
  environmentId: z.string().uuid(),
  rows: z.array(T3LocalSessionRowSchema).max(1000),
  more: z.boolean(),
}).strict()
export type T3LocalSnapshot = z.infer<typeof T3LocalSnapshotSchema>

export const T3SessionsRequestSchema = z.object({ key: z.string().uuid(), digest: digest.optional() }).strict()
export type T3SessionsRequest = z.infer<typeof T3SessionsRequestSchema>
export const T3SessionsReportSchema = T3SessionsRequestSchema.extend({
  digest, snapshot: T3LocalSnapshotSchema.optional(),
})
export type T3SessionsReport = z.infer<typeof T3SessionsReportSchema>
