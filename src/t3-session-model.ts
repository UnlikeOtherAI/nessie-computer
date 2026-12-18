import { z } from 'zod'

export class T3CodeMcpError extends Error {
  override readonly name = 'T3CodeMcpError'
  constructor(readonly code: string, message?: string, readonly beforeSpawn = false) {
    super(message ?? code)
  }
}

export function invalid(field: string): never {
  throw new T3CodeMcpError('invalid_arguments', `Invalid ${field}.`, true)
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
export const maxLinkedSources = 128
const thread = z.string().max(512).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:%-]*$/u)
export const sections = ['all', 'pinned', 'active', 'working', 'snoozed', 'settled'] as const
export type Source = { environmentId: string; label: string }
export type Unavailable = 'restricted' | 'expired' | 'unreachable'
export type Coverage = Source & {
  state: 'complete' | 'partial' | Unavailable
  reason?: 'changed_during_scan' | 'deadline' | 'coverage_limit'
}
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
  .replace(/\b(?:https?|wss?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/[^\s/]+@\S*/giu, '[redacted]')
  .replace(/\b(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-|sk-|[rs]k_(?:live|test)_|hf_|npm_|AIza|AKIA|ASIA|ABIA|ACCA)[\w-]{12,}/gu, '[redacted]')
  .replace(/-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----|$)/gu, '[redacted]')
  .replace(/(?:\/(?:Users|home)\/|[a-z]:\\Users\\)[^\s]+/giu, '[path]')
  .replace(/\b(?:Bearer|Basic)\s+\S+/giu, '[redacted]')
  .replace(/(?:token|api[_-]?key|password|passwd|pwd|secret|authorization|credential)(?:[_-][a-z0-9]{1,30}){0,3}["']?\s*[:=]\s*\S+/giu, '[redacted]')
  .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]{8,})?/gu, '[redacted]')

const clip = (text: string, length: number) => {
  const last = text.charCodeAt(length - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length)
}
// Measure the escaped value, including JSON's six-byte control sequences.
export function displayField(text: string, bytes: number) {
  const value = displayText(text)
  let low = 0
  let high = Math.min(bytes, value.length)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(JSON.stringify(clip(value, mid))) - 2 <= bytes) low = mid
    else high = mid - 1
  }
  return clip(value, low)
}

export function sourceLabel(id: string, label: unknown) {
  if (typeof label !== 'string' || label.length > 256) return id
  return displayField(label.trim(), 64) || id
}
const compact = (max: number) => z.string().transform(s => displayField(s, max))
const activity = new Set(['queued', 'preparing', 'starting', 'running', 'working', 'waiting'])

// Select the fields we publish. In particular never forward upstream links,
// workspaces, pending tasks, provider data or a parent's title.
export const summary = z.object({
  threadId: thread,
  projectId: z.string().min(1).max(512).transform(s => displayField(s, 512)),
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
    projectId: data.projectId && displayField(data.projectId, 512),
    projectTitle: data.projectTitle && displayField(data.projectTitle, 120),
    title: displayField(data.title, 240),
    status: data.status ? displayField(data.status, 64) : (data.running ? 'working' : 'ready'),
    updatedAt: data.updatedAt, activityAt: data.activityAt ?? data.updatedAt, running: data.running,
    section: data.section ?? (data.running ? 'working' : 'active'),
    provider: data.provider && displayField(data.provider, 80),
    model: data.model && displayField(data.model, 120),
    branch: data.branch && displayField(data.branch, 160), pullRequestCount: data.pullRequestCount,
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
// Preserve safe CLI state for unqualified reads, including nulls. Workspace
// roots, raw provider records and nested tasks stay local.
const localRead = z.object({
  thread: summary.extend({
    activeRunId: compact(256).nullish(), latestRunId: compact(256).nullish(), branch: compact(160).nullish(),
    runtimeMode: compact(64).optional(), interactionMode: compact(64).optional(),
    createdAt: stamp.optional(), createdBy: compact(32).optional(), creationSource: compact(32).optional(),
    archived: z.boolean().optional(), readOnly: z.boolean().optional(), blockedOnThreadWait: z.boolean().optional(),
    itemCount: z.number().int().optional(), runCount: z.number().int().optional(),
    pendingRequestCount: z.number().int().optional(), settledAt: stamp.nullish(), snoozedUntil: stamp.nullish(),
    linkedPullRequest: z.object({
      projectId: compact(256), repository: compact(256), number: z.number().int().positive(), url: compact(768),
    }).nullish(),
  }),
  messages: z.array(message), error: compact(768).nullish(),
})
const linkedRead = z.object({
  thread: summary, earlierPosition: z.number().int().nonnegative().nullish(), items: z.array(z.object({
    type: z.string(), text: z.string().nullish(), runId: compact(512).nullish(), textTruncated: z.boolean().optional(),
    position: z.number().int().nonnegative(), createdBy: z.string().nullish(),
  })),
})

export function readResult(target: Target, value: unknown, limit: number, source?: Source) {
  const parseLinked = () => {
    const { thread, items, earlierPosition } = linkedRead.parse(value)
    const messages = items.sort((a, b) => a.position - b.position)
      .filter(item => item.type === 'user_message' || item.type === 'assistant_message')
      .map(item => ({
        role: item.type === 'assistant_message' ? 'assistant' : item.createdBy === 'system' ? 'system' : 'user',
        runId: item.runId,
        text: item.text ?? '', truncated: item.textTruncated,
      }))
    return { thread, messages, earlierPosition }
  }
  const resultWindow = source ? parseLinked() : localRead.parse(value)
  const { thread, messages } = resultWindow
  const incomplete = 'earlierPosition' in resultWindow && resultWindow.earlierPosition != null && messages.length < limit
  const error = 'error' in resultWindow ? resultWindow.error : undefined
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
    const truncated = incomplete || length < latest.length || entries.some(m => m.truncated)
    return { complete: !truncated, truncated, thread: header, error, messages: entries }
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

const launch = z.object({ threadId: thread, projectId: thread, runId: thread.nullable() })
const delivery = z.discriminatedUnion('delivery', [
  z.object({ threadId: thread, delivery: z.literal('answered'), requestId: thread }),
  z.object({ threadId: thread, delivery: z.enum(['started', 'queued', 'steered', 'restarted']),
    link: compact(1024).optional(), read: z.boolean().optional(),
    runId: thread, messageId: thread.optional(), taskId: thread.optional(), status: compact(64).optional() }),
])

// A successful CLI exit means the operation may already have taken effect.
// Never invite a duplicate write because the CLI changed its receipt format.
export function writeReceipt(value: unknown, expectedThread?: string) {
  const result = (expectedThread ? delivery : launch).safeParse(value)
  if (result.success && (!expectedThread || result.data.threadId === expectedThread)) {
    const receipt = { ok: true, ...result.data }
    if (fits(receipt)) return receipt
  }
  return { ok: true, receiptUnparsed: true }
}
