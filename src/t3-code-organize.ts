import { canonicalExecutorJson, isT3GroupAction, type T3LocalOrganizeRequest, type T3LocalSnapshot,
  type T3ThreadOrganizeError, type T3ThreadOrganizeResult } from '@nessie/executor-protocol'
import type { LocalCommandPolicy } from './command-policy.js'
import { dispatchLocalT3Organize } from './t3-code-owner-client.js'
import { openLocalT3Sessions, readLocalT3Sessions } from './t3-local-sessions.js'

type Row = T3LocalSnapshot['rows'][number]
const refusesState = (input: T3LocalOrganizeRequest['input'], row: Row, snapshot: T3LocalSnapshot):
  T3ThreadOrganizeError | undefined => {
  if (isT3GroupAction(input.action)) {
    if (!snapshot.supportsGroups) return snapshot.groupsAvailability === 'disabled'
      ? 'groups_disabled' : 'groups_unsupported'
  } else if (row.archived && input.action !== 'unarchive') return 'archived'
  if (input.action === 'snooze' && row.status === 'approval') return 'approval'
  if ((input.action === 'settle' || input.action === 'archive') && (row.running || row.section === 'working')) {
    return 'working'
  }
}

export async function organizeLocalT3Thread(command: T3LocalOrganizeRequest,
  options: { read?: typeof readLocalT3Sessions; dispatch?: typeof dispatchLocalT3Organize
    current?: () => boolean; policy?: LocalCommandPolicy } = {},
): Promise<T3ThreadOrganizeResult> {
  const source = options.read ? undefined : await openLocalT3Sessions().catch(() => undefined)
  const read = options.read ?? (() => source?.read(command.threadId) ?? Promise.resolve(undefined))
  const current = options.current ?? (() => true)
  const before = await read().catch(() => undefined)
  if (!before || before === 'busy') return { ok: false, code: 'offline' }
  if (!current()) return { ok: false, code: 'not_sent' }
  const { input, threadId } = command
  const row = before.rows.find(item => item.id === threadId)
  if (before.environmentId !== command.environmentId || !row) return { ok: false, code: 'gone' }
  const refusal = refusesState(input, row, before)
  if (refusal) return { ok: false, code: refusal }
  const group = input.action === 'create_group' ? { id: command.id, name: input.name }
    : input.action === 'group' ? input.group : undefined
  const result = await (options.dispatch ?? dispatchLocalT3Organize)({
    ...command, group, previousGroup: row.group,
  }, current, options.policy, source)
  const code = typeof result === 'string' ? result : result.code
  const reason = typeof result === 'object' ? result.reason : undefined
  if (code !== 'applied' && code !== 'unknown' && code !== 'refused') return { ok: false, code }
  const sample = await read().catch(() => undefined)
  const after = sample && sample !== 'busy' && sample.environmentId === before.environmentId ? sample : undefined
  const observed = after?.rows.find(item => item.id === threadId)
  if (code === 'applied' && observed && after?.observedAt) {
    return { ok: true, row: observed, observedAt: after.observedAt }
  }
  if (code === 'refused' && after) {
    if (!observed) return { ok: false, code: 'gone' }
    const changed = refusesState(input, observed, after)
    if (changed) return { ok: false, code: changed, row: observed }
    if (isT3GroupAction(input.action)
      && canonicalExecutorJson(observed.group ?? null) !== canonicalExecutorJson(row.group ?? null)) {
      return { ok: false, code: 'group_changed', row: observed }
    }
  }
  return { ok: false, code: code === 'refused' ? code : 'unknown',
    ...(reason ? { reason } : {}), ...(observed ? { row: observed } : {}) }
}
