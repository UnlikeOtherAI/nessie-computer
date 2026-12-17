import assert from 'node:assert/strict'
import test from 'node:test'
import { t3OrganizeCall, T3LocalSessionRowSchema, T3ThreadOrganizeSchema } from '@nessie/executor-protocol'

test('allows old reports and checks exact group fields', () => {
  const row = { id: 'thread-1', title: 'Checkout', updatedAt: '2026-12-17T21:00:00Z', running: false }
  assert.ok(T3LocalSessionRowSchema.safeParse(row).success)
  assert.ok(T3LocalSessionRowSchema.safeParse({ ...row, archived: true, section: 'archived',
    group: { id: 'checkout', name: 'Checkout', color: 'gray' } }).success)
  assert.equal(T3LocalSessionRowSchema.safeParse({ ...row, group: { id: 'checkout', name: 'Checkout', token: 'no' } }).success, false)
})

test('the T3 MCP request carries ISO snooze time and excludes Nessie-only fields', () => {
  const snoozedUntil = '2026-12-17T21:00:00Z'
  assert.deepEqual(t3OrganizeCall('thread-1', { action: 'snooze', snoozedUntil }),
    { name: 't3_thread_organize', arguments: { threadId: 'thread-1', action: 'snooze', snoozedUntil } })
  assert.deepEqual(t3OrganizeCall('thread-1', { action: 'group', group: { id: 'g', name: 'Docs', color: 'blue' } }),
    { name: 't3_thread_group', arguments: { threadId: 'thread-1', action: 'group', group: { id: 'g', name: 'Docs' } } })
  assert.equal(T3ThreadOrganizeSchema.safeParse({ action: 'snooze' }).success, false)
})
