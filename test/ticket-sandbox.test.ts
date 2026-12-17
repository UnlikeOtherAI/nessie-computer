import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { link, rename, readdir, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer, type AddressInfo, type Server } from 'node:net'
import { createCodingBridge } from '../src/coding-session/bridge.js'
import { acceptSessionPairingSource } from '../src/coding-session/session-authority.js'
import { codingSessionPaths } from '../src/coding-session/session-files.js'
import { guardedProcessControl } from '../src/coding-session/agent-guard.js'
import { agentFailureReason } from '../src/coding-session/agent-process.js'
import { createCodingProcessControl } from '../src/coding-session/process-control.js'
import { requestEffectAuthority, SessionEffectRefused } from '../src/coding-session/session-effect-authority.js'
import type { CodingSessionMeta } from '../src/coding-session/types.js'
import { hostRequests, listRequests, writeRequest } from '../src/coding-session/session-requests.js'
import { readFileSync } from 'node:fs'
import { withTicketMount } from '../src/coding-session/ticket-mount.js'
import { ticketCredentialContext, validTicketCredential } from '../src/coding-session/ticket-credential.js'
import type { ExecutorLocalState } from '../src/state-store.js'
import { enableLocalSessionBridge } from '../src/local-session-bridge.js'
import { codingSessionsFacts, codingSessionsConfigPath } from '../src/coding-sessions-policy.js'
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
  agents: { codex: { command: ['codex'] } },
  roots: [{ name: 'acme', path: join(tmpdir(), revision), isolationId: revision }],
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
  ticketCredentialContext(target), { secret: JSON.stringify({ git: credential, model }) }) }

test('stock roots keep the original path. Isolated roots never downgrade', () => {
  const dev = { name: 'dev', path: join(tmpdir(), 'dev') }
  const plain = { ...loaded, config: { ...config, roots: [dev] } }
  assert.equal(ticketIsolation(plain, 'dev', 'relative', 'claude', undefined), undefined)
  const codex = { command: ['codex'] }
  for (const patch of [{ roots: [...config.roots, { ...dev, isolationId: randomUUID() }] },
    { roots: [...config.roots, dev] }, { agents: { codex, claude: codex } },
    { agents: { codex, terminal: codex } }, { agents: { codex: { ...codex, discoverModels: true } } },
    { agents: { codex: { ...codex, accountProfiles: [{ name: 'user', home: '/home/user' }] } } }]) {
    assert.throws(() => normalizeCodingSessionsConfig({ codingSessions: {
      roots: config.roots, agents: { codex }, ...patch,
    } }, { storedFile: true }))
  }
  const facts = codingSessionsFacts(config, loaded.digest)
  assert.deepEqual(facts.agents, ['codex'])
  assert.equal(facts.terminalCommands, undefined)
  assert.equal(facts.existingSessions, undefined)
  assert.throws(() => ticketIsolation(loaded, 'terminal', '.', 'terminal', undefined))
  assert.throws(() => ticketIsolation(loaded, 'dev', '.', 'codex', undefined))
  assert.equal(ticketCredentialContext({ b: 1, a: 2 }), ticketCredentialContext({ a: 2, b: 1 }))
  assert.throws(() => ticketIsolation(loaded, 'acme', '.', 'codex', undefined))
  assert.throws(() => ticketIsolation(loaded, 'dev', '.', 'codex', route))
  assert.throws(() => ticketIsolation(loaded, 'acme', 'sub', 'codex', route))
  assert.throws(() => ticketIsolation(loaded, 'acme', '.', 'claude', route))
  assert.throws(() => normalizeCodingPath('../other'))
  assert.ok(codingPathsOverlap('/ClientA', '/clienta/repo', 'win32'))
  if (!linux) assert.throws(() => ticketIsolation(loaded, 'acme', '.', 'codex', route))
})

