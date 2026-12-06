import { z } from 'zod'

export const EXECUTOR_TRANSCRIPT_VERSION = 2
export const EXECUTOR_TRANSCRIPT_EVENT_TEXT = 16_000
export const EXECUTOR_TRANSCRIPT_PAGE_SIZE = 32
export const EXECUTOR_TRANSCRIPT_BATCH_SIZE = 4
export const ExecutorTranscriptCursorSchema = z.number().int().min(0).max(2_147_483_647)
const text = z.string().max(EXECUTOR_TRANSCRIPT_EVENT_TEXT)
const detail = { id: z.string().uuid(), text, name: z.string().max(160).optional(),
  mode: z.enum(['append', 'replace']) }

export const ExecutorTranscriptEntrySchema = z.discriminatedUnion('kind', [
  z.object({ ...detail, kind: z.literal('message'), role: z.enum(['user', 'assistant', 'system']),
    inputId: z.string().uuid().optional() }).strict(),
  z.object({ ...detail, kind: z.literal('thinking') }).strict(),
  z.object({ ...detail, kind: z.literal('tool_call') }).strict(),
  z.object({ ...detail, kind: z.literal('tool_result'), isError: z.boolean().optional() }).strict(),
  z.object({ ...detail, kind: z.literal('file_change') }).strict(),
  z.object({ kind: z.literal('turn_started'), turn: z.number().int().nonnegative() }).strict(),
  z.object({ kind: z.literal('turn_ended'), turn: z.number().int().nonnegative() }).strict(),
])
export type ExecutorTranscriptEntry = z.infer<typeof ExecutorTranscriptEntrySchema>
export const ExecutorTranscriptEventSchema = z.object({
  seq: ExecutorTranscriptCursorSchema.min(1), at: z.string().datetime(), entry: ExecutorTranscriptEntrySchema,
}).strict()
export type ExecutorTranscriptEvent = z.infer<typeof ExecutorTranscriptEventSchema>

export const ExecutorTranscriptSummarySchema = z.object({
  branch: z.string().max(255).nullable().optional(),
  pullRequest: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/u)
    .max(300).nullable().optional(),
  workingSince: z.string().datetime().nullable().optional(),
  model: z.string().max(100).nullable().optional(),
}).strict()
export type ExecutorTranscriptSummary = z.infer<typeof ExecutorTranscriptSummarySchema>

export const ExecutorTranscriptPageSchema = z.object({
  events: z.array(ExecutorTranscriptEventSchema).max(EXECUTOR_TRANSCRIPT_PAGE_SIZE),
  cursor: ExecutorTranscriptCursorSchema, oldest: ExecutorTranscriptCursorSchema, more: z.boolean(),
}).strict()
export type ExecutorTranscriptPage = z.infer<typeof ExecutorTranscriptPageSchema>
