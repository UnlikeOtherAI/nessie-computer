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

// T3 Code ThreadGroup carries its colour on the icon. Expose that colour separately for compact rows.
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
export const T3ThreadGroupIconSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('emoji'), emoji: z.string().min(1).max(32) }).strict(),
  z.object({ kind: z.literal('monogram'),
    text: z.string().trim().max(32).regex(/^[\p{L}\p{N}][\p{L}\p{N}\p{M}\u200c\u200d]*$/u)
      .refine(text => [...graphemes.segment(text)].length <= 2, 'Use at most two characters.'),
    color: T3LocalProjectIconColorSchema }).strict(),
  z.object({ kind: z.literal('lucide'), name: z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
    color: T3LocalProjectIconColorSchema }).strict(),
])
export const T3ThreadGroupNameSchema = z.string().trim().min(1).max(80).regex(/^[^\p{Cc}]+$/u)
export const T3ThreadGroupSchema = z.object({
  id: z.string().max(64).regex(/^[A-Za-z0-9_-]+$/u),
  name: T3ThreadGroupNameSchema,
  color: T3LocalProjectIconColorSchema.optional(),
  icon: T3ThreadGroupIconSchema.optional(),
}).strict()
export type T3ThreadGroup = z.infer<typeof T3ThreadGroupSchema>

export const T3ThreadOrganizeSchema = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['pin', 'unpin', 'unsnooze', 'settle', 'unsettle', 'archive', 'unarchive']),
    retire: z.literal(true).optional() }).strict(),
  z.object({ action: z.literal('snooze'), snoozedUntil: z.string().datetime({ offset: true })
    .transform(value => new Date(value).toISOString()) }).strict(),
  z.object({ action: z.literal('group'), group: T3ThreadGroupSchema }).strict(),
  z.object({ action: z.literal('create_group'), name: T3ThreadGroupNameSchema }).strict(),
  z.object({ action: z.literal('ungroup') }).strict(),
])
export type T3ThreadOrganize = z.infer<typeof T3ThreadOrganizeSchema>

export const isT3GroupAction = (action: T3ThreadOrganize['action']): boolean =>
  action === 'group' || action === 'ungroup' || action === 'create_group'

export function t3OrganizeCall(threadId: string, input: Exclude<T3ThreadOrganize, { action: 'create_group' }>) {
  if (input.action === 'group') {
    const { id, name, icon } = input.group
    const group = { id, name, ...(icon ? { icon } : {}) }
    return { name: 't3_thread_group' as const, arguments: { threadId, action: 'group', group } }
  }
  if (input.action === 'ungroup') {
    return { name: 't3_thread_group' as const, arguments: { threadId, action: 'ungroup' } }
  }
  return { name: 't3_thread_organize' as const, arguments: { threadId, action: input.action,
    ...(input.action === 'snooze' ? { snoozedUntil: input.snoozedUntil } : {}) } }
}

export const T3ThreadOrganizeErrorSchema = z.enum([
  'groups_unsupported', 'organize_unsupported', 'offline', 'denied', 'gone', 'working', 'ticket_hold', 'refused', 'unknown',
  'groups_disabled', 'access_too_low', 'busy', 'approval', 'archived', 'group_changed', 'not_sent',
])
export type T3ThreadOrganizeError = z.infer<typeof T3ThreadOrganizeErrorSchema>
export const T3ThreadGroupsAvailabilitySchema = z.enum(['enabled', 'disabled', 'unsupported'])

export const T3TicketHoldSchema = z.object({ taskId: z.string().uuid(), key: z.string() }).strict()
export const T3ThreadOrganizeAccessSchema = z.object({
  canOrganize: z.boolean(),
  supportsGroups: z.boolean(),
  groupsAvailability: T3ThreadGroupsAvailabilitySchema.optional(),
  supportsArchive: z.boolean(),
  ticketHold: T3TicketHoldSchema.nullable(),
}).strict()

export const T3LocalThreadSectionSchema = z.enum(['pinned', 'active', 'working', 'snoozed', 'settled', 'archived'])
export type T3LocalThreadSection = z.infer<typeof T3LocalThreadSectionSchema>

