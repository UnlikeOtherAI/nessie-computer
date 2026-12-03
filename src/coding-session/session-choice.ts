import {
  CODING_MODEL_UNAVAILABLE, CODING_MODEL_UNAVAILABLE_MESSAGE, CodingModelIdSchema,
  type ExecutorCodingModel, type ExecutorCodingModelCatalog,
} from '@nessie/executor-protocol'
import { CodingBridgeError, invalidArguments } from './bridge-tools.js'
import { codingAgentChoices, type CodingAgentConfig, type CodingEffort } from './config.js'
import { codingModelPolicy } from './model-catalog.js'
import type { CodingSessionMeta, StructuredCodingAgentName } from './types.js'

/**
 * The model and thinking effort a Claude Code or Codex session runs with.
 *
 * A start may name either, and each must be one the owner allowed for that
 * agent (`codingAgentChoices`: the configured model and `models`, and
 * `efforts` or the default levels); absent, the agent runs its configured
 * model, or its CLI's own, at the CLI's own effort. The choice is written to
 * the session's metadata once, and every host checks it against the reviewed
 * configuration again before it starts or resumes the agent, so a model the
 * owner has since withdrawn never runs again.
 */

const LABELS: Record<StructuredCodingAgentName, string> = { claude: 'Claude Code', codex: 'Codex' }

export type CodingSessionChoice = { model?: string; effort?: CodingEffort }

const chosen = (
  value: unknown, name: 'model' | 'effort', allowed: readonly string[], agent: StructuredCodingAgentName,
): string | undefined => {
  if (value === undefined) return undefined
  if (typeof value === 'string' && allowed.includes(value)) return value
  const fallback = name === 'model' ? 'its configured model' : 'its default effort'
  return invalidArguments(allowed.length === 0
    ? `This computer allows no ${name} choice for ${LABELS[agent]}: leave ${name} out to use ${fallback}.`
    : `${name} must be one this computer allows for ${LABELS[agent]}: ${allowed.join(', ')}. `
      + `Leave it out to use ${fallback}.`)
}

/** A start's `model` and `effort`, refused unless the owner allowed them for this agent. */
export const startChoice = (
  agent: StructuredCodingAgentName, configured: CodingAgentConfig, args: Record<string, unknown>,
): CodingSessionChoice => {
  const allowed = codingAgentChoices(configured)
  const model = chosen(args.model, 'model', allowed.models, agent)
  const effort = chosen(args.effort, 'effort', allowed.efforts, agent) as CodingEffort | undefined
  return { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) }
}

/** Check the owner's model and effort policy before probing any connection. */
export const requestedCodingChoice = (
  agent: StructuredCodingAgentName, configured: CodingAgentConfig, args: Record<string, unknown>,
): CodingSessionChoice => {
  const policy = codingModelPolicy(configured)
  const model = policy.models === undefined
    ? (args.model === undefined ? undefined : CodingModelIdSchema.safeParse(args.model).data
      ?? invalidArguments('model must be a model ID from this computer’s catalog.'))
    : chosen(args.model, 'model', policy.models, agent)
  const effort = chosen(args.effort, 'effort', policy.efforts, agent) as CodingEffort | undefined
  return { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) }
}

export const offeredCodingModel = (models: readonly ExecutorCodingModel[], choice: CodingSessionChoice) => {
  const row = choice.model === undefined ? models.find(entry => entry.isDefault)
    : models.find(entry => entry.id === choice.model && entry.selectable)
  return choice.effort && !row?.efforts?.some(entry => entry.level === choice.effort && entry.selectable !== false)
    ? undefined : row
}

/** Check before claiming or writing a start. Only a refusal here is safe to retry with a new choice. */
export const startDiscoveredChoice = async (
  agent: StructuredCodingAgentName, configured: CodingAgentConfig, args: Record<string, unknown>,
  catalog: (refresh?: boolean) => Promise<ExecutorCodingModelCatalog>,
): Promise<CodingSessionChoice> => {
  const selection = requestedCodingChoice(agent, configured, args)
  const { model, effort } = selection
  const offered = (await catalog(true)).providers[agent]
  const reject = (): never => {
    throw new CodingBridgeError(CODING_MODEL_UNAVAILABLE, CODING_MODEL_UNAVAILABLE_MESSAGE)
  }
  if (offered?.status === 'unavailable') return reject()
  if (offered?.status !== 'listed') {
    // Preserve manually reviewed choices for custom installations with no discovery interface.
    const legacyCustom = offered?.reason === 'unsupported_interface' && !configured.discoverModels
    if (!legacyCustom && (model || effort)) return reject()
    return selection
  }
  const row = offeredCodingModel(offered.models, selection)
  if (!row && (model || codingModelPolicy(configured).defaultModel || effort)) {
    return reject()
  }
  return selection
}

/**
 * What a session's agent launches with: its recorded choice laid over the
 * configuration, or `undefined` when the reviewed configuration no longer
 * allows that choice.
 */
export const launchChoice = (
  configured: CodingAgentConfig, meta: Pick<CodingSessionMeta, 'model' | 'effort'>,
): CodingSessionChoice | undefined => {
  const allowed = codingModelPolicy(configured)
  if (meta.model !== undefined && allowed.models && !allowed.models.includes(meta.model)) return undefined
  if (meta.effort !== undefined && !allowed.efforts.includes(meta.effort)) return undefined
  return {
    ...(meta.model === undefined ? {} : { model: meta.model }),
    ...(meta.effort === undefined ? {} : { effort: meta.effort }),
  }
}
