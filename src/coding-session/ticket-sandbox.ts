import { createPrivateKey, createPublicKey } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { ticketCredentialContext, validTicketCredential } from './ticket-credential.js'
import { ticketRuntime } from './ticket-runtime.js'
import { basename, join, resolve } from 'node:path'
import { z } from 'zod'
import { answerKeyFromPair } from './answer-seal.js'
import type { LoadedCodingSessionsConfig } from './config.js'
import { codingPathsOverlap } from './roots.js'

const id = z.string().uuid()
const atom = z.string().regex(/^[a-zA-Z0-9._-]+$/u).max(128)
const profile = z.object({
  revision: id, projectId: id, machineId: id, environmentId: id, root: atom,
  configDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  host: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,252}$/u),
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/u).refine(v => !v.split('/').some(p => p === '.' || p === '..')),
  repositoryId: z.string().regex(/^[1-9]\d*$/u),
  kind: z.enum(['github', 'forgejo', 'ssh']), login: atom,
  branch: z.string().regex(/^nessie\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/u),
  box: z.object({ epk: z.string(), iv: z.string(), tag: z.string(), data: z.string().max(32768) }).strict(),
}).strict()
export type TicketIsolation = z.infer<typeof profile>
const refused = (): never => { throw new Error('coding_session_call_refused') }

export function ticketIsolation(loaded: LoadedCodingSessionsConfig, name: string, path: string,
  agent: string, value: unknown): TicketIsolation | undefined {
  const root = loaded.config.roots.find(entry => entry.name === name)
  if (!loaded.config.roots.some(r => r.isolationId) && value === undefined) return undefined
  const parsed = profile.safeParse(value)
  if (process.platform !== 'linux' || !root?.isolationId || path !== '.' || agent !== 'codex'
    || !parsed.success || parsed.data.root !== name || parsed.data.revision !== root.isolationId
    || parsed.data.configDigest !== loaded.digest || loaded.config.agents.codex?.accountProfiles
    || loaded.config.roots.filter(r => r.isolationId === root.isolationId).length !== 1) return refused()
  return parsed.data
}

export async function checkTicketRoot(folder: string, declared: string, state: string, revision: string) {
  // The mount source must be a direct, operator-provisioned checkout. A linked worktree
  // would need access to the common Git directory outside the mount.
  const pin = await lstat(folder, { bigint: true })
  if (!pin.isDirectory() || process.platform !== 'linux' || folder !== declared || resolve(folder) !== folder
    || basename(folder) !== revision || await realpath(folder) !== folder
    || codingPathsOverlap(folder, await realpath(state))
    || !(await lstat(join(folder, '.git'))).isDirectory()
    || !(await lstat(join(folder, '.git', 'config'))).isFile()) refused()
  return { folder, dev: pin.dev, ino: pin.ino }
}

// All files below /run are in a fresh tmpfs inside the mount namespace.
// No interpolation of paths, tokens, key material or repository data into argv.
const bootstrap = [
  'set -eu',
  'umask 077',
  'ulimit -c 0',
  'mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$CODEX_HOME"',
  'test -d .git && test ! -L .git && test -f .git/config && test ! -L .git/config || exit 125',
  'test "$(git config --no-includes --file .git/config --get-all remote.origin.url)" = "$NESSIE_REMOTE" || exit 125',
  'keys=$(git config --no-includes --file .git/config --name-only --list)',
  'command -v grep >/dev/null',
  'if printf "%s\\n" "$keys" | grep -Eiv "^(core\\.(repositoryformatversion|filemode|bare|logallrefupdates)|remote\\.origin\\.(url|fetch)|branch\\..+\\.(remote|merge))$" >/dev/null; then exit 125; fi',
  'test "$(git symbolic-ref HEAD)" = "refs/heads/$NESSIE_BRANCH" || exit 125',
  'git config --global credential.helper ""',
  'git config --global credential.useHttpPath true',
  'git config --global core.hooksPath /dev/null',
  'git config --global user.name "$NESSIE_LOGIN"',
  'git config --global user.email "$NESSIE_LOGIN@users.noreply.invalid"',
  'if [ -n "${NESSIE_KEY:-}" ]; then',
  '  printf "%s\\n" "$NESSIE_KEY" > /run/deploy',
  '  unset NESSIE_KEY',
  'else',
  '  git config --global "credential.$NESSIE_REMOTE.username" "$NESSIE_LOGIN"',
  '  git config --global --add "credential.$NESSIE_REMOTE.helper" \'!f() { if [ "$1" = get ]; then printf "password=%s\\n" "${GH_TOKEN:-$FJ_TOKEN}"; fi; }; f\'',
  'fi',
  'printf \'{"OPENAI_API_KEY":"%s"}\\n\' "$NESSIE_MODEL_KEY" > "$CODEX_HOME/auth.json"',
  'unset NESSIE_MODEL_KEY',
  'exec "$@"',
].join('\n')

