import {
  CODING_MODEL_UNAVAILABLE, CODING_MODEL_UNAVAILABLE_MESSAGE,
} from '@nessie/executor-protocol'
import { buildAgentEnvironment, runCommand } from './agent-env.js'
import { CodingBridgeError } from './bridge-tools.js'
import { highestComparableAllowance } from './connection-allowance.js'
import type { CodingAgentConfig, LoadedCodingSessionsConfig } from './config.js'
import { readProviderCatalog } from './model-catalog.js'
import { codingProfiles } from './profile-environment.js'
import { claudeStatusPrincipal, type ProfileObservation } from './profile-identity.js'
import { offeredCodingModel, requestedCodingChoice } from './session-choice.js'
import type { StructuredCodingAgentName } from './types.js'

/** Owner-only session metadata. The bridge exposes only the selection reason. */
export type CodingProfilePin = {
  key: string
  identity: string
  selection: 'only_eligible' | 'highest_comparable' | 'unknown'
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
      model: model.resolvedModel ?? model.id }
  }))
  const eligible = choices.filter(candidate => candidate !== undefined)
  if (!eligible.length && (incomplete || blocked)) {
    throw new CodingBridgeError('coding_session_connection_unavailable', incomplete
      ? 'The computer could not verify an approved login for this session.'
      : 'The provider currently blocks use of the approved connections for this session.')
  }
  if (!eligible.length) throw new CodingBridgeError(CODING_MODEL_UNAVAILABLE, CODING_MODEL_UNAVAILABLE_MESSAGE)
  const [first] = eligible
  const identities = new Set(eligible.map(candidate => candidate.identity))
  const workspaces = eligible.map(candidate => candidate.reading?.workspaceKey)
  const distinct = identities.size === eligible.length && workspaces.every(Boolean)
    && new Set(workspaces).size === eligible.length
  const index = !incomplete && distinct && eligible.every(candidate => candidate.model === first!.model)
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
