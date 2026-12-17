import { isT3GroupAction, t3OrganizeCall, type T3LocalOrganizeRequest,
  type T3ThreadOrganizeResult } from '@nessie/executor-protocol'
import { z } from 'zod'
import { withT3Loopback } from './t3-code-catalog.js'
import { runT3Cli } from './t3-code-mcp.js'
import { readLocalT3Sessions } from './t3-local-sessions.js'

const receipt = z.object({ sequence: z.number().int().nonnegative() })
const failure = z.object({ code: z.string() })
const wrappedFailure = z.object({ error: failure })
const environment = z.object({ environmentId: z.string().uuid() })

export async function organizeLocalT3Thread(command: T3LocalOrganizeRequest,
  options: { read?: typeof readLocalT3Sessions; connect?: typeof withT3Loopback; current?: () => boolean } = {}
): Promise<T3ThreadOrganizeResult> {
  const read = options.read ?? readLocalT3Sessions
  const current = () => (options.current?.() ?? true) && Date.parse(command.expiresAt) > Date.now()
  const before = await read()
  if (!before || before === 'busy') return { ok: false, code: 'offline' }
  const row = before.rows.find(item => item.id === command.threadId)
  if (!current() || before.environmentId !== command.environmentId || !row) return { ok: false, code: 'gone' }
  const { input, threadId } = command
  const groupAction = isT3GroupAction(input.action)
  if (groupAction && !before.supportsGroups) return { ok: false, code: 'groups_unsupported' }
  if ((input.action === 'settle' || input.action === 'archive') && (row.running || row.section === 'working')) {
    return { ok: false, code: 'working' }
  }
  if (input.action === 'snooze' && Date.parse(input.snoozedUntil) <= Date.now()) return { ok: false, code: 'refused' }
  const effective = input.action === 'create_group'
    ? { action: 'group' as const, group: { id: command.id, name: input.name } } : input
  const wire = t3OrganizeCall(threadId, effective)
  try {
    return await (options.connect ?? withT3Loopback)<T3ThreadOrganizeResult>(process.env.T3_CLI_PATH ?? 't3', runT3Cli, true, async client => {
      const tools = await client.listTools(undefined, { timeout: 5000 })
      if (!tools.tools.some(tool => tool.name === wire.name)) {
        return { ok: false, code: groupAction ? 'groups_unsupported' : 'organize_unsupported' }
      }
      const timeout = { timeout: 5000 }
      const identity = await client.callTool({ name: 't3_environment_read', arguments: {} }, undefined, timeout)
      if (!current() || identity.isError
        || environment.safeParse(identity.structuredContent).data?.environmentId !== command.environmentId) {
        return { ok: false, code: 'gone' }
      }
      let moved = false
      if (effective.action === 'group' && row.group && row.group.id !== effective.group.id) {
        const reply = await client.callTool(t3OrganizeCall(threadId, { action: 'ungroup' }), undefined, timeout)
        if (reply.isError || !receipt.safeParse(reply.structuredContent).success || !current()) {
          return { ok: false, code: 'unknown' }
        }
        moved = true
      }
      const response = await client.callTool(wire, undefined, timeout)
      if (response.isError && !moved) {
        const payload = response.structuredContent
        const parsed = wrappedFailure.safeParse(payload).data?.error ?? failure.safeParse(payload).data
        if (parsed?.code === 'thread_not_found') return { ok: false, code: 'gone' }
        if (parsed?.code === 'capability_denied') return { ok: false, code: 'denied' }
        return { ok: false, code: parsed ? 'refused' : 'unknown' }
      }
      if (response.isError || !receipt.safeParse(response.structuredContent).success) return { ok: false, code: 'unknown' }
      const after = await read()
      if (!after || after === 'busy' || after.environmentId !== before.environmentId) return { ok: false, code: 'unknown' }
      const observed = after.rows.find(item => item.id === threadId)
      return observed && after.observedAt ? { ok: true, row: observed, observedAt: after.observedAt }
        : { ok: false, code: 'unknown' }
    })
  } catch { return { ok: false, code: 'unknown' } }
}
