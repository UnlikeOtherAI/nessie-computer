import { AgentStartError, type AgentDriverContext } from './agent-process.js'
import { CodexRequestFailed, type CodexAppConnection } from './codex-app-connection.js'
import { runCommand } from './agent-env.js'
import { codexCodingPrincipal } from './profile-identity.js'
import type { SessionEffectAuthority } from './session-effect-authority.js'

const record = (value: unknown): value is Record<string, unknown> => (
  !!value && typeof value === 'object' && !Array.isArray(value)
)

/** Git author and committer identities are local, reviewed workspace metadata. */
const redactGitIdentities = async (context: AgentDriverContext): Promise<void> => {
  const identities = await Promise.all(['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT'].map(name =>
    runCommand('git', ['var', name], { cwd: context.folder, env: context.env, timeoutMs: 1_000, maxBytes: 8_192 })))
  for (const identity of identities) {
    if (identity.code !== 0) continue
    const fields = /^([^<\r\n]+) <([^<>\r\n]+)> \d+ [+-]\d{4}$/u.exec(identity.stdout.trim())
    if (fields) context.projector.redact([fields[1]?.trim(), fields[2]])
  }
}

export const codexIdentity = (context: AgentDriverContext) => {
  const checkPrincipal = (identity: unknown): string | undefined => {
    const principal = codexCodingPrincipal(identity)
    if (context.profileIdentity) {
      if (!principal) throw new AgentStartError('agent_connection_unverified')
      if (principal !== context.profileIdentity) throw new AgentStartError('agent_connection_changed')
    }
    return principal
  }

  const readIdentity = (connection: CodexAppConnection, effect?: SessionEffectAuthority) =>
    connection.request('account/read', { refreshToken: false }, effect, context.profileIdentity ? 3_000 : 1_000)
      .catch((error: unknown) => {
        if (error instanceof CodexRequestFailed) return undefined
        throw error
      })

  const identify = async (connection: CodexAppConnection, effect?: SessionEffectAuthority) => {
    const identity = await readIdentity(connection, effect)
    const principal = checkPrincipal(identity)
    // Account metadata can be absent for a working login. Only a provider
    // refusal during a real operation establishes a sign-in failure.
    if (record(identity) && record(identity.account) && identity.account.type === 'chatgpt') {
      context.projector.redact([identity.account.email, identity.account.workspaceName])
    }
    if (!context.isolated) await redactGitIdentities(context).catch(() => undefined)
    return principal
  }
  return { identify, checkPrincipal, readIdentity }
}
