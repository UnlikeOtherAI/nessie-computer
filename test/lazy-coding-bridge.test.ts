import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { canonicalExecutorJson } from '@nessie/executor-protocol'

import { codingBridgeTools } from '../src/coding-session/bridge-tools.js'
import { loadCodingSessionsConfig } from '../src/coding-session/config.js'
import { createLazyLocalCodingBridge } from '../src/coding-session/lazy-local-bridge.js'
import { buildExecutorMcpCatalog } from '../src/mcp-session-catalog.js'
import { createExecutorMcpSessionManager } from '../src/mcp-session-manager.js'
import { createLocalMcpReporter } from '../src/local-mcp-report.js'

const SCRIPT = fileURLToPath(new URL('./fixtures/scripted-mcp-server.mjs', import.meta.url))

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('lazy local coding bridge answers probe, report, inventory and empty teardown without spawning', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nessie-lazy-coding-'))
  try {
    const configPath = join(dir, 'coding-sessions.json')
    await writeFile(configPath, JSON.stringify({
      codingSessions: { roots: [], agents: {} },
    }))
    const loaded = await loadCodingSessionsConfig(configPath)
    const expectedCatalog = buildExecutorMcpCatalog('coding-sessions', '1.0.0', codingBridgeTools(loaded))
    const lazy = createLazyLocalCodingBridge('coding-sessions', configPath, loaded.digest)
    try {
      const probe = await lazy.probe()
      assert.deepEqual(probe, {
        available: true,
        catalogDigest: expectedCatalog.digest,
        serverVersion: '1.0.0',
        toolCount: expectedCatalog.content.tools.length,
      })
      assert.deepEqual(await lazy.report(), [])
      const page = await lazy.inventory()
      assert.ok(page)
      assert.deepEqual(page.sessions, [])
      assert.equal(page.inventory.complete, true)
      assert.equal(page.nextCursor, null)
      assert.equal(await lazy.hasOpenManagedSessions(), false)

      let spawned = false
      const reporter = createLocalMcpReporter(
        [{ name: 'coding-sessions', command: ['/nonexistent/bridge'] }],
        {
          callTool: async () => ({}),
          listTools: async () => ({}),
          probe: async () => {
            spawned = true
            return { available: false, reason: 'not_installed' }
          },
          startFailures: () => [],
          stopAll: async () => undefined,
        },
        {
          codingBridgeProbe: lazy.probe,
          codingSessions: lazy.report,
          codingModelCatalog: lazy.modelCatalog,
        },
      )
      try {
        const report = await reporter.refresh()
        assert.equal(spawned, false, 'local MCP refresh used the in-process probe without spawning')
        assert.equal(report[0]?.available, true)
        assert.equal(report[0]?.catalogDigest, expectedCatalog.digest)
        assert.deepEqual(report[0]?.codingSessions, [])
        // Must serialize cleanly with strict canonical JSON (no undefined keys).
        assert.ok(canonicalExecutorJson(report).length > 0)
        assert.ok(canonicalExecutorJson(page).length > 0)
      } finally {
        reporter.stop()
      }
    } finally {
      await lazy.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a server cold-started only by a background probe closes promptly instead of idling for 60s', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nessie-probe-close-'))
  const startLog = join(dir, 'starts.log')
  const sessions = createExecutorMcpSessionManager(
    [{
      name: 'scripted',
      command: [process.execPath, SCRIPT],
      env: { NESSIE_TEST_MCP_MODE: 'ok', NESSIE_TEST_MCP_START_LOG: startLog },
    }],
    { maxResultBytes: 65_536 },
    { idleTimeoutMs: 60_000, log: () => undefined, startTimeoutMs: 15_000 },
  )
  try {
    const probed = await sessions.probe('scripted')
    assert.equal(probed.available, true)
    const [pid] = (await readFile(startLog, 'utf8')).trim().split('\n').map(Number)
    assert.ok(pid && Number.isInteger(pid))
    const deadline = Date.now() + 5_000
    while (isRunning(pid) && Date.now() < deadline) {
      await new Promise((resolve) => { setTimeout(resolve, 50) })
    }
    assert.equal(isRunning(pid), false, 'probe-only server closed shortly after probing')
    assert.equal(sessions.hasSession?.('scripted'), false)
  } finally {
    await sessions.stopAll()
    await rm(dir, { recursive: true, force: true })
  }
})
