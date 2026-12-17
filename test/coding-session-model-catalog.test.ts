import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CODING_MODEL_UNAVAILABLE, freshExecutorCodingModelCatalog } from '@nessie/executor-protocol'
import type { CodingAgentConfig } from '../src/coding-session/config.js'
import { projectCodingModels, readCodexModelPages } from '../src/coding-session/model-catalog.js'
import { startDiscoveredChoice } from '../src/coding-session/session-choice.js'

const digest = `sha256:${'a'.repeat(64)}`
const config: CodingAgentConfig = {
  command: ['codex'], args: [], allowedTools: [], disallowedTools: [], discoverModels: true, efforts: ['low', 'high'],
}

test('Codex discovery follows every cursor, refuses loops and marks restricted choices', async () => {
  const calls: unknown[] = []
  const data = await readCodexModelPages(async (method, args) => {
    calls.push([method, args.cursor])
    return args.cursor === undefined ? { nextCursor: 'page-2', data: [
      { model: 'fast-model', isDefault: true, description: 'For routine fast edits',
        supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fastest' }, { reasoningEffort: 'xhigh' }] },
    ] } : { nextCursor: null, data: [
      { model: 'review-model', description: 'For complex code review',
        supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'Deep review' }] },
      { model: 'hidden-model', hidden: true },
    ] }
  })
  assert.deepEqual(calls, [['model/list', undefined], ['model/list', 'page-2']])
  const projected = projectCodingModels('codex', data, config)
  assert.equal(projected.status, 'listed')
  if (projected.status !== 'listed') assert.fail('expected models')
  const choices = projected.models.map(row => [
    row.id, row.efforts?.filter(effort => effort.selectable).map(effort => effort.level),
  ])
  assert.deepEqual(choices, [['fast-model', ['low']], ['review-model', ['high']]])
  assert.equal(projected.models[1]?.description, 'For complex code review')
  const restricted = projectCodingModels('codex', data, { ...config, models: [] })
  assert.equal(restricted.status, 'listed')
  if (restricted.status !== 'listed') assert.fail('expected provider default')
  assert.deepEqual(restricted.models.map(row => [row.id, row.selectable]),
    [['fast-model', false], ['review-model', false]])
  await assert.rejects(readCodexModelPages(async () => ({ nextCursor: 'repeat', data: [] })), /cursor is invalid/)
})

test('start checks a fresh model list and refuses a vanished or restricted choice', async () => {
  let catalog = projectCodingModels('claude', [{ value: 'review', resolvedModel: 'claude-review-v2',
    supportedEffortLevels: ['high'], description: 'Long multi-file reviews' }], config)
  const read = async (refresh?: boolean) => {
    assert.equal(refresh, true)
    return { configDigest: digest, checkedAt: new Date().toISOString(), providers: { claude: catalog } }
  }
  assert.deepEqual(await startDiscoveredChoice('claude', config, { model: 'review', effort: 'high' }, read),
    { model: 'review', effort: 'high' })
  await assert.rejects(startDiscoveredChoice('claude', config, { model: 'review', effort: 'low' }, read),
    { code: CODING_MODEL_UNAVAILABLE })
  catalog = { status: 'unknown' }
  await assert.rejects(startDiscoveredChoice('claude', config, { model: 'review' }, read),
    { code: CODING_MODEL_UNAVAILABLE })
  catalog = { status: 'unavailable', reason: 'signed_out' }
  await assert.rejects(startDiscoveredChoice('claude', config, {}, read), { code: CODING_MODEL_UNAVAILABLE })
  catalog = projectCodingModels('claude', [], config)
  await assert.rejects(startDiscoveredChoice('claude', config, { model: 'review' }, read),
    { code: CODING_MODEL_UNAVAILABLE })
})

test('provider observations expire and are tied to the reviewed configuration', async () => {
  const fresh = await Promise.resolve({ configDigest: digest, checkedAt: '2026-12-02T12:00:00.000Z',
    providers: { codex: { status: 'unknown' } } })
  assert.ok(freshExecutorCodingModelCatalog(fresh, digest, Date.parse('2026-12-02T12:02:00Z')))
  assert.equal(freshExecutorCodingModelCatalog(fresh, digest, Date.parse('2026-12-02T12:06:00Z')), undefined)
  assert.equal(freshExecutorCodingModelCatalog(fresh, 'older-config', Date.parse('2026-12-02T12:02:00Z')), undefined)
})