test('daemon startup never upgrades an isolated pairing to terminals or reissues its revision', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pairing-'))
  try {
    const state = { descriptor: { codingSessions: codingSessionsFacts(config, loaded.digest) } } as ExecutorLocalState
    await writeFile(codingSessionsConfigPath(dir), JSON.stringify({ codingSessions: {
      agents: { codex: { command: ['codex'] } }, roots: config.roots,
      // Reviewed writes materialize both limits. An absent field selects legacy defaults on reload.
      maxLiveSessionsPerOwner: config.maxLiveSessionsPerOwner, maxTurnMinutes: config.maxTurnMinutes,
    } }))
    assert.equal(await enableLocalSessionBridge(dir, state), state)
  } finally { await rm(dir, { recursive: true, force: true }) }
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
    const pem = join(stateDir, revision + '.pem')
    await rename(pem, pem + '.original')
    await symlink(pem + '.original', pem)
    await assert.rejects(openTicketSandbox(local, folder, parsed))
    const alias = join(parent, 'link')
    await symlink(parent, alias)
    await assert.rejects(checkTicketRoot(join(alias, revision), join(alias, revision), stateDir, revision))
  } finally { await rm(parent, { recursive: true, force: true }) }
})

test('only this session receives its token or SSH key, never the host environment', { skip: !linux }, () => {
  const { env, command } = sandboxLaunch(route, credential, model)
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
  const other = sandboxLaunch({ ...route, kind: 'forgejo' }, 'other_client_value', model)
  assert.equal(other.env.FJ_TOKEN, 'other_client_value')
  assert.ok(!JSON.stringify(other).includes(credential))
  assert.ok(!validTicketCredential('ssh', credential, model))
  assert.ok(!validTicketCredential('github', credential + '\n', model))
})

test('accept only a single unencrypted deploy key', { skip: !linux }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deploy-'))
  const path = join(dir, 'key')
  let git: string
  try {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path])
    git = readFileSync(path, 'utf8')
  } finally { await rm(dir, { recursive: true, force: true }) }
  assert.ok(!validTicketCredential('ssh', git + git, model))
  const ssh = sandboxLaunch({ ...route, kind: 'ssh' }, git, model)
  assert.match(ssh.env.GIT_SSH_COMMAND!, /-i \/run\/deploy .*IdentitiesOnly=yes .*IdentityAgent=none/)
  assert.equal(ssh.env.GH_TOKEN, undefined)
  assert.equal(ssh.env.SSH_AUTH_SOCK, undefined)
})

