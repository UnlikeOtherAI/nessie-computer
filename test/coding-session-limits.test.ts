import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { alive, createCodingHarness, waitUntil } from './coding-session-harness.js'

/**
 * What the host still ends, over the real bridge, and what it never does: a
 * turn runs as long as it needs and spends what it needs, whatever a stored
 * configuration still names in the retired `maxTurnMinutes` or
 * `maxBudgetUsd`. An interrupt the turn ignores ends its agent a grace later,
 * and an idle agent process is ended at idleMinutes; either way the session
 * stays resumable.
 */

test('a turn is never interrupted for its length, even with the retired maxTurnMinutes stored', { timeout: 120_000 }, async () => {
  const harness = await createCodingHarness({ codingSessions: { maxTurnMinutes: 0.01 } })
  try {
    const started = await harness.call('session_start', { agent: 'claude', root: 'work', prompt: '#sleep=3000 a long turn' })
    const sessionId = started.body.sessionId as string
    const done = await harness.waitForStatus(sessionId, (body) => body.status === 'waiting_for_input')
    assert.equal(done.turn, 1)
    assert.notEqual(done.reason, 'max_turn_minutes')
    assert.match((done.lastResult as { text: string }).text, /a long turn/)
    const events = await harness.call('session_status', { sessionId, detail: 'events', cursor: '0.0.0' })
    assert.ok(!(events.body.events as { subtype?: string }[]).some((event) => event.subtype === 'limit'))
  } finally {
    await harness.cleanup()
  }
})

test('a turn that ignores a person\'s interrupt loses its agent a grace later, and the session resumes', {
  timeout: 120_000,
}, async () => {
  const harness = await createCodingHarness()
  try {
    const started = await harness.call('session_start', { agent: 'claude', root: 'work', prompt: '#stubborn #sleep=120000 runaway' })
    const sessionId = started.body.sessionId as string
    await harness.waitForStatus(sessionId, (body) => body.status === 'working')
    assert.equal((await harness.call('session_interrupt', { sessionId })).body.interrupted, true)
    await harness.waitForStatus(sessionId, (body) => body.status === 'interrupted', undefined, 60_000)
    const events = await harness.call('session_status', { sessionId, detail: 'events', cursor: '0.0.0' })
    assert.ok((events.body.events as { subtype?: string }[]).some((event) => event.subtype === 'interrupt_ignored'))
    const first = (await harness.agents()).find((entry) => entry.event === 'start')!
    await waitUntil(async () => (alive(first.pid as number) ? undefined : true), 15_000, 'the stubborn agent to end')
    await harness.call('session_send', { sessionId, message: 'something short' })
    const done = await harness.waitForStatus(sessionId, (body) => body.status === 'waiting_for_input')
    assert.match((done.lastResult as { text: string }).text, /something short/)
    const starts = (await harness.agents()).filter((entry) => entry.event === 'start')
    assert.deepEqual(starts.map((entry) => entry.resume), [false, true])
  } finally {
    await harness.cleanup()
  }
})

test('no turn is given a spending cap, even with the retired maxBudgetUsd stored', { timeout: 120_000 }, async () => {
  const harness = await createCodingHarness({ codingSessions: { maxBudgetUsd: 5 } })
  try {
    const started = await harness.call('session_start', { agent: 'claude', root: 'work', prompt: 'first' })
    const sessionId = started.body.sessionId as string
    await harness.waitForStatus(sessionId, (body) => body.status === 'waiting_for_input')
    await harness.call('session_send', { sessionId, message: 'second' })
    const done = await harness.waitForStatus(sessionId, (body) => body.status === 'waiting_for_input' && body.turn === 2)
    assert.match((done.lastResult as { text: string }).text, /second/)
    // One process takes both turns: nothing restarts it to hand a turn a fresh budget.
    const starts = (await harness.agents()).filter((entry) => entry.event === 'start')
    assert.deepEqual(starts.map((entry) => entry.resume), [false])
    assert.ok(!(starts[0]!.argv as string[]).includes('--max-budget-usd'))
  } finally {
    await harness.cleanup()
  }
})

test('an idle agent is ended, its host leaves, and the next message resumes the same session', { timeout: 120_000 }, async () => {
  const harness = await createCodingHarness({ codingSessions: { idleMinutes: 0.05 } })
  try {
    const started = await harness.call('session_start', { agent: 'claude', root: 'work', prompt: 'short task' })
    const sessionId = started.body.sessionId as string
    await harness.waitForStatus(sessionId, (body) => body.status === 'waiting_for_input')
    const first = (await harness.agents()).find((entry) => entry.event === 'start')!
    const lock = join(harness.stateDir, 'sessions', sessionId, 'host.lock')
    await waitUntil(async () => (!alive(first.pid as number) && !existsSync(lock) ? true : undefined), 30_000, 'the idle agent to end')
    assert.equal((await harness.call('session_status', { sessionId })).body.status, 'waiting_for_input', 'idle is not lost')
    await harness.call('session_send', { sessionId, message: 'one more thing' })
    const done = await harness.waitForStatus(sessionId, (body) => body.status === 'waiting_for_input' && body.turn === 2)
    assert.match((done.lastResult as { text: string }).text, /one more thing/)
    const starts = (await harness.agents()).filter((entry) => entry.event === 'start')
    assert.deepEqual(starts.map((entry) => entry.resume), [false, true])
    assert.equal(starts[1]!.sessionId, first.sessionId)
  } finally {
    await harness.cleanup()
  }
})
