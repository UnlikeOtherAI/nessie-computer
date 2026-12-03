import { z } from 'zod'

import { ExecutorCodingSessionOwnerKeySchema, ExecutorCodingSessionSummarySchema } from './executor-coding-sessions.js'
import { ExecutorSessionAnswerSchema, ExecutorSessionRequestListSchema } from './executor-session-requests.js'
import { ExecutorCodingSessionAuthoritySchema, ExecutorManagedSessionEvidenceSchema } from './executor-session-authority.js'
import {
  EXECUTOR_TRANSCRIPT_BATCH_SIZE, EXECUTOR_TRANSCRIPT_PAGE_SIZE, EXECUTOR_TRANSCRIPT_VERSION,
  ExecutorTranscriptCursorSchema, ExecutorTranscriptEventSchema, ExecutorTranscriptSummarySchema,
} from './executor-session-transcript.js'

export const EXECUTOR_TERMINAL_COLS = 120
export const EXECUTOR_TERMINAL_ROWS = 36
export const EXECUTOR_TERMINAL_SCROLLBACK = 500

/** A complete replayable screen, never an escape sequence cut in half. */
export const ExecutorSessionScreenSchema = z.object({
  ansi: z.string().max(256_000),
  cols: z.number().int().min(20).max(240),
  rows: z.number().int().min(5).max(80),
  capturedAt: z.string().datetime(),
  kind: z.enum(['terminal', 'activity']),
}).strict()
export type ExecutorSessionScreen = z.infer<typeof ExecutorSessionScreenSchema>

export const ExecutorSessionViewRequestSchema = z.object({
  sessionId: z.string().uuid(),
  ownerKey: ExecutorCodingSessionOwnerKeySchema,
  codingSessionAuthority: ExecutorCodingSessionAuthoritySchema.optional(),
}).strict()
export type ExecutorSessionViewRequest = z.infer<typeof ExecutorSessionViewRequestSchema>

export const ExecutorSessionMessageSchema = z.object({
  id: z.string().min(1).max(160),
  role: z.enum(['user', 'assistant', 'tool', 'system']),
  at: z.string().datetime().nullable(),
  parts: z.array(z.object({
    kind: z.enum(['text', 'thinking', 'tool_call', 'tool_result']),
    text: z.string().max(16_000),
    name: z.string().max(160).optional(),
  }).strict()).max(32),
}).strict()

export const ExecutorSessionConversationSchema = z.object({
  messages: z.array(ExecutorSessionMessageSchema).max(200),
  truncated: z.boolean(),
  capturedAt: z.string().datetime(),
  sendMode: z.enum(['managed', 'queue', 'push']).nullable(),
  canInterrupt: z.boolean(),
  /** Pending requests first, then recently settled ones so their cards can say what happened. */
  requests: ExecutorSessionRequestListSchema.optional(),
}).strict()
export type ExecutorSessionConversation = z.infer<typeof ExecutorSessionConversationSchema>
export type ExecutorSessionMessage = z.infer<typeof ExecutorSessionMessageSchema>

const transcriptControls = ExecutorSessionConversationSchema.omit({ messages: true, truncated: true })
const transcriptTarget = ExecutorSessionViewRequestSchema.omit({ codingSessionAuthority: true })
export const ExecutorTranscriptUploadSchema = transcriptTarget.extend({
  evidence: ExecutorManagedSessionEvidenceSchema.optional(),
  events: z.array(ExecutorTranscriptEventSchema).max(EXECUTOR_TRANSCRIPT_PAGE_SIZE),
  controls: transcriptControls,
  summary: ExecutorTranscriptSummarySchema,
}).strict()
export type ExecutorTranscriptUpload = z.infer<typeof ExecutorTranscriptUploadSchema>

export const ExecutorTranscriptAckSchema = z.object({
  sessionId: z.string().uuid(), cursor: ExecutorTranscriptCursorSchema,
}).strict()

export const ExecutorSessionViewFrameSchema = ExecutorSessionViewRequestSchema.extend({
  screen: ExecutorSessionScreenSchema.nullable(),
  conversation: ExecutorSessionConversationSchema.nullable().optional(),
}).strict()

export const ExecutorSessionInventorySchema = z.object({
  id: z.string().uuid(), observedAt: z.string().datetime(), complete: z.boolean(),
  scanStartedAt: z.string().datetime().optional(), // Lower bound for the managed rows, kept across pages and retries.
  scanComplete: z.boolean().optional(), // Older scanners did not verify managed closure.
  verifiedScanComplete: z.boolean().optional(),
}).strict()

export const ExecutorSessionInventoryPageSchema = z.object({
  sessions: z.array(ExecutorCodingSessionSummarySchema).max(32),
  inventory: ExecutorSessionInventorySchema,
  nextCursor: z.string().max(100).nullable(),
}).strict()
export type ExecutorSessionInventoryPage = z.infer<typeof ExecutorSessionInventoryPageSchema>