export function sandboxLaunch(route: TicketIsolation, credential: string, modelKey: string) {
  if (process.platform !== 'linux' || !validTicketCredential(route.kind, credential, modelKey)) return refused()
  const proxy = 'http://127.0.0.1:18081'
  const egress = '/run/nessie/ticket-egress/' + route.revision
  const remote = route.host + '/' + route.repository + '.git'
  const env: Record<string, string> = {
    HTTPS_PROXY: proxy, https_proxy: proxy, NESSIE_FORGE: route.host,
    HOME: '/run/home', XDG_CONFIG_HOME: '/run/config', XDG_CACHE_HOME: '/run/cache',
    GH_CONFIG_DIR: '/run/config/gh', CODEX_HOME: '/run/codex', PATH: '/usr/bin:/bin',
    GIT_CONFIG_GLOBAL: '/run/gitconfig', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: route.kind === 'ssh'
      ? '/usr/bin/ssh -F /dev/null -i /run/deploy -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o StrictHostKeyChecking=yes'
        + ' -o "ProxyCommand=/usr/bin/nc -U /run/forge.sock"'
      : '/bin/false',
    NESSIE_REMOTE: route.kind === 'ssh' ? 'git@' + route.host + ':' + route.repository + '.git' : 'https://' + remote,
    NESSIE_BRANCH: route.branch, NESSIE_LOGIN: route.login, NESSIE_MODEL_KEY: modelKey,
    [route.kind === 'ssh' ? 'NESSIE_KEY' : route.kind === 'github' ? 'GH_TOKEN' : 'FJ_TOKEN']: credential,
  }
  const command = ['/usr/bin/bwrap', '--die-with-parent', '--new-session', '--unshare-all', '--unshare-user',
    '--cap-drop', 'ALL', '--disable-userns', '--ro-bind', '/var/lib/nessie/ticket-runtime', '/',
    '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run',
    '--ro-bind', egress + '/forge.sock', '/run/forge.sock', '--ro-bind', egress + '/model.sock', '/run/model.sock',
    '--bind-fd', '3', '/work', '--chdir', '/work', '--', '/usr/bin/python3', '-I', '-S', '-c', ticketRuntime,
    '/bin/sh', '-c', bootstrap, 'ticket', '/usr/bin/codex']
  return { command, env }
}

export async function openTicketSandbox(loaded: LoadedCodingSessionsConfig, folder: string, route: TicketIsolation) {
  const root = loaded.config.roots.find(entry => entry.name === route.root)
  if (!root || root.isolationId !== route.revision) return refused()
  const mount = await checkTicketRoot(folder, root.path, loaded.stateDir, route.revision)
  const keyFile = join(loaded.stateDir, route.revision + '.pem')
  const handle = await open(keyFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const privateKey = await (async () => {
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) return refused()
      return createPrivateKey(await handle.readFile())
    } finally { await handle.close() }
  })()
  const key = answerKeyFromPair({ privateKey, publicKey: createPublicKey(privateKey) })
  const { box, branch, ...binding } = route
  const content = key.open(box, ticketCredentialContext(binding))
  if (!content?.secret) return refused()
  const secret = z.object({ git: z.string(), model: z.string() }).strict().safeParse(JSON.parse(content.secret))
  if (!secret.success) return refused()
  return { mount, ...sandboxLaunch({ ...binding, branch, box }, secret.data.git, secret.data.model) }
}
