import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { normalizeCodingSessionsConfig, codingSessionsConfigDigest } from '../src/coding-session/config.js'
import { sealAnswer } from '../src/coding-session/answer-seal.js'
import { checkTicketRoot, ticketIsolation, openTicketSandbox, sandboxLaunch } from '../src/coding-session/ticket-sandbox.js'
import { codingPathsOverlap, normalizeCodingPath } from '../src/coding-session/roots.js'

const linux = process.platform === 'linux'
const revision = randomUUID()
const config = normalizeCodingSessionsConfig({ codingSessions: {
  agents: { codex: { command: ['codex'] } }, roots: [{ name: 'acme', path: join(tmpdir(), revision), isolationId: revision },
    { name: 'dev', path: join(tmpdir(), 'dev') }],
} })
const loaded = { config, digest: codingSessionsConfigDigest(config), stateDir: tmpdir(), configPath: 'fixture' }
const target = { revision, projectId: randomUUID(), machineId: randomUUID(), environmentId: randomUUID(),
  root: 'acme', configDigest: loaded.digest, host: 'github.com', repository: 'acme/client', repositoryId: '123',
  kind: 'github' as const, login: 'writer' }
const keys = generateKeyPairSync('x25519')
const credential = 'example_client_a_value'
const model = 'example_model_value'
const route = { ...target, branch: 'nessie/' + randomUUID() + '/' + randomUUID(),
  box: sealAnswer(keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  'ticket-git-v1:' + JSON.stringify(target), { secret: JSON.stringify({ git: credential, model }) }) }

test('stock roots keep the original path. Isolated roots never downgrade', () => {
  assert.equal(ticketIsolation(loaded, 'dev', 'relative', 'claude', undefined), undefined)
  assert.throws(() => ticketIsolation(loaded, 'acme', '.', 'codex', undefined))
  assert.throws(() => ticketIsolation(loaded, 'dev', '.', 'codex', route))
  assert.throws(() => ticketIsolation(loaded, 'acme', 'sub', 'codex', route))
  assert.throws(() => ticketIsolation(loaded, 'acme', '.', 'claude', route))
  assert.throws(() => normalizeCodingPath('../other'))
  assert.ok(codingPathsOverlap('/ClientA', '/clienta/repo', 'win32'))
  if (!linux) assert.throws(() => ticketIsolation(loaded, 'acme', '.', 'codex', route))
})

test('envelope, reviewed configuration and canonical checkout are inseparable', { skip: !linux }, async () => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'ticket-'))
  try {
    const folder = join(parent, revision)
    const stateDir = join(parent, 'state')
    await mkdir(stateDir)
    await mkdir(join(folder, '.git'), { recursive: true })
    await writeFile(join(folder, '.git/config'), '')
    await writeFile(join(stateDir, revision + '.pem'), keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
    const config = { ...loaded.config, roots: [{ name: 'acme', path: folder, isolationId: revision }] }
    const local = { ...loaded, config, stateDir }
    const parsed = ticketIsolation(local, 'acme', '.', 'codex', route)!
    const launch = await openTicketSandbox(local, folder, parsed)
    assert.equal(launch.env.GH_TOKEN, credential)
    await assert.rejects(openTicketSandbox(local, folder, { ...parsed, repository: 'other/client' }))
    await assert.rejects(checkTicketRoot(folder, parent + '/other/../' + revision, stateDir, revision))
    const alias = join(parent, 'link')
    await symlink(parent, alias)
    await assert.rejects(checkTicketRoot(join(alias, revision), join(alias, revision), stateDir, revision))
  } finally { await rm(parent, { recursive: true, force: true }) }
})

