import { dirname } from 'node:path'
import { parseExecutorCommandPattern, type T3LocalOrganizeRequest,
  type T3ThreadGroup, type T3ThreadOrganizeError } from '@nessie/executor-protocol'
import { z } from 'zod'
import { localTerminalCommandRefusal, type LocalCommandPolicy } from './command-policy.js'
import { locateT3Cli } from './local-app-discovery.js'
import { resolveT3CliLaunch, runT3Launch, safeT3Reason, T3CodeMcpError } from './t3-code-cli.js'
import { readT3Runtime, t3DataDir } from './t3-connect-discovery.js'
import { LocalT3HttpError, localT3Json, readT3Descriptor } from './t3-code-loopback.js'
import type { openLocalT3Sessions } from './t3-local-sessions.js'
import { verifyT3LocalSource } from './t3-local-source.js'

const subject = 'nessie-computer-organize'
const scope = 'orchestration:operate'
const timeout = 5_000
const grant = z.object({ token: z.string().min(1).max(4096), sessionId: z.string().min(1).max(200),
  subject: z.literal(subject), method: z.literal('bearer-access-token'), scopes: z.tuple([z.literal(scope)]) })
const ticket = z.object({ ticket: z.string().min(1).max(4096) })
type Dispatch = T3LocalOrganizeRequest & { group?: T3ThreadGroup; previousGroup?: T3ThreadGroup | null }

const ownerLocation = (directory: string) => ['--base-dir', dirname(directory)]
export const t3OwnerIssueArgs = (directory = t3DataDir()) => [
  'auth', 'session', 'issue', ...ownerLocation(directory), '--subject', subject, '--scope', scope,
  '--ttl', '30s', '--label', 'Nessie Computer session organization', '--json',
]
export const t3OwnerRevokeArgs = (directory: string, id: string) =>
  ['auth', 'session', 'revoke', ...ownerLocation(directory), '--', id]

export function mayOrganizeT3(policy: LocalCommandPolicy, directory = t3DataDir(),
  launch?: ReturnType<typeof resolveT3CliLaunch>, issue = t3OwnerIssueArgs(directory)) {
  const argv = (args: string[]) => [['t3', ...args], ...(launch ? [[launch.program, ...launch.prefix, ...args]] : [])]
  const rejects = (rules: LocalCommandPolicy, args: string[]) => argv(args).some((command, index) =>
    localTerminalCommandRefusal(index ? { ...rules, mode: 'all' } : rules, command))
  if (rejects(policy, issue)) return false
  const revoke = t3OwnerRevokeArgs(directory, 'temporary-session')
  const allowlist = policy.allowlist.filter(rule => {
    const pattern = parseExecutorCommandPattern(rule)
    return pattern?.permitsFurtherArguments && pattern.argumentPrefix.length < revoke.length
  })
  if (rejects({ ...policy, allowlist }, revoke)) return false
  // The CLI generates the ID after issue. A deny rule on any possible ID
  // must be accounted for before creating a session that needs cleanup.
  return policy.denylist.every(rule => {
    const last = parseExecutorCommandPattern(rule)?.argumentPrefix.at(-1)
    return !last || !rejects({ mode: 'all', allowlist: [], denylist: [rule] }, t3OwnerRevokeArgs(directory, last))
  })
}

const wireGroup = (group?: T3ThreadGroup | null) => group ? {
  id: group.id, name: group.name, ...(group.icon ? { icon: group.icon } : {}),
} : null

export function t3OwnerOrganizePayload({ id: commandId, threadId, input, group, previousGroup }: Dispatch) {
  const common = { commandId, threadId }
  switch (input.action) {
    case 'group': case 'create_group': case 'ungroup':
      return { ...common, type: 'thread.group.set', group: wireGroup(group), expectedGroup: wireGroup(previousGroup) }
    case 'unsettle': case 'unsnooze':
      return { ...common, type: 'thread.' + input.action, reason: 'user' }
    case 'snooze':
      return { ...common, type: 'thread.snooze', snoozedUntil: input.snoozedUntil }
    case 'settle': case 'archive': case 'unarchive': case 'pin': case 'unpin':
      return { ...common, type: 'thread.' + input.action }
  }
}

const fault = z.object({ _tag: z.string().optional(), name: z.string().optional(),
  commandId: z.string().optional(), commandType: z.string().optional(),
  detail: z.string().optional(), cause: z.unknown().optional() }).refine(value => Boolean(value._tag || value.name))
const rpcExit = z.object({ _tag: z.literal('Exit'), requestId: z.literal('1'),
  exit: z.union([z.object({ _tag: z.literal('Success'), value: z.object({ sequence: z.number().int().nonnegative() }) }),
    z.object({ _tag: z.literal('Failure'), cause: z.array(z.object({ _tag: z.string(),
      error: fault.optional() })) })]) })

type Outcome = T3ThreadOrganizeError | 'applied' | { code: 'refused' | 'unknown'; reason?: string }
function faultTags(value: unknown, depth = 0): string[] {
  const parsed = fault.safeParse(value)
  if (depth >= 5 || !parsed.success) return []
  const own = [parsed.data._tag, parsed.data.name].filter((tag): tag is string => Boolean(tag))
  return [...own, ...faultTags(parsed.data.cause, depth + 1)]
}

