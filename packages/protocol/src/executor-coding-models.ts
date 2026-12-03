import { z } from 'zod'
import { ExecutorCodingEffortSchema } from './executor-coding-sessions.js'

export const CodingModelIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:\[\]-]{0,99}$/u)
const choiceText = z.string().min(1).max(300)

export const ExecutorCodingModelSchema = z.object({
  id: CodingModelIdSchema,
  resolvedModel: CodingModelIdSchema.optional(),
  displayName: choiceText,
  description: choiceText.optional(),
  isDefault: z.boolean().optional(),
  selectable: z.boolean(),
  efforts: z.array(z.object({
    level: ExecutorCodingEffortSchema, description: choiceText.optional(), selectable: z.boolean().optional(),
  }).strict())
    .max(7).optional(),
  defaultEffort: ExecutorCodingEffortSchema.optional(),
  speedTiers: z.array(z.object({ name: choiceText, description: choiceText.optional() }).strict()).max(8).optional(),
  modalities: z.array(z.enum(['text', 'image'])).max(2).optional(),
  adaptiveThinking: z.boolean().optional(),
  fastMode: z.boolean().optional(),
}).strict()
export type ExecutorCodingModel = z.infer<typeof ExecutorCodingModelSchema>

const providerCatalog = z.discriminatedUnion('status', [
  z.object({ status: z.literal('listed'), models: z.array(ExecutorCodingModelSchema).max(128) }).strict(),
  z.object({ status: z.literal('unavailable'), reason: z.enum(['not_installed', 'signed_out']) }).strict(),
  z.object({ status: z.literal('unknown'), reason: z.literal('unsupported_interface').optional() }).strict(),
])

export const ExecutorCodingModelCatalogSchema = z.object({
  configDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  checkedAt: z.string().datetime(),
  providers: z.object({ claude: providerCatalog.optional(), codex: providerCatalog.optional() }).strict(),
}).strict()
export type ExecutorCodingModelCatalog = z.infer<typeof ExecutorCodingModelCatalogSchema>
export type ExecutorCodingProviderCatalog = z.infer<typeof providerCatalog>

export const CODING_MODEL_UNAVAILABLE = 'coding_session_model_unavailable'
export const CODING_MODEL_UNAVAILABLE_MESSAGE =
  'This start was refused before sending a prompt. Refresh the model choices and choose again.'

// A report is observed every two minutes. Allow one missed sweep without renewing the provider evidence.
export const CODING_MODEL_CATALOG_MAX_AGE_MS = 5 * 60_000

export const freshExecutorCodingModelCatalog = (
  value: unknown, configDigest: string, now = Date.now(),
): ExecutorCodingModelCatalog | undefined => {
  const parsed = ExecutorCodingModelCatalogSchema.safeParse(value)
  if (!parsed.success || parsed.data.configDigest !== configDigest) return undefined
  const age = now - Date.parse(parsed.data.checkedAt)
  return age >= -30_000 && age <= CODING_MODEL_CATALOG_MAX_AGE_MS ? parsed.data : undefined
}
