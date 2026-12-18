import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { loadCodingSessionsConfig } from '../src/coding-session/config.js'
import {
  codingSessionsConfigPath, codingSessionsServerConfigPath, isBuiltinCodingSessionsServer, type ExecutorRuntime,
} from '../src/coding-sessions-policy.js'
import { enableLocalSessionBridge } from '../src/local-session-bridge.js'
import { promoteDefaultPairing } from '../src/pairing-code-directory.js'
import { ensureOwnerOnlyStateDirectory } from '../src/state-security.js'
import { executorStatePath, loadExecutorState, saveExecutorState, type ExecutorLocalState } from '../src/state-store.js'
import { WINDOWS_STATE_HELPER_SKIP } from './windows-prerequisites.js'

const executorId = '00000000-0000-4000-8000-000000000301'
const runtime: ExecutorRuntime = {
  entry: '/opt/nessie/nessie-executor.cjs', execArgv: [], execPath: '/opt/nessie/node', packaged: true,
}
const otherApp = { name: 'coding-notes', command: ['/opt/notes', 'serve', '--config', '/srv/pairing/notes.json'] }

const bridgeOf = (state: ExecutorLocalState) => state.mcpServers!.find(isBuiltinCodingSessionsServer)!

/**
 * Adding a computer stages the team in `pairing` and renames that folder to the
 * executor id. The bridge is configured before the rename, so everything it
 * names must still be there afterwards.
 */
test('the coding-sessions bridge still finds its configuration after a new team gets its own folder', {
  skip: WINDOWS_STATE_HELPER_SKIP,
}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'nessie-pairing-promotion-')))
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = home
  process.env.USERPROFILE = home
  try {
    const root = join(home, '.local', 'state', 'nessie-executor')
    const staging = join(root, 'pairing')
    const work = join(home, 'work')
    await mkdir(work, { recursive: true })
    await ensureOwnerOnlyStateDirectory(root)
    const paired: ExecutorLocalState = {
      apiBaseUrl: 'https://api.example.test',
      descriptor: {
        limits: { maxCommandRuntimeSeconds: 30, maxResultBytes: 65_536, maxSessions: 1 },
        mcpServers: [otherApp.name],
        operationKeys: ['sandbox.stop', 'mcp.tools', 'mcp.call'],
        profiles: ['workspace_sandbox'],
        revision: 1,
      },
      executorId,
      machinePrivateKey: 'private',
      machinePublicKey: 'public',
      mcpServers: [otherApp],
      workspaceFolders: [{ name: 'work', path: work }],
    }
    await saveExecutorState(staging, paired)
    const staged = await enableLocalSessionBridge(staging, await loadExecutorState(staging), runtime)
    assert.equal(codingSessionsServerConfigPath(bridgeOf(staged)), codingSessionsConfigPath(staging))

    await promoteDefaultPairing(staging, executorId)

    const promoted = join(root, executorId)
    const state = await loadExecutorState(promoted)
    const configPath = codingSessionsServerConfigPath(bridgeOf(state))!
    assert.equal(configPath, codingSessionsConfigPath(promoted))
    // The file the bridge is started on exists and still carries the reviewed digest.
    assert.equal((await loadCodingSessionsConfig(configPath)).digest, state.descriptor.codingSessions!.configDigest)
    // Only the executor's own bridge is rebuilt; another program's arguments are its own.
    assert.deepEqual(state.mcpServers!.find((server) => server.name === otherApp.name), otherApp)
    // The next ordinary save writes the corrected path.
    await saveExecutorState(promoted, state, state)
    assert.equal((await readFile(executorStatePath(promoted), 'utf8')).includes(staging), false)
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(home, { recursive: true, force: true })
  }
})