test('only this session receives its token or SSH key, never the host environment', { skip: !linux }, () => {
  const { env, command } = sandboxLaunch('/checkout', route, credential, model)
  assert.equal(env.GH_TOKEN, credential)
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1')
  assert.equal(env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(env.HOME, '/run/home')
  assert.equal(env.GIT_CONFIG_GLOBAL, '/run/gitconfig')
  assert.equal(env.XDG_CONFIG_HOME, '/run/config')
  assert.equal(env.SSH_AUTH_SOCK, undefined)
  assert.equal(env.GIT_ASKPASS, undefined)
  assert.equal(env.GIT_CONFIG_COUNT, undefined)
  assert.equal(env.FJ_TOKEN, undefined)
  assert.ok(!JSON.stringify(command).includes(credential))
  const other = sandboxLaunch('/client-b', { ...route, kind: 'forgejo' }, 'other_client_value', model)
  assert.equal(other.env.FJ_TOKEN, 'other_client_value')
  assert.ok(!JSON.stringify(other).includes(credential))
  const ssh = sandboxLaunch('/checkout', { ...route, kind: 'ssh' }, '-----BEGIN OPENSSH PRIVATE KEY-----\nfixture', model)
  assert.match(ssh.env.GIT_SSH_COMMAND!, /-i \/run\/deploy .*IdentitiesOnly=yes .*IdentityAgent=none/)
  assert.equal(ssh.env.GH_TOKEN, undefined)
  assert.equal(ssh.env.SSH_AUTH_SOCK, undefined)
})

// Exercise the actual namespace, Git config and mount restrictions on a capable Linux worker.
// Replace only the immutable runtime image and the provider executable with test fixtures.
test('kernel blocks the sibling, checkout, signing keys and symlink reads', { skip: !linux, timeout: 4900 }, async t => {
  const probe = spawnSync('/usr/bin/bwrap', ['--unshare-user', '--ro-bind', '/', '/', '--', '/bin/true'])
  if (probe.status !== 0) {
    if (process.env.REQUIRE_TICKET_SANDBOX === '1') assert.fail('Linux user namespaces and bubblewrap required')
    return t.skip('Linux user namespaces or bubblewrap unavailable')
  }
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'isolation-'))
  try {
    const folder = join(parent, revision)
    await mkdir(join(folder, '.git'), { recursive: true })
    await writeFile(join(folder, '.git/config'), '[remote "origin"]\nurl=https://github.com/acme/client.git\n')
    await mkdir(join(folder, '.git/objects'))
    await mkdir(join(folder, '.git/refs'))
    await writeFile(join(folder, '.git/HEAD'), 'ref: refs/heads/' + route.branch + '\n')
    const forbidden = ['client-b', 'Nessie', '.config/unlikeotherai', '.ssh', '.config/gh']
    for (const dir of forbidden) {
      await mkdir(join(parent, dir), { recursive: true })
      await writeFile(join(parent, dir, 'private'), 'private')
    }
    await symlink(join(parent, 'client-b/private'), join(folder, 'link'))
    const { command, env } = sandboxLaunch(folder, route, credential, model)
    command.splice(command.indexOf('/var/lib/nessie/ticket-runtime'), 2, '/usr', '/usr',
      '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64')
    command.splice(-1, 1, '/bin/sh', '-ec', [
      'test "$(pwd)" = /work',
      'test -z "$(git config --get-all credential.helper)"',
      'test "$(git config --get credential.useHttpPath)" = true',
      'creds=$(printf "url=%s\\n\\n" "$NESSIE_REMOTE" | git credential fill)',
      'test "$(printf "%s\\n" "$creds" | grep "^password=")" = "password=$GH_TOKEN"',
      'if printf "url=https://github.com/other/repo.git\\n\\n" | git credential fill >/dev/null 2>&1; then exit 1; fi',
      'test ! -r link',
      'for p do test ! -r "$p"; done',
      'test -n "$GH_TOKEN" && ! grep -Fq "$GH_TOKEN" "$GIT_CONFIG_GLOBAL"',
      'echo ok',
    ].join('\n'), 'test', ...forbidden.map(dir => join(parent, dir, 'private')))
    const result = spawnSync(command[0]!, command.slice(1), { env, encoding: 'utf8', timeout: 3000 })
    assert.equal(result.status, 0)
    assert.equal(result.stdout, 'ok\n')
    for (const patch of [{ NESSIE_BRANCH: 'main' }, { NESSIE_REMOTE: 'https://github.com/other/repo.git' }]) {
      const denied = spawnSync(command[0]!, command.slice(1), { env: { ...env, ...patch }, timeout: 1000 })
      assert.equal(denied.status, 125)
    }
    await writeFile(join(folder, '.git/config'), '[remote "origin"]\nurl=' + env.NESSIE_REMOTE +
      '\n[credential]\nhelper=store\n')
    assert.equal(spawnSync(command[0]!, command.slice(1), { env, timeout: 1000 }).status, 125)
  } finally { await rm(parent, { recursive: true, force: true }) }
})