export const T3LocalThreadIdSchema = z.string().max(512).regex(/^[A-Za-z0-9_][A-Za-z0-9_.:%-]*$/u)
export const T3LocalSessionRowSchema = z.object({
  id: T3LocalThreadIdSchema,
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
  archivedAt: z.string().datetime().nullable().optional(),
  settled: z.boolean().optional(),
  archived: z.boolean().optional(),
  pinned: z.boolean().optional(),
  snoozed: z.boolean().optional(),
  group: T3ThreadGroupSchema.nullable().optional(),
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
export const T3ThreadOrganizeStateSchema = T3LocalSessionRowSchema.pick({
  settledAt: true, archivedAt: true, snoozedUntil: true, group: true,
  settled: true, archived: true, pinned: true, pinnedAt: true, snoozed: true,
})
export type T3ThreadOrganizeState = z.infer<typeof T3ThreadOrganizeStateSchema>
export const T3SessionOrganizeRowSchema = T3LocalSessionRowSchema.extend(T3ThreadOrganizeAccessSchema.partial().shape)
export const T3SnapshotSequenceSchema = z.string().max(20).regex(/^\d+$/u)
export const T3ThreadOrganizeResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), observedAt: z.string().datetime(), row: T3SessionOrganizeRowSchema,
    snapshotSequence: T3SnapshotSequenceSchema.optional() }).strict(),
  z.object({ ok: z.literal(false), code: T3ThreadOrganizeErrorSchema,
    ticketHold: T3TicketHoldSchema.optional(), row: T3SessionOrganizeRowSchema.optional(),
    reason: z.string().max(240).optional(), snapshotSequence: T3SnapshotSequenceSchema.optional() }).strict(),
])
export type T3ThreadOrganizeResult = z.infer<typeof T3ThreadOrganizeResultSchema>

export const T3LocalSnapshotSchema = z.object({
  environmentId: z.string().uuid(),
  rows: z.array(T3LocalSessionRowSchema).max(1000),
  more: z.boolean(),
  observedAt: z.string().datetime().optional(),
  supportsArchive: z.boolean().optional(),
  supportsOrganize: z.boolean().optional(),
  supportsGroups: z.boolean().optional(),
  groupsAvailability: T3ThreadGroupsAvailabilitySchema.optional(),
}).strict()
export type T3LocalSnapshot = z.infer<typeof T3LocalSnapshotSchema>

const legacyRow = T3LocalSessionRowSchema.omit({
  archivedAt: true, settled: true, archived: true, pinned: true, snoozed: true, group: true, section: true,
}).extend({ section: T3LocalThreadSectionSchema.exclude(['archived']).optional() })

// Exact pre-organize wire projection. Extra keys would reject the entire heartbeat.
export const legacyT3LocalSnapshot = (snapshot: T3LocalSnapshot) => ({
  environmentId: snapshot.environmentId, more: snapshot.more,
  rows: snapshot.rows.filter(row => !row.archived && row.section !== 'archived')
    .map(row => legacyRow.strip().parse(row)),
})

export const t3LocalSnapshotContents = ({ observedAt: _observedAt, ...snapshot }: T3LocalSnapshot) => snapshot
export const foldT3ThreadGroupName = (name: string) => name.trim().normalize('NFC').toLowerCase()

export const T3LocalOrganizeRequestSchema = z.object({
  id: z.string().uuid(), environmentId: z.string().uuid(), threadId: T3LocalThreadIdSchema,
  expiresAt: z.string().datetime(), remainingMs: z.number().int().positive().max(45_000).optional(),
  input: T3ThreadOrganizeSchema,
}).strict()
export type T3LocalOrganizeRequest = z.infer<typeof T3LocalOrganizeRequestSchema>
export const T3LocalOrganizeReceiptSchema = z.object({
  id: z.string().uuid(),
  result: T3ThreadOrganizeResultSchema,
}).strict()
export type T3LocalOrganizeReceipt = z.infer<typeof T3LocalOrganizeReceiptSchema>
export const T3SessionsRequestSchema = z.object({
  key: z.string().uuid(), digest: digest.optional(), organize: T3LocalOrganizeRequestSchema.optional(),
}).strict()
export type T3SessionsRequest = z.infer<typeof T3SessionsRequestSchema>
export const T3SessionsReportSchema = z.object({
  key: z.string().uuid(), digest, snapshot: T3LocalSnapshotSchema.optional(),
  organized: T3LocalOrganizeReceiptSchema.optional(),
}).strict()
export type T3SessionsReport = z.infer<typeof T3SessionsReportSchema>
