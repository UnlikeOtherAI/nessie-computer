import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { AgentStartError } from '../src/coding-session/agent-process.js'
import { createClaudeDriver } from '../src/coding-session/claude-driver.js'
import { createPathRewriter } from '../src/coding-session/path-rewrite.js'
import { claudeCodingPrincipal } from '../src/coding-session/profile-identity.js'
import type { CodingProcessControl } from '../src/coding-session/process-control.js'
import { createProjector } from '../src/coding-session/projection.js'
import { codingSessionPaths } from '../src/coding-session/session-files.js'
import { SessionRequestBook } from '../src/coding-session/session-request-book.js'
import type { CodingEventBody, CodingSessionState } from '../src/coding-session/types.js'

const fixture = fileURLToPath(new URL('./fixtures/claude-profile-agent.mjs', import.meta.url))
const account = { email: 'approved@example.com', organization: 'Approved Org', apiProvider: 'firstParty' }
const otherAccount = { ...account, email: 'different@example.com', organization: 'Different Org' }

const setup = async (useSdk: boolean, pinned = true) => {
  const folder = await mkdtemp(join(tmpdir(), 'nessie-claude-profile-'))
  const accountFile = join(folder, 'claude-account.json')
  const inputFile = join(folder, 'claude-input.jsonl')
  const command = [process.execPath, fixture]
  if (useSdk) {
    const executable = join(folder, 'claude')
    const quote = (argument: string) => "'" + argument.replaceAll("'", "'\\''") + "'"
    await writeFile(executable, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(fixture) + ' "$@"\n', { mode: 0o700 })
    command.splice(0, command.length, executable)
  }
  const children = new Map<number, ChildProcess>()
  const control: CodingProcessControl = {
    spawnAgent: (program, args, options) => {
      const child = spawn(program, args, { ...options, stdio: 'pipe' })
      if (child.pid !== undefined) {
        const pid = child.pid
        children.set(pid, child)
        child.once('exit', () => { children.delete(pid) })
      }
      return child
    },
    identify: async pid => ({ pid }),
    descendants: async () => [],
    killTree: async ({ pid }) => { children.get(pid)?.kill() },
    killChildTree: async child => child.kill(),
  }
  const events: CodingEventBody[] = []
  const observed: string[] = []
  const state: CodingSessionState = {
    version: 1, status: 'starting', updatedAt: new Date().toISOString(),
    turn: 0, permissionDenials: [], eventsGeneration: 0, lastSeq: 0, queued: 0,
  }
  const sessionId = randomUUID()
  const paths = { ...codingSessionPaths(folder, sessionId), agentStderr: join(folder, 'stderr.log') }
  const projector = createProjector(createPathRewriter([]))
  const profileIdentity = claudeCodingPrincipal({ account })
  assert.ok(profileIdentity)
  let spawned = (): void => undefined
  const launch = new Promise<void>(resolve => { spawned = resolve })
  let replayed = (): void => undefined
  const replay = new Promise<void>(resolve => { replayed = resolve })
  const driver = createClaudeDriver({
    agent: { command, args: [], allowedTools: [], disallowedTools: [] }, control, folder,
    roots: [folder], paths, env: process.env, projector, state: () => state,
    ...(pinned ? { profileIdentity } : {}),
    emit: (event) => { events.push(event); if (event.kind === 'user') replayed() },
    update: (patch) => { Object.assign(state, patch); if (patch.agentIdentity) spawned() },
    stillOwner: async () => true, log: () => undefined,
    requests: new SessionRequestBook(() => undefined),
    observeProfileIdentity: principal => observed.push(principal),
  })
  return {
    driver, state, events, profileIdentity, observed, launch, replay,
    useAccount: (value: object) => writeFile(accountFile, JSON.stringify(value)),
    inputs: async () => (await readFile(inputFile, 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line) as { type?: string; sessionOption?: string; sessionId?: string }),
    cleanup: async () => {
      try { await driver.endIdle() }
      finally {
        for (const child of children.values()) child.kill()
        await rm(folder, { recursive: true, force: true, maxRetries: 5 })
      }
    },
  }
}

for (const useSdk of [false, true]) {
  const transport = useSdk ? 'macOS SDK' : 'stream-json'
  const options = { skip: useSdk && process.platform !== 'darwin', timeout: 25_000 }
  test(`${transport} checks the account again when a real provider process resumes`, options, async () => {
    const harness = await setup(useSdk)
    try {
      await harness.useAccount(account)
      await harness.driver.send('Original message', randomUUID())
      await harness.replay
      assert.deepEqual(harness.observed, [harness.profileIdentity])
      assert.ok(harness.events.some(event => event.kind === 'assistant' && event.text === 'Account <account> at <account>'))
      assert.ok(harness.state.agentSessionStarted)
      await harness.driver.endIdle()
      await harness.useAccount(otherAccount)
      const first = harness.driver.send('Private follow-up', randomUUID())
      const second = harness.driver.send('Private concurrent follow-up', randomUUID())
      for (const attempt of await Promise.allSettled([first, second])) {
        assert.equal(attempt.status, 'rejected')
        assert.ok(attempt.reason instanceof AgentStartError)
        assert.equal(attempt.reason.reason, 'agent_connection_changed')
      }
      const inputs = await harness.inputs()
      assert.equal(inputs.filter(frame => frame.type === 'user').length, 1)
      assert.deepEqual(inputs.filter(frame => frame.sessionOption).map(frame => [frame.sessionOption, frame.sessionId]),
        [['--session-id', harness.state.agentSessionId], ['--resume', harness.state.agentSessionId]])
      assert.doesNotMatch(JSON.stringify(harness.events), /@example\.com|Approved Org|Different Org|Private follow-up/u)
      assert.deepEqual(harness.observed, [harness.profileIdentity])
    } finally { await harness.cleanup() }
  })

  test(`${transport} leaves concurrent prompts unwritten when startup cannot establish identity`, options, async () => {
    const harness = await setup(useSdk)
    try {
      await harness.useAccount({})
      const first = harness.driver.send('Private initial message', randomUUID())
      try {
        await Promise.race([harness.launch, first])
        const followUp = harness.driver.send('Private concurrent message', randomUUID())
        await assert.rejects(followUp, { name: 'AgentStartError', reason: 'agent_connection_unverified' })
      } finally {
        await assert.rejects(first, { name: 'AgentStartError', reason: 'agent_connection_unverified' })
      }
      assert.equal((await harness.inputs()).some(frame => frame.type === 'user'), false)
      assert.deepEqual(harness.observed, [])
      assert.deepEqual(harness.events, [])
    } finally { await harness.cleanup() }
  })
}

test('an unpinned Claude process reports an observed account without including it in events', async () => {
  const harness = await setup(false, false)
  try {
    await harness.useAccount(account)
    await harness.driver.send('Legacy message', randomUUID())
    await harness.replay
    assert.deepEqual(harness.observed, [harness.profileIdentity])
    assert.doesNotMatch(JSON.stringify(harness.events), /approved@example\.com|Approved Org/u)
  } finally { await harness.cleanup() }
})
