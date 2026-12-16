import { z } from 'zod'

export class T3CodeMcpError extends Error {
  override readonly name = 'T3CodeMcpError'
  constructor(readonly code: string, message?: string) {
    super(message ?? code)
  }
}

export function invalid(field: string): never {
  throw new T3CodeMcpError('invalid_arguments', `Invalid ${field}.`)
}

export const nonEmptyString = (value: unknown, max: number, field: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) invalid(field)
  return value
}

export const count = (value: unknown, fallback: number, max: number, field: string) => {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) invalid(field)
  return value
}

export const environment = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u).refine(id => id !== 'all')
const thread = z.string().max(512).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:%-]*$/u)
export const sections = ['all', 'pinned', 'active', 'working', 'snoozed', 'settled'] as const
export type Source = { environmentId: string; label: string }
export type Unavailable = 'restricted' | 'expired' | 'unreachable'
export type Coverage = Source & { state: 'complete' | 'partial' | Unavailable }
export type Query = { tool: string; section: string; project?: string; environmentId?: string }
export type Target = { threadId: string; environmentId?: string; child: boolean }

// Keep the native id intact, including ':' and '%' in delegated ids. The suffix
// carries only a diagnostic hint for failed reads. It never selects authority.
export function targetOf(args: Record<string, unknown>): Target {
  const value = nonEmptyString(args.threadId, 660, 'threadId')
  const match = /^t3:([^:]+):([^#]+)(#child)?$/u.exec(value)
  if (value.startsWith('t3:') && !match) invalid('reference')
  const threadId = match?.[2] ?? value
  const environmentId = match?.[1] ?? args.environmentId
  if (environmentId !== undefined && (typeof environmentId !== 'string' || !environment.safeParse(environmentId).success
    || (args.environmentId !== undefined && args.environmentId !== environmentId))) invalid('environmentId')
  if (!thread.safeParse(threadId).success) invalid('threadId')
  return { threadId, environmentId, child: !!match?.[3] || threadId.startsWith('thread:delegated-task:') }
}

const stamp = z.string().datetime({ offset: true })
// Do not echo host-local paths, relay addresses or bearer material in display fields.
export const displayText = (text: string) => text
  .replace(/\b(?:https?|wss?):\/\/[^\s/]*\.t3coderelay\.com\b[^\s]*/giu, '[relay]')
  .replace(/(?:\/Users\/|[a-z]:\\Users\\)[^\s]+/giu, '[path]')
  .replace(/\bBearer\s+[^\s]+|\b(?:access[_-]?token|token|api[_-]?key)\s*[:=]\s*[^\s]+/giu, '[redacted]')
  .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]{8,})?/gu, '[redacted]')

const clip = (text: string, length: number) => {
  const last = text.charCodeAt(length - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length)
}
const compact = (max: number) => z.string().transform(s => clip(displayText(s), max))
const activity = new Set(['queued', 'preparing', 'starting', 'running', 'working', 'waiting'])

// Select the fields we publish. In particular never forward upstream links,
// workspaces, pending tasks, provider data or a parent's title.
export const summary = z.object({
  threadId: thread,
  projectId: z.string().min(1).max(512).transform(displayText),
  title: compact(240),
  updatedAt: stamp,
  status: compact(64),
  parentThreadId: thread.nullish(),
  relationshipToParent: z.enum(['fork', 'subagent']).nullish(),
  delegatedFrom: z.object({ threadId: thread, environmentId: environment }).nullish(),
  providerInstanceId: compact(80).optional(),
  model: compact(120).optional(),
  pinned: z.boolean().optional(),
  settled: z.boolean().optional(),
  snoozed: z.boolean().optional(),
  waitingForInput: z.boolean().optional(),
  pullRequestCount: z.number().int().nonnegative().optional(),
})

type Summary = z.infer<typeof summary>
type Metadata = {
  id: string; title: string; updatedAt: string; activityAt?: string; status?: string; section?: string; running: boolean
  projectId?: string; projectTitle?: string; model?: string; provider?: string
  pullRequestCount?: number; branch?: string
}