test('status never restarts an isolated host with outstanding requests', { skip: !linux }, async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'status-'))
  const entry = process.argv[1]!
  process.argv[1] = join(process.cwd(), 'src/index.ts')
  try {
    const sessionId = randomUUID(), ownerKey = randomUUID()
    const paths = codingSessionPaths(stateDir, sessionId)
    const source = { kind: 'unbound_local' as const, executorId: randomUUID(),
      acceptedPairing: { kind: 'code' as const, id: randomUUID() }, machinePublicKeyDigest: 'a'.repeat(64) }
    await acceptSessionPairingSource(stateDir, source)
    const bridge = await createCodingBridge({ ...loaded, stateDir, configPath: join(stateDir, 'config.json') })
    await mkdir(paths.inbox, { recursive: true })
    const at = new Date().toISOString()
    await writeFile(paths.meta, JSON.stringify({ sessionId, ownerKey, version: 1, agent: 'codex', path: '.',
      rootName: 'acme', title: 'client', createdAt: at, isolation: route }))
    await writeRequest(paths, { id: randomUUID(), kind: 'start', text: 'hold', at })
    const meta = { sessionPairingSource: source, ownerKey, daemonControl: false }
    const listed = await bridge.call('session_list', {}, meta)
    assert.equal(listed.modelCatalog, undefined)
    assert.deepEqual(await bridge.call('session_model_catalog', {}, { daemonControl: true }), {})
    for (const tool of ['session_queue', 'session_push', 'session_steer']) {
      await assert.rejects(bridge.call(tool, { sessionId, message: 'no' }, { ...meta, commandId: randomUUID() }),
        { code: 'coding_session_unknown_tool' })
    }
    await assert.rejects(bridge.call('session_start', { agent: 'terminal', command: ['pwd'] }, meta))
    await assert.rejects(bridge.call('session_send', { sessionId, message: 'no' }, { ...meta, commandId: randomUUID() }),
      { code: 'coding_session_authority_unavailable' })
    await bridge.call('session_status', { sessionId }, meta)
    assert.deepEqual((await readdir(paths.dir)).sort(), ['inbox', 'meta.json'])
    await writeFile(paths.meta, JSON.stringify({ sessionId, ownerKey, version: 1, agent: 'codex', path: '.',
      rootName: 'acme', title: 'legacy', createdAt: at }))
    await assert.rejects(bridge.call('session_review', { sessionId }, meta), /Invalid coding root/)

  } finally {
    process.argv[1] = entry
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('cleanup never revives queued isolated execution and unbound requests cannot run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cleanup-'))
  try {
    const meta = { isolation: route } as CodingSessionMeta
    for (const kind of ['close', 'interrupt'] as const) {
      const paths = codingSessionPaths(dir, randomUUID())
      await mkdir(paths.inbox, { recursive: true })
      const at = new Date().toISOString()
      for (const operation of ['start', 'send'] as const) {
        const request = { id: randomUUID(), kind: operation, at }
        assert.throws(() => requestEffectAuthority(dir, meta, request), SessionEffectRefused)
        await writeRequest(paths, request)
      }
      await writeRequest(paths, { id: randomUUID(), kind, at })
      assert.equal((await hostRequests(paths, false)).length, 3)
      assert.deepEqual((await hostRequests(paths, true)).map(r => r.kind), [kind])
      assert.deepEqual((await listRequests(paths)).map(r => r.kind), [kind])
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('headless guard forwards the pinned directory past the IPC and effect slots', {
  skip: !linux, timeout: 4900,
}, async () => {
  const folder = await mkdtemp(join(tmpdir(), 'guard-'))
  try {
    const { stat } = await import('node:fs/promises')
    const { dev, ino } = await stat(folder, { bigint: true })
    await writeFile(join(folder, 'marker'), 'pinned')
    const control = guardedProcessControl(createCodingProcessControl(process.platform, {}), {
      argv: [process.execPath, '--import', 'tsx', '--input-type=module', '-e',
        "import {runCodingAgentGuard} from './src/coding-session/agent-guard.ts'; await runCodingAgentGuard()"],
      cwd: process.cwd(), env: process.env,
    })
    const child = withTicketMount({ folder, dev, ino }, ticketFd => control.spawnAgent('/usr/bin/bwrap', [
      '--unshare-all', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib',
      '--symlink', 'usr/lib64', '/lib64', '--bind-fd', '3', '/work', '/usr/bin/cat', '/work/marker',
    ], { ticketFd, cwd: '/', env: {} }))
    let result = ''
    child.stdout!.on('data', data => { result += String(data) })
    child.stderr!.resume()
    const [code] = await once(child, 'close')
    assert.equal(code, 0)
    assert.equal(result, 'pinned')
    assert.equal(agentFailureReason([], true), 'ticket_sandbox_launch_failed')
  } finally { await rm(folder, { recursive: true, force: true }) }
})

// Exercise the actual namespace, Git config and mount restrictions on a capable Linux worker.
// Replace only the immutable runtime image and the provider executable with test fixtures.
test('kernel enforces the pinned mount and private network with explicit egress', {
  skip: !linux, timeout: 4900,
}, async t => {
  const probe = spawnSync('/usr/bin/bwrap', ['--unshare-user', '--ro-bind', '/', '/', '--', '/bin/true'])
  if (probe.status !== 0) {
    if (process.env.REQUIRE_TICKET_SANDBOX === '1') assert.fail('Linux user namespaces and bubblewrap required')
    return t.skip('Linux user namespaces or bubblewrap unavailable')
  }
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'isolation-'))
  const hosts: Server[] = []
  const listen = async (where: string | number, reply: string) => {
    const server = createServer(socket => { socket.on('error', () => {}).end(reply) })
    hosts.push(server)
    if (typeof where === 'string') server.listen(where)
    else server.listen(where, '127.0.0.1')
    await once(server, 'listening')
    return server
  }
  try {
    const folder = join(parent, revision)
    await mkdir(join(folder, '.git/objects'), { recursive: true })
    await mkdir(join(folder, '.git/refs'))
    await mkdir(join(folder, 'nested'))
    await mkdir(join(parent, 'state'))
    await writeFile(join(folder, '.git/config'), '[remote "origin"]\nurl=https://github.com/acme/client.git\n')
    await writeFile(join(folder, '.git/HEAD'), 'ref: refs/heads/' + route.branch + '\n')
    const forbidden = ['client-b', 'Nessie', '.config/unlikeotherai', '.ssh', '.config/gh']
    for (const dir of forbidden) {
      await mkdir(join(parent, dir), { recursive: true })
      await writeFile(join(parent, dir, 'private'), 'private')
    }
    await symlink(join(parent, 'client-b/private'), join(folder, 'link'))
    const tcp = await listen(0, 'host')
    const { port } = tcp.address() as AddressInfo
    await listen('\0' + revision, 'host')
    await listen(join(parent, 'forge.sock'), 'forge')
    await listen(join(parent, 'model.sock'), 'model')
    const mount = await checkTicketRoot(folder, folder, join(parent, 'state'), revision)
    const { command, env } = sandboxLaunch(route, credential, model)
    assert.ok(!command.includes('--share-net'))
    command.splice(command.indexOf('/var/lib/nessie/ticket-runtime'), 2, '/usr', '/usr',
      '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64')
    for (const name of ['forge.sock', 'model.sock']) {
      command[command.indexOf('/run/nessie/ticket-egress/' + revision + '/' + name)] = join(parent, name)
    }
    const network = [
      'import socket, sys',
      'for family, dest in [(socket.AF_INET, ("127.0.0.1", int(sys.argv[1]))), (socket.AF_UNIX, "\\0" + sys.argv[2])]:',
      '    with socket.socket(family) as host:',
      '        assert host.connect_ex(dest) != 0',
      'for dest, reply in [("github.com", b"forge"), ("api.openai.com", b"model"), ("localhost", b"403 Forbidden")]:',
      '    with socket.create_connection(("127.0.0.1", 18081), 1) as proxy:',
      '        proxy.sendall(("CONNECT " + dest + ":443 HTTP/1.1\\r\\n\\r\\n").encode())',
      '        assert reply in proxy.makefile("rb").read()',
    ].join('\n')
    command.splice(-1, 1, '/bin/sh', '-ec', [
      'test "$(pwd)" = /work',
      'test -z "$(git config --get-all credential.helper)"',
      'test "$(git config --get credential.useHttpPath)" = true',
      'creds=$(printf "url=%s\\n\\n" "$NESSIE_REMOTE" | git credential fill)',
      'test "$(printf "%s\\n" "$creds" | grep "^password=")" = "password=$GH_TOKEN"',
      'if printf "url=https://github.com/other/repo.git\\n\\n" | git credential fill >/dev/null 2>&1; then exit 1; fi',
      'test ! -r link',
      'test -z "$NESSIE_MODEL_KEY" && test -r "$CODEX_HOME/auth.json"',
      'python3 -I -S -c "$1" "$2" "$3"',
      'shift 3',
      'for p do test ! -r "$p"; done',
      'test -n "$GH_TOKEN" && ! grep -Fq "$GH_TOKEN" "$GIT_CONFIG_GLOBAL"',
      'echo ok',
    ].join('\n'), 'test', network, String(port), revision, ...forbidden.map(dir => join(parent, dir, 'private')))
    const run = async (patch = {}, extra: string[] = []) => {
      const args = command.slice(1)
      args.splice(args.indexOf('--chdir'), 0, ...extra)
      const child = withTicketMount(mount, fd => spawn(command[0]!, args, {
        env: { ...env, ...patch }, timeout: 1700, stdio: ['ignore', 'pipe', 'pipe', fd!],
      }))
      let stdout = '', stderr = ''
      child.stdout!.on('data', data => { stdout += String(data) })
      child.stderr!.on('data', data => { stderr += String(data) })
      const [status] = await once(child, 'close')
      if (status === 0) assert.equal(stdout, 'ok\n')
      if (status !== 0 && status !== 125) assert.fail(stderr.replaceAll(credential, '').replaceAll(model, ''))
      return status
    }
    assert.equal(await run(), 0)
    assert.equal(await run({ NESSIE_BRANCH: 'main' }), 125)
    assert.equal(await run({ NESSIE_REMOTE: 'https://github.com/other/repo.git' }), 125)
    assert.equal(await run({}, ['--tmpfs', '/work/nested']), 125)
    await link(join(parent, 'client-b/private'), join(folder, 'hard'))
    assert.equal(await run(), 125)
    await rm(join(folder, 'hard'))
    await writeFile(join(folder, '.git/config'), '[remote "origin"]\nurl=' + env.NESSIE_REMOTE +
      '\n[credential]\nhelper=store\n')
    assert.equal(await run(), 125)
    await rename(folder, folder + '-old')
    await mkdir(folder)
    assert.throws(() => withTicketMount(mount, () => assert.fail('replacement accepted')), /refused/)
  } finally {
    for (const host of hosts) host.close()
    await rm(parent, { recursive: true, force: true })
  }
})
