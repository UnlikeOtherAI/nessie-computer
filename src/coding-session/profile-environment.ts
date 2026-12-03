import { realpath, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import type { StructuredCodingAgentName } from './types.js'

export type CodingProfile = { key: string; directory: string; env: Record<string, string> }

/** Only an explicitly reviewed CLI home is eligible. Environment credentials
 * and alternative backends can override that home, so refuse those configurations. */
export const codingProfiles = async (
  agent: StructuredCodingAgentName, directories: readonly string[], env: Record<string, string>,
): Promise<CodingProfile[]> => {
  const overrides = agent === 'codex' ? /^(?:CODEX_API_KEY|OPENAI_API_KEY|OPENAI_BASE_URL|CODEX_AUTH_JSON)$/iu
    : /^(?:ANTHROPIC_(?:API_KEY|AUTH_TOKEN|BASE_URL)|CLAUDE_CODE_(?:OAUTH_TOKEN|USE_.+))$/iu
  if (Object.entries(env).some(([name, value]) => value && overrides.test(name))) return []
  const variable = agent === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'
  const base = Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== variable))
  const profiles = await Promise.all(directories.map(async directory => {
    const path = await realpath(directory).catch(() => undefined)
    if (!path || !(await stat(path).catch(() => undefined))?.isDirectory()) return undefined
    const key = createHash('sha256').update(JSON.stringify([agent, path])).digest('hex')
    return { key, directory: path, env: { ...base, [variable]: path } }
  }))
  return [...new Map(profiles.flatMap(profile => profile ? [[profile.key, profile] as const] : [])).values()]
}
