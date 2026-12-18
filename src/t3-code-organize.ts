import { isT3GroupAction, type T3LocalOrganizeRequest, type T3ThreadOrganizeResult } from '@nessie/executor-protocol'
import type { LocalCommandPolicy } from './command-policy.js'
import { dispatchLocalT3Organize } from './t3-code-owner-client.js'
import { readLocalT3Sessions } from './t3-local-sessions.js'

export async function organizeLocalT3Thread(command: T3LocalOrganizeRequest,
  options: { read?: typeof readLocalT3Sessions; dispatch?: typeof dispatchLocalT3Organize
    current?: () => boolean; policy?: LocalCommandPolicy } = {},
): Promise<T3ThreadOrganizeResult> {
  const read = options.read ?? readLocalT3Sessions
  const current = options.current ?? (() => true)
  const before = await read()
  if (!before || before === 'busy') return { ok: false, code: 'offline' }
  const row = before.rows.find(item => item.id === command.threadId)
  if (!current() || before.environmentId !== command.environmentId || !row) return { ok: false, code: 'gone' }
  const { input, threadId } = command
  if (isT3GroupAction(input.action) && !before.supportsGroups) {
    return { ok: false, code: before.groupsAvailability === 'disabled' ? 'groups_disabled' : 'groups_unsupported' }
  }
  if ((input.action === 'settle' || input.action === 'archive') && (row.running || row.section === 'working')) {
    return { ok: false, code: 'working' }
  }
  const group = input.action === 'create_group' ? { id: command.id, name: input.name }
    : input.action === 'group' ? input.group : undefined
  const result = await (options.dispatch ?? dispatchLocalT3Organize)({
    ...command, group, previousGroup: row.group,
  }, current, options.policy)
  if (result !== 'applied' && result !== 'unknown') return { ok: false, code: result }
  const after = await read()
  const observed = after && after !== 'busy' && after.environmentId === before.environmentId
    ? after.rows.find(item => item.id === threadId) : undefined
  if (result === 'applied' && observed && after && after !== 'busy' && after.observedAt) {
    return { ok: true, row: observed, observedAt: after.observedAt }
  }
  return { ok: false, code: 'unknown', ...(observed ? { row: observed } : {}) }
}
