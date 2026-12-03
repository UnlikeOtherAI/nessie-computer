import { createHash } from 'node:crypto'
import {
  CODING_MODEL_UNAVAILABLE, CODING_MODEL_UNAVAILABLE_MESSAGE, type ExecutorSubscription,
} from '@nessie/executor-protocol'
import { buildAgentEnvironment } from './agent-env.js'
import { CodingBridgeError } from './bridge-tools.js'
import { highestComparableAllowance } from './connection-allowance.js'
import type { CodingAgentConfig, LoadedCodingSessionsConfig } from './config.js'
import { readProviderCatalog } from './model-catalog.js'
import { codingProfiles } from './profile-environment.js'
import { offeredCodingModel, requestedCodingChoice } from './session-choice.js'
import type { StructuredCodingAgentName } from './types.js'

/** Owner-only session metadata. The bridge exposes only the selection reason. */
export type CodingProfilePin = {
  key: string
  identity: string
  selection: 'only_eligible' | 'highest_comparable' | 'unknown'
}

const identityKey = (reading: ExecutorSubscription | undefined) => reading?.accountKey && reading.workspaceKey
  ? createHash('sha256').update(JSON.stringify([reading.provider, reading.accountKey, reading.workspaceKey]))
    .digest('hex')
  : undefined

export const startProfileChoice = async (
  agent: StructuredCodingAgentName, loaded: LoadedCodingSessionsConfig, configured: CodingAgentConfig,
  args: Record<string, unknown>,
) => {
  const choice = requestedCodingChoice(agent, configured, args)
  const env = await buildAgentEnvironment({ config: loaded.config.agentEnv })
  const profiles = await codingProfiles(agent, configured.accountProfiles!, env)
  let incomplete = profiles.length !== configured.accountProfiles!.length
  const choices = await Promise.all(profiles.map(async profile => {
    let reading: ExecutorSubscription | undefined
    const catalog = await readProviderCatalog(agent, configured, profile.env, value => { reading = value })
      .catch(() => ({ status: 'unknown' as const }))
    if (catalog.status === 'unavailable') return
    const identity = identityKey(reading)
    if (catalog.status !== 'listed' || !identity) { incomplete = true; return }
    const model = offeredCodingModel(catalog.models, choice)
    if (!model) return
    return { key: profile.key, identity, reading, model: model.resolvedModel ?? model.id }
  }))
  const eligible = choices.filter(candidate => candidate !== undefined)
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

/** Each prompt stays on the selected login, including after idle teardown and host recovery. */
export const verifyPinnedProfile = async (
  agent: StructuredCodingAgentName, configured: CodingAgentConfig, env: NodeJS.ProcessEnv, pin: CodingProfilePin,
): Promise<boolean> => {
  let reading: ExecutorSubscription | undefined
  const catalog = await readProviderCatalog(agent, configured, env, value => { reading = value }).catch(() => undefined)
  return catalog?.status === 'listed' && identityKey(reading) === pin.identity
}