export function sessionRow(source: Source, data: Metadata, parentThreadId?: string, parentEnvironmentId?: string) {
  const id = thread.parse(data.id)
  const child = !!parentThreadId || id.startsWith('thread:delegated-task:')
  return {
    ...source, id, threadId: id, ref: `t3:${source.environmentId}:${id}${child ? '#child' : ''}`,
    kind: child ? 'delegated' : 'standalone', parentThreadId, parentEnvironmentId,
    projectId: data.projectId,
    projectTitle: data.projectTitle && clip(displayText(data.projectTitle), 120),
    title: clip(displayText(data.title), 240), status: data.status ?? (data.running ? 'working' : 'ready'),
    updatedAt: data.updatedAt, activityAt: data.activityAt ?? data.updatedAt, running: data.running,
    section: data.section ?? (data.running ? 'working' : 'active'),
    provider: data.provider && clip(displayText(data.provider), 80),
    model: data.model && clip(displayText(data.model), 120),
    branch: data.branch && clip(displayText(data.branch), 160), pullRequestCount: data.pullRequestCount,
  }
}
export type Row = ReturnType<typeof sessionRow>

export function fromThread(source: Source, item: Summary, projectTitle?: string): Row {
  const running = activity.has(item.status)
  const section = item.snoozed ? 'snoozed' : item.settled ? 'settled' : item.pinned ? 'pinned'
    : running ? 'working' : 'active'
  const parent = item.relationshipToParent === 'subagent' ? item.parentThreadId : undefined
  return sessionRow(source, {
    id: item.threadId, title: item.title, updatedAt: item.updatedAt, status: item.status, section, running,
    model: item.model, provider: item.providerInstanceId, projectId: item.projectId, projectTitle,
    pullRequestCount: item.pullRequestCount,
  }, parent ?? item.delegatedFrom?.threadId, parent ? undefined : item.delegatedFrom?.environmentId)
}

export const textResult = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] })

// Account for JSON inside JSON, including escaped quotes, control characters,
// multibyte text, continuation and the daemon's terminal receipt.
export const fits = (data: unknown) => {
  const result = textResult(data)
  const text = result.content[0]!.text
  return text.length <= 10_000 && Buffer.byteLength(text) <= 10_000
    && Buffer.byteLength(JSON.stringify({ ...result, success: true })) <= 48 * 1024
}

const message = z.object({
  role: z.enum(['user', 'assistant', 'system']), text: z.string(), runId: compact(512).nullish(), truncated: z.boolean().optional(),
})
const localRead = z.object({ thread: summary, messages: z.array(message) })
const linkedRead = z.object({
  thread: summary, items: z.array(z.object({
    type: z.string(), text: z.string().nullish(), runId: compact(512).nullish(), textTruncated: z.boolean().optional(),
    position: z.number().int().nonnegative(), createdBy: z.string().nullish(),
  })),
})

export function readResult(target: Target, value: unknown, limit: number, source?: Source) {
  const parseLinked = () => {
    const { thread, items } = linkedRead.parse(value)
    const messages = items.sort((a, b) => a.position - b.position)
      .filter(item => item.type === 'user_message' || item.type === 'assistant_message')
      .map(item => ({
        role: item.type === 'assistant_message' ? 'assistant' : item.createdBy === 'system' ? 'system' : 'user',
        runId: item.runId,
        text: item.text ?? '', truncated: item.textTruncated,
      }))
    return { thread, messages }
  }
  const { thread, messages } = source ? parseLinked() : localRead.parse(value)
  if (thread.threadId !== target.threadId) throw new T3CodeMcpError('t3_read_mismatch')
  const header = source ? fromThread(source, thread) : thread
  const latest = messages.slice(-limit).map(entry => ({ ...entry, text: displayText(entry.text) }))
  const render = (length: number, chars: number) => {
    const entries = latest.slice(latest.length - length).map(entry => {
      const truncated = entry.truncated || entry.text.length > chars
      return { role: entry.role, runId: entry.runId,
        text: truncated ? clip(entry.text, chars) + '… [truncated]' : entry.text,
        ...(truncated ? { truncated: true } : {}) }
    })
    const truncated = length < latest.length || entries.some(m => m.truncated)
    return { complete: !truncated, truncated, thread: header, messages: entries }
  }
  // Keep a useful prefix of each recent message before spending the rest
  // of the page. Both truncation decisions are visible to the reader.
  let length = latest.length
  while (length > 1 && !fits(render(length, 32))) length--
  let low = 0
  let high = Math.min(10_000, Math.max(0, ...latest.map(entry => entry.text.length)))
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(render(length, mid))) low = mid
    else high = mid - 1
  }
  const result = render(length, low)
  if (!fits(result)) throw new T3CodeMcpError('t3_page_too_large')
  return result
}
