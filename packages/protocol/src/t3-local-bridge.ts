import { z } from 'zod'
import { T3LocalThreadIdSchema as threadId } from './t3-local-sessions.js'

const id = z.string().min(1).max(1024)
const commandId = z.string().min(1).max(160)
const modelSelection = z.object({
  instanceId: id, model: id,
  options: z.array(z.object({ id, value: z.union([z.string().max(1024), z.boolean()]) }).strict()).max(40).optional(),
}).strict()
const operation = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('message.dispatch'), commandId, threadId, messageId: commandId,
    createdBy: z.literal('user'), creationSource: z.literal('web'),
    text: z.string().min(1).max(32_000), attachments: z.array(z.never()).max(0),
    deliveryIntent: z.enum(['auto', 'steer']),
    modelSelection: modelSelection.optional(),
    dispatchMode: z.union([
      z.object({ type: z.enum(['queue_after_active', 'start_immediately']) }).strict(),
      z.object({ type: z.literal('steer_active'), targetRunId: id }).strict(),
    ]),
  }).strict(),
  z.object({
    type: z.literal('run.interrupt'), commandId, threadId, runId: id, reason: z.string().max(500).optional(),
  }).strict(),
  z.object({
    type: z.literal('runtime-request.respond'), commandId, threadId, requestId: id,
    decision: z.enum(['accept', 'acceptForSession', 'acceptAlways', 'decline', 'cancel']).optional(),
    feedback: z.string().max(4000).optional(),
    answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
  }).strict(),
  z.object({ type: z.literal('thread.model-selection.set'), commandId, threadId, modelSelection }).strict(),
  z.object({
    type: z.literal('thread.runtime-mode.set'), commandId, threadId,
    runtimeMode: z.enum(['approval-required', 'auto-accept-edits', 'auto', 'full-access']),
  }).strict(),
  z.object({ type: z.literal('thread.user-input.dismiss'), commandId, threadId, requestId: id }).strict(),
])

// The paired computer accepts only these thread operations. The host resolves
// the working directory and checkpoint itself. No client-supplied paths or RPCs.
export const T3LocalBridgeOperationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('bounded_snapshot'), threadId, includeConfig: z.boolean().optional() }).strict(),
  z.object({
    kind: z.literal('history_page'), threadId, cursor: z.string().min(1).max(4096),
    view: z.enum(['conversation', 'activity', 'work']).optional(), throughEntryId: id.optional(),
  }).strict(),
  z.object({ kind: z.literal('turn_item'), threadId, itemId: id }).strict(),
  z.object({ kind: z.literal('dispatch'), command: operation }).strict(),
  z.object({
    kind: z.literal('favorites'), threadId,
    changes: z.array(z.object({ provider: id, model: id, favorite: z.boolean() }).strict()).min(1).max(20),
  }).strict(),
  z.object({ kind: z.literal('force_stop'), threadId }).strict(),
  z.object({ kind: z.literal('diff'), threadId }).strict(),
  z.object({ kind: z.literal('workspace'), threadId }).strict(),
])
export type T3LocalBridgeOperation = z.infer<typeof T3LocalBridgeOperationSchema>

export const T3LocalBridgeRequestSchema = z.object({
  id: z.string().uuid(),
  environmentId: z.string().uuid(),
  expiresAt: z.number().int().positive(),
  operation: T3LocalBridgeOperationSchema,
}).strict()
export type T3LocalBridgeRequest = z.infer<typeof T3LocalBridgeRequestSchema>

export const T3LocalBridgeReplySchema = z.discriminatedUnion('ok', [
  z.object({
    id: z.string().uuid(), ok: z.literal(true), status: z.literal(200),
    payloadGzip: z.string().min(1).max(2_097_152).regex(/^[A-Za-z0-9_-]+$/u),
  }).strict(),
  z.object({
    id: z.string().uuid(), ok: z.literal(false), status: z.number().int().min(400).max(599),
    error: z.string().min(1).max(512), code: z.string().min(1).max(120),
  }).strict(),
])
export type T3LocalBridgeReply = z.infer<typeof T3LocalBridgeReplySchema>

export const T3LocalBridgeReportSchema = z.object({
  ready: z.boolean(),
  environmentId: z.string().uuid().optional(),
  reply: T3LocalBridgeReplySchema.optional(),
}).strict()
export type T3LocalBridgeReport = z.infer<typeof T3LocalBridgeReportSchema>
