import { homedir } from 'node:os'
import { join } from 'node:path'
import { AgentStartError } from './agent-process.js'
import type { CodingAgentConfig } from './config.js'
import { providerCommand } from './model-catalog.js'
import { claudeProfileStatus, type CodingProfilePin } from './profile-choice.js'
import { codingProfiles } from './profile-environment.js'
import type { StructuredCodingAgentName } from './types.js'

type Original = Pick<CodingProfilePin, 'key' | 'identity'>

export const hostCodingProfile = async (
  agent: StructuredCodingAgentName, configured: CodingAgentConfig, command: string[], env: Record<string, string>,
  cwd: string, pin: CodingProfilePin | undefined, original: Original | undefined, remember: (route: Original) => void,
) => {
  if (configured.accountProfiles && !pin && !original) throw new AgentStartError('agent_connection_recovery_required')
  const expected = pin ?? original
  if (!providerCommand(agent, command)) {
    if (expected) throw new AgentStartError('agent_connection_unverified')
    return { env }
  }
  const variable = agent === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'
  const implicit = Object.entries(env).find(([name]) => name.toUpperCase() === variable)?.[1]
    || join(homedir(), agent === 'claude' ? '.claude' : '.codex')
  const profiles = await codingProfiles(agent, configured.accountProfiles ?? [implicit], env)
  const profile = expected ? profiles.find(candidate => candidate.key === expected.key) : profiles[0]
  if (!profile) {
    if (expected) throw new AgentStartError('agent_connection_recovery_required')
    return { env }
  }
  // A legacy default still uses its original environment. Observing it does not select a new home.
  const launchEnv = configured.accountProfiles ? profile.env : env
  const auth = agent === 'claude' ? await claudeProfileStatus(command, launchEnv, cwd) : undefined
  if (agent === 'claude' && expected) {
    if (!auth?.identity || !auth.principal) throw new AgentStartError('agent_connection_unverified')
    if (auth.identity !== expected.identity) throw new AgentStartError('agent_connection_changed')
  }
  let identity = expected?.identity
  let principal = agent === 'claude' ? auth?.principal : identity
  return { env: launchEnv, directory: profile.directory,
    get currentPrincipal() { return principal },
    observe: (observed: string) => {
      if (identity || (agent === 'claude' && (!auth?.identity || auth.principal !== observed))) return
      identity = agent === 'claude' ? auth!.identity : observed
      principal = observed
      remember({ key: profile.key, identity: identity! })
    },
    verifyOrganization: agent !== 'claude' ? undefined : async () => {
      if (!identity) return false
      const current = await claudeProfileStatus(command, launchEnv, cwd)
      if (!current.identity || !current.principal) throw new AgentStartError('agent_connection_unverified')
      if (current.identity !== identity || current.principal !== principal) throw new AgentStartError('agent_connection_changed')
      return true
    },
  }
}