export const ExecutorSessionActionKindSchema = z.enum(['managed', 'queue', 'push', 'interrupt', 'answer'])
export type ExecutorSessionActionKind = z.infer<typeof ExecutorSessionActionKindSchema>

/** Input carries a message, an answer carries an answer, an interrupt carries neither. */
type ActionShape = { kind: ExecutorSessionActionKind; message?: string; answer?: unknown }
const refineAction = (value: ActionShape, ctx: z.RefinementCtx) => {
  const sends = value.kind === 'managed' || value.kind === 'queue' || value.kind === 'push'
  if (sends !== Boolean(value.message?.trim())) {
    ctx.addIssue({ code: 'custom', message: 'A message is required only for sending input.' })
  }
  if ((value.kind === 'answer') !== (value.answer !== undefined)) {
    ctx.addIssue({ code: 'custom', message: 'An answer is required only for answering a request.' })
  }
}

export const ExecutorSessionActionBodySchema = z.object({
  id: z.string().uuid(), kind: ExecutorSessionActionKindSchema,
  message: z.string().min(1).max(32_000).optional(),
  answer: ExecutorSessionAnswerSchema.optional(),
}).strict().superRefine(refineAction)
export const ExecutorSessionActionSchema = ExecutorSessionViewRequestSchema.extend({
  id: z.string().uuid(), kind: ExecutorSessionActionKindSchema,
  message: z.string().min(1).max(32_000).optional(),
  answer: ExecutorSessionAnswerSchema.optional(),
  expiresAt: z.string().datetime(),
}).strict().superRefine(refineAction)
export const ExecutorSessionActionReceiptSchema = z.object({
  id: z.string().uuid(), state: z.enum(['accepted', 'failed', 'outcome_unknown']),
  code: z.string().regex(/^[a-z0-9_]{1,100}$/u),
}).strict()
export const ExecutorSessionActionStatusSchema = z.object({
  id: z.string().uuid(), state: z.enum(['pending', 'accepted', 'failed', 'outcome_unknown', 'expired']),
  code: z.string().nullable(),
}).strict()
export type ExecutorSessionAction = z.infer<typeof ExecutorSessionActionSchema>
export type ExecutorSessionActionReceipt = z.infer<typeof ExecutorSessionActionReceiptSchema>
export type ExecutorSessionActionBody = z.infer<typeof ExecutorSessionActionBodySchema>

export const ExecutorSessionViewExchangeSchema = z.object({
  executorId: z.string().uuid(),
  connectionEpoch: z.string().regex(/^\d+$/),
  observedAt: z.string().datetime(),
  frames: z.array(ExecutorSessionViewFrameSchema).max(8),
  sessions: z.array(ExecutorCodingSessionSummarySchema).max(32).optional(),
  inventory: ExecutorSessionInventorySchema.optional(),
  receipts: z.array(ExecutorSessionActionReceiptSchema).max(8).optional(),
  conversationVersion: z.literal(1).optional(),
  transcripts: z.array(ExecutorTranscriptUploadSchema).max(EXECUTOR_TRANSCRIPT_BATCH_SIZE).optional(),
  signature: z.string().min(1).max(256),
}).strict()
export type ExecutorSessionViewExchange = z.infer<typeof ExecutorSessionViewExchangeSchema>

export const ExecutorSessionViewOffersSchema = z.object({
  requests: z.array(ExecutorSessionViewRequestSchema).max(8),
  inventoryScanStart: z.literal(true).optional(),
  actions: z.array(ExecutorSessionActionSchema).max(8).optional(),
  transcriptVersion: z.literal(EXECUTOR_TRANSCRIPT_VERSION).optional(),
  transcriptAcks: z.array(ExecutorTranscriptAckSchema).max(EXECUTOR_TRANSCRIPT_BATCH_SIZE).optional(),
}).strict()

export const ExecutorSessionViewResponseSchema = z.object({
  screen: ExecutorSessionScreenSchema.nullable(),
  conversation: ExecutorSessionConversationSchema.nullable().optional(),
  online: z.boolean(),
  session: ExecutorCodingSessionSummarySchema.omit({ ownerKey: true }),
  canShare: z.boolean(),
  canInteract: z.boolean().optional(),
  executorLabel: z.string().optional(),
  transcriptVersion: z.literal(EXECUTOR_TRANSCRIPT_VERSION).optional(),
}).strict()

const HostSessionSummarySchema = ExecutorCodingSessionSummarySchema.omit({ ownerKey: true })
export const ExecutorHostSessionListSchema = z.array(HostSessionSummarySchema.extend({
  executorId: z.string().uuid(), executorLabel: z.string(), shared: z.boolean(),
}).strict()).max(200)

export const ExecutorSessionSharesSchema = z.array(z.object({
  userId: z.string().uuid(), displayName: z.string().nullable(), email: z.string(),
}).strict())
