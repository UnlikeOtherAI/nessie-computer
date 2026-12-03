import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { ExecutorCodingSessionsFactsSchema, executorCodingSessionChoices } from '@nessie/executor-protocol'

import {
  codingAgentChoices,
  codingSessionsConfigDigest,
  codingSessionsConfigInput,
  normalizeCodingSessionsConfig,
} from '../src/coding-session/config.js'
import { launchChoice, startChoice } from '../src/coding-session/session-choice.js'
import { codingSessionsFacts } from '../src/coding-sessions-policy.js'

/**
 * The model and thinking effort a session's start may choose: the owner's
 * reviewed lists per agent, the facts that state them, the bridge's refusal
 * of anything else, and the host's second look before an agent runs.
 */

const file = (agents: Record<string, unknown>) => ({
  codingSessions: { roots: [{ name: 'nessie', path: join(tmpdir(), 'nessie-root') }], agents },
})

test('CLI profile directories are reviewed locally and never published in capability facts', () => {
  const accountProfiles = ['private-home-a', 'private-home-b'].map(name => join(tmpdir(), name))
  const single = normalizeCodingSessionsConfig(file({ codex: { command: ['codex'] } }))
  const pool = normalizeCodingSessionsConfig(file({ codex: { command: ['codex'], accountProfiles } }))
  const digest = codingSessionsConfigDigest(pool)
  assert.notEqual(digest, codingSessionsConfigDigest(single))
  assert.deepEqual(normalizeCodingSessionsConfig({ codingSessions: codingSessionsConfigInput(pool) }), pool)
  assert.doesNotMatch(JSON.stringify(codingSessionsFacts(pool, digest)), /private-home|accountProfiles/u)
  assert.throws(() => normalizeCodingSessionsConfig(file({
    codex: { command: ['codex'], accountProfiles: ['relative'] },
  })))
})

test('a file that names no models or efforts keeps the digest it was reviewed with', () => {
  const older = normalizeCodingSessionsConfig(file({ claude: { command: ['/usr/local/bin/claude'], model: 'opus' } }))
  assert.deepEqual(older.agents.claude, {
    command: ['/usr/local/bin/claude'], args: [], allowedTools: [], disallowedTools: [], model: 'opus',
  }, 'nothing is filled in for the new keys, so the canonical form, and its digest, is what it was')
  assert.equal(codingSessionsConfigDigest(older), codingSessionsConfigDigest(
    normalizeCodingSessionsConfig({ codingSessions: codingSessionsConfigInput(older) })), 'and stays so through input')
  const widened = normalizeCodingSessionsConfig(file({
    claude: { command: ['/usr/local/bin/claude'], model: 'opus', models: ['sonnet'], efforts: ['high'] },
  }))
  assert.notEqual(codingSessionsConfigDigest(widened), codingSessionsConfigDigest(older), 'the digest covers the lists')
  assert.deepEqual(normalizeCodingSessionsConfig({ codingSessions: codingSessionsConfigInput(widened) }), widened,
    'and they round-trip through the configuration input')
})

test('models and efforts are refused unless they are distinct names and the agent\'s own levels', () => {
  const refused = (agents: Record<string, unknown>, message: RegExp) => assert.throws(
    () => normalizeCodingSessionsConfig(file(agents)), message, JSON.stringify(agents))
  refused({ claude: { command: ['claude'], models: ['opus', 'opus'] } }, /models names distinct model names/)
  refused({ claude: { command: ['claude'], models: ['--dangerously-skip-permissions'] } }, /models names distinct/)
  refused({ claude: { command: ['claude'], efforts: ['minimal'] } }, /efforts names distinct levels from: low, medium, high, xhigh, max/)
  refused({ codex: { command: ['codex'], efforts: ['max'] } }, /efforts names distinct levels from: minimal, low, medium, high, xhigh/)
  refused({ codex: { command: ['codex'], efforts: 'high' } }, /efforts must be a list/)
  refused({ claude: { command: ['claude'], effort: 'high' } }, /unknown keys: effort/)
  const sixteen = Array.from({ length: 16 }, (_, index) => `model-${index}`)
  refused({ claude: { command: ['claude'], model: 'opus', models: sixteen } }, /name at most 16 models together/)
  const { claude } = normalizeCodingSessionsConfig(file({
    claude: { command: ['claude'], model: 'model-0', models: sixteen },
  })).agents
  assert.ok(claude)
  assert.equal(codingAgentChoices(claude).models.length, 16, 'a default among the models counts once')
})

