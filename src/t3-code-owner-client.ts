import { dirname } from 'node:path'
import type { T3LocalOrganizeRequest, T3ThreadGroup, T3ThreadOrganizeError } from '@nessie/executor-protocol'
import { z } from 'zod'
import { localTerminalCommandRefusal, type LocalCommandPolicy } from './command-policy.js'
import { locateT3Cli } from './local-app-discovery.js'
import { resolveT3CliLaunch, runT3Launch } from './t3-code-cli.js'
import { readT3Runtime, t3DataDir } from './t3-connect-discovery.js'
import { localT3Json, readT3Descriptor } from './t3-code-loopback.js'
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

const rpcExit = z.object({ _tag: z.literal('Exit'), requestId: z.literal('1'),
  exit: z.union([z.object({ _tag: z.literal('Success'), value: z.object({ sequence: z.number().int().nonnegative() }) }),
    z.object({ _tag: z.literal('Failure'), cause: z.array(z.object({ _tag: z.string(),
      error: z.object({ _tag: z.string() }).optional() })) })]) })

type Outcome = T3ThreadOrganizeError | 'applied'
function sendOrganize(url: URL, payload: ReturnType<typeof t3OwnerOrganizePayload>, isCurrent: () => boolean) {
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
      if (!isCurrent()) { finish('gone'); return }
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
          const denied = exit.cause.some(item => item.error?._tag === 'EnvironmentAuthorizationError')
          finish(denied ? 'access_too_low' : 'unknown')
        }
      } catch { lost() }
    })
  })
}

export async function dispatchLocalT3Organize(command: Dispatch, isCurrent: () => boolean, policy?: LocalCommandPolicy)
  : Promise<Outcome> {
  const directory = t3DataDir()
  try {
    const runtime = await readT3Runtime(directory)
    if (!runtime || !await verifyT3LocalSource(directory, runtime)) return 'offline'
    const identity = await readT3Descriptor(runtime)
    if (identity.environmentId !== command.environmentId || !isCurrent()) return 'gone'
    const cli = await locateT3Cli()
    if (!cli) return 'organize_unsupported'
    const launch = resolveT3CliLaunch(cli)
    const allowed = (args: string[]) => !policy
      || (!localTerminalCommandRefusal(policy, ['t3', ...args]) && !localTerminalCommandRefusal(
        { ...policy, mode: 'all' }, [launch.program, ...launch.prefix, ...args]))
    const issue = t3OwnerIssueArgs(directory)
    if (!allowed(issue)) return 'denied'
    const issued = grant.parse(await runT3Launch(launch, issue, timeout))
    const revoke = ['auth', 'session', 'revoke', ...ownerLocation(directory), '--', issued.sessionId]
    if (!allowed(revoke)) return 'denied'
    try {
      const live = await readT3Runtime(directory)
      if (live?.pid !== runtime.pid || live.port !== runtime.port || !isCurrent()) return 'gone'
      const socket = new URL('ws://127.0.0.1:' + runtime.port + '/ws')
      socket.searchParams.set('orchestrationProtocol', '2')
      const reply = ticket.parse(await localT3Json(runtime, '/api/auth/websocket-ticket/rpc', issued.token))
      socket.searchParams.set('wsTicket', reply.ticket)
      return await sendOrganize(socket, t3OwnerOrganizePayload(command), isCurrent)
    } finally {
      await runT3Launch(launch, revoke, timeout).catch(() => undefined)
    }
  } catch { return 'offline' }
}