export function t3OwnerCommandFailure(error: z.infer<typeof fault>,
  payload: ReturnType<typeof t3OwnerOrganizePayload>): Outcome {
  const tag = error._tag ?? error.name
  if (tag === 'EnvironmentAuthorizationError') return 'access_too_low'
  if (tag !== 'OrchestrationV2DispatchCommandError'
    || error.commandId !== payload.commandId || error.commandType !== payload.type) return 'unknown'
  const tags = faultTags(error.cause)
  if (tags.includes('ProjectionStoreThreadNotFoundError')) return 'gone'
  const reason = safeT3Reason(error.detail)
  const storage = tags.some(tag => ['SqlError', 'OrchestratorDomainEventStreamError'].includes(tag))
  return { code: storage ? 'unknown' : 'refused', ...(reason ? { reason } : {}) }
}

export function sendT3OwnerCommand(url: URL,
  payload: ReturnType<typeof t3OwnerOrganizePayload>, isCurrent: () => boolean) {
  return new Promise<Outcome>(resolve => {
    let sent = false
    let finished = false
    const ws = new WebSocket(url)
    const finish = (outcome: Outcome) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve(outcome)
      ws.close()
    }
    const lost = () => finish(sent ? 'unknown' : 'offline')
    const timer = setTimeout(lost, timeout)
    ws.addEventListener('open', () => {
      if (!isCurrent()) { finish('not_sent'); return }
      try {
        ws.send(JSON.stringify({ _tag: 'Request', id: '1', tag: 'orchestration.dispatchCommand', payload, headers: [] }))
        sent = true
      } catch { lost() }
    }, { once: true })
    ws.addEventListener('error', lost, { once: true })
    ws.addEventListener('close', lost, { once: true })
    ws.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string' || data.length > 64 * 1024) { lost(); return }
      try {
        const raw: unknown = JSON.parse(data)
        for (const part of Array.isArray(raw) ? raw : [raw]) {
          const parsed = rpcExit.safeParse(part)
          if (!parsed.success) continue
          const { exit } = parsed.data
          if (exit._tag === 'Success') { finish('applied'); return }
          const failure = exit.cause.find(item => item.error)?.error
          finish(failure ? t3OwnerCommandFailure(failure, payload) : 'unknown')
        }
      } catch { lost() }
    })
  })
}

export async function dispatchLocalT3Organize(command: Dispatch, isCurrent: () => boolean, policy?: LocalCommandPolicy,
  source?: Awaited<ReturnType<typeof openLocalT3Sessions>>)
  : Promise<Outcome> {
  const directory = source?.directory ?? t3DataDir()
  try {
    const runtime = source?.runtime ?? await readT3Runtime(directory)
    if (!runtime || (!source && !await verifyT3LocalSource(directory, runtime))) return 'offline'
    const environmentId = source?.environmentId ?? (await readT3Descriptor(runtime)).environmentId
    if (environmentId !== command.environmentId) return 'gone'
    if (!isCurrent()) return 'not_sent'
    const cli = await locateT3Cli()
    if (!cli) return 'organize_unsupported'
    const launch = resolveT3CliLaunch(cli)
    const allowed = (args: string[]) => !policy
      || (!localTerminalCommandRefusal(policy, ['t3', ...args]) && !localTerminalCommandRefusal(
        { ...policy, mode: 'all' }, [launch.program, ...launch.prefix, ...args]))
    if (policy && !mayOrganizeT3(policy, directory, launch)) return 'denied'
    const issued = grant.parse(await runT3Launch(launch, t3OwnerIssueArgs(directory), timeout))
    const revoke = t3OwnerRevokeArgs(directory, issued.sessionId)
    if (!allowed(revoke)) return 'denied'
    try {
      const live = await readT3Runtime(directory)
      if (live?.pid !== runtime.pid || live.port !== runtime.port || !await verifyT3LocalSource(directory, live)) return 'gone'
      if (!isCurrent()) return 'not_sent'
      const socket = new URL('ws://127.0.0.1:' + runtime.port + '/ws')
      socket.searchParams.set('orchestrationProtocol', '2')
      const reply = ticket.parse(await localT3Json(runtime, '/api/auth/websocket-ticket/rpc', issued.token))
      socket.searchParams.set('wsTicket', reply.ticket)
      return await sendT3OwnerCommand(socket, t3OwnerOrganizePayload(command), isCurrent)
    } finally {
      await runT3Launch(launch, revoke, timeout).catch(() => undefined)
    }
  } catch (error) {
    if (error instanceof LocalT3HttpError && (error.status === 401 || error.status === 403)) return 'access_too_low'
    if (error instanceof T3CodeMcpError && error.code === 't3_cli_unsupported_shim') return 'organize_unsupported'
    if (error instanceof T3CodeMcpError) return { code: 'refused', reason: error.message }
    return 'offline'
  }
}
