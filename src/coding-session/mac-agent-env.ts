import { userInfo } from 'node:os'
import { posix } from 'node:path'

import type { CommandRunner } from './agent-env.js'

const SHELL_VARIABLES = [
  'PATH', 'SSH_AUTH_SOCK', 'TMPDIR', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE',
  'LC_COLLATE', 'LC_MESSAGES', 'LC_MONETARY', 'LC_NUMERIC', 'LC_TIME',
  'HOMEBREW_PREFIX', 'HOMEBREW_CELLAR', 'HOMEBREW_REPOSITORY',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'GH_CONFIG_DIR', 'GIT_CONFIG_GLOBAL',
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
] as const

const MARKER = '__NESSIE_LOGIN_ENVIRONMENT__'
// The login shell may be fish. Use a fixed POSIX script to export only the names above.
const CAPTURE = [
  `printf "%s\\0" ${MARKER}`,
  ...SHELL_VARIABLES.map((name) => `if [ "\${${name}+x}" ]; then printf "%s\\0" "${name}=$${name}"; fi`),
].join('; ')

export const macLoginIdentity = (received: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const user = userInfo()
  return { ...received, HOME: received.HOME || user.homedir, USER: user.username, LOGNAME: user.username,
    SHELL: user.shell || '/bin/sh' }
}

export const captureMacAgentEnvironment = async (
  env: NodeJS.ProcessEnv, run: CommandRunner, parse: (output: string) => Record<string, string>,
): Promise<NodeJS.ProcessEnv> => {
  const args = ['-ilc', `/bin/sh -c '${CAPTURE}'`]
  const tryShell = async (timeoutMs: number) => {
    const result = await run(env.SHELL!, args, { env, timeoutMs, maxBytes: 64 * 1024 })
    return result.code === 0 ? parse(result.stdout) : {}
  }
  let login = await tryShell(5_000)
  if (!login.PATH) login = await tryShell(20_000)
  const launch = async (name: string) =>
    (await run('/bin/launchctl', ['getenv', name], { env, timeoutMs: 1_000, maxBytes: 64 * 1024 })).stdout.trim()
  const [path, socket, temp] = await Promise.all([
    login.PATH || launch('PATH'), login.SSH_AUTH_SOCK || env.SSH_AUTH_SOCK || launch('SSH_AUTH_SOCK'),
    login.TMPDIR || env.TMPDIR || launch('TMPDIR'),
  ])
  const hydrated = { ...env }
  for (const name of SHELL_VARIABLES) {
    const value = login[name]
    if (value === undefined) continue
    if ((name === 'CLAUDE_CONFIG_DIR' || name === 'CODEX_HOME') && !posix.isAbsolute(value)) continue
    hydrated[name] = value
  }
  if (path) hydrated.PATH = path
  if (socket) hydrated.SSH_AUTH_SOCK = socket
  if (temp) hydrated.TMPDIR = temp
  hydrated.LC_CTYPE ||= 'UTF-8'
  return hydrated
}
