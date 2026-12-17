import {
  CODING_MODEL_UNAVAILABLE, CODING_MODEL_UNAVAILABLE_MESSAGE, ExecutorCodingEffortSchema, type ExecutorCodingModel,
} from '@nessie/executor-protocol'
import { buildAgentEnvironment, runCommand } from './agent-env.js'
import { CodingBridgeError } from './bridge-tools.js'
import { highestComparableAllowance } from './connection-allowance.js'
import type { CodingAgentConfig, LoadedCodingSessionsConfig } from './config.js'
import { codingModelPolicy, readProviderCatalog } from './model-catalog.js'
import { codingProfiles } from './profile-environment.js'
import { claudeStatusPrincipal, type ProfileObservation } from './profile-identity.js'
import { offeredCodingModel, requestedCodingChoice, type CodingSessionChoice } from './session-choice.js'
import type { StructuredCodingAgentName } from './types.js'

/** Owner-only session metadata. The bridge exposes only the selection reason. */
export type CodingProfilePin = {
  key: string
  identity: string
  selection: 'only_eligible' | 'highest_comparable' | 'unknown'
}

/** Catalog defaults describe a model. Profile and project settings may change what an omitted
 * choice actually runs. Only compare a tuple the launch fixes and the provider offers. */
export const confirmedAllowanceChoice = (
  agent: StructuredCodingAgentName, configured: CodingAgentConfig,
  choice: CodingSessionChoice, row: ExecutorCodingModel,
): string | undefined => {
  const requested = choice.model ?? codingModelPolicy(configured).defaultModel
  if (!requested) return undefined
  const model = row.resolvedModel ?? (agent === 'codex' && !/^(?:auto|default|latest)$|-latest$/iu.test(requested)
    ? row.id : undefined)
  const flag = configured.args.map(arg => arg === '--effort' || arg.startsWith('--effort=')).lastIndexOf(true)
  const fixed = flag < 0 ? undefined : configured.args[flag] === '--effort'
    ? configured.args[flag + 1] : configured.args[flag]?.slice('--effort='.length)
  const effort = choice.effort ?? ExecutorCodingEffortSchema.safeParse(fixed).data
  if (!model || !effort || !row.efforts?.some(entry => entry.level === effort)) return undefined
  return JSON.stringify([model, effort])
}

export const startProfileChoice = async (
  agent: StructuredCodingAgentName, loaded: LoadedCodingSessionsConfig, configured: CodingAgentConfig,
  args: Record<string, unknown>,
) => {
  const choice = requestedCodingChoice(agent, configured, args)
  const env = await buildAgentEnvironment({ config: loaded.config.agentEnv })
  const profiles = await codingProfiles(agent, configured.accountProfiles!, env)
  let incomplete = profiles.length !== configured.accountProfiles!.length
  let blocked = false
  const choices = await Promise.all(profiles.map(async profile => {
    let evidence: ProfileObservation | undefined
    const catalog = await readProviderCatalog(agent, configured, profile.env, value => { evidence = value })
      .catch(() => ({ status: 'unknown' as const }))
    if (catalog.status === 'unavailable') return
    if (catalog.status !== 'listed') { incomplete = true; return }
    const model = offeredCodingModel(catalog.models, choice)
    if (!model) return
    if (evidence?.blocked) { blocked = true; return }
    if (!evidence?.identity) { incomplete = true; return }
    return { key: profile.key, identity: evidence.identity, reading: evidence.reading,
      bucket: confirmedAllowanceChoice(agent, configured, choice, model) }
  }))
  const eligible = choices.filter(candidate => candidate !== undefined)
  if (!eligible.length && (incomplete || blocked)) {
    throw new CodingBridgeError('coding_session_connection_unavailable', incomplete
      ? 'The computer could not verify an approved login for this session.'
      : 'The provider currently blocks use of the approved connections for this session.')
  }
  if (!eligible.length) throw new CodingBridgeError(CODING_MODEL_UNAVAILABLE, CODING_MODEL_UNAVAILABLE_MESSAGE)
  const bucket = eligible[0]!.bucket
  const identities = new Set(eligible.map(candidate => candidate.identity))
  const workspaces = eligible.map(candidate => candidate.reading?.workspaceKey)
  const distinct = identities.size === eligible.length && workspaces.every(Boolean)
    && new Set(workspaces).size === eligible.length
  const equivalent = bucket !== undefined && eligible.every(candidate => candidate.bucket === bucket)
  const index = !incomplete && distinct && equivalent
    ? highestComparableAllowance(eligible.map(candidate => candidate.reading)) : undefined
  const selected = eligible[index ?? 0]!
  const selection = !incomplete && eligible.length === 1 ? 'only_eligible'
    : index === undefined ? 'unknown' : 'highest_comparable'
  const profilePin: CodingProfilePin = { key: selected.key, identity: selected.identity, selection }
  return { ...choice, profilePin }
}

/** Claude exposes the stable organization ID only on auth status. Compare that in the launch
 * directory, then compare its first-party email and organization to the actual initialized process. */
export const claudeProfileStatus = async (
  command: string[], env: NodeJS.ProcessEnv, cwd: string,
): Promise<{ identity?: string; principal?: string }> => {
  try {
    const status = await runCommand(command[0]!, [...command.slice(1), 'auth', 'status', '--json'],
      { env, cwd, timeoutMs: 4_000, maxBytes: 64 * 1024 })
    return status.code === 0 ? claudeStatusPrincipal(JSON.parse(status.stdout)) : {}
  } catch { return {} }
}