test('a start may choose the configured model, a listed one and a listed effort; defaults when unset', () => {
  assert.deepEqual(codingAgentChoices({ args: [], model: 'opus', models: ['sonnet', 'opus'] }),
    { models: ['opus', 'sonnet'], efforts: ['low', 'medium', 'high'] })
  assert.deepEqual(codingAgentChoices({ args: [] }), { models: [], efforts: ['low', 'medium', 'high'] },
    'no model configured: only the CLI\'s own')
  assert.deepEqual(codingAgentChoices({ args: [], efforts: [] }).efforts, [], 'an empty list allows no choice')
  // The owner's own args fix what they pass: they come last, and would win.
  assert.deepEqual(codingAgentChoices({ args: ['--effort', 'high', '--model=opus'], models: ['sonnet'] }),
    { models: [], efforts: [] })
  const configured = { command: ['claude'], args: [], allowedTools: [], disallowedTools: [], model: 'opus', models: ['sonnet'] }
  assert.deepEqual(startChoice('claude', configured, { model: 'sonnet', effort: 'medium' }), { model: 'sonnet', effort: 'medium' })
  assert.deepEqual(startChoice('claude', configured, {}), {})
  assert.throws(() => startChoice('claude', configured, { model: 'haiku' }),
    { code: 'coding_session_invalid_arguments', message: /Claude Code: opus, sonnet\. Leave it out/ })
  assert.throws(() => startChoice('codex', { ...configured, efforts: [] }, { effort: 'high' }),
    { code: 'coding_session_invalid_arguments', message: /allows no effort choice for Codex/ })
  // The host looks again: a model the owner has since withdrawn never runs.
  assert.deepEqual(launchChoice(configured, { model: 'sonnet', effort: 'high' }), { model: 'sonnet', effort: 'high' })
  assert.equal(launchChoice({ ...configured, models: [] }, { model: 'sonnet' }), undefined)
  assert.equal(launchChoice({ ...configured, efforts: ['low'] }, { effort: 'high' }), undefined)
})

test('the facts state each agent\'s lists, and survive the schema both with and without them', () => {
  const config = normalizeCodingSessionsConfig(file({
    claude: { command: ['claude'], model: 'opus', models: ['sonnet'], efforts: ['high', 'max'] },
    codex: { command: ['codex'] },
  }))
  const facts = codingSessionsFacts(config, `sha256:${'d'.repeat(64)}`)
  assert.deepEqual(facts.models, { claude: ['opus', 'sonnet'], codex: [] })
  assert.deepEqual(facts.efforts, { claude: ['high', 'max'], codex: ['low', 'medium', 'high'] })
  assert.deepEqual(ExecutorCodingSessionsFactsSchema.parse(JSON.parse(JSON.stringify(facts))), facts)
  assert.deepEqual(executorCodingSessionChoices(facts, 'claude'), { models: ['opus', 'sonnet'], efforts: ['high', 'max'] })
  // An older daemon's facts state neither: no choice at all, not an empty one.
  const { models: _models, efforts: _efforts, ...older } = facts
  assert.deepEqual(executorCodingSessionChoices(ExecutorCodingSessionsFactsSchema.parse(older), 'claude'), {})
  // A terminal never states lists, an unoffered agent cannot, and an agent takes only its own levels.
  for (const wrong of [
    { ...facts, models: { ...facts.models, terminal: [] } },
    { ...facts, efforts: { claude: ['high'] } },
    { ...facts, efforts: { ...facts.efforts, claude: ['minimal'] } },
  ]) {
    assert.equal(ExecutorCodingSessionsFactsSchema.safeParse(wrong).success, false, JSON.stringify(wrong))
  }
})
