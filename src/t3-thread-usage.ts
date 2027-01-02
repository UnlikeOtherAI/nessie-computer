import { z } from 'zod'
import {
  T3RunUsageSchema, T3ThreadUsageChildSchema, T3_THREAD_USAGE_CHILDREN_MAX, T3_THREAD_USAGE_RUNS_MAX,
  type T3RunUsage, type T3ThreadUsageChild,
} from '@nessie/executor-protocol'

const FINISHED = ['completed', 'interrupted', 'failed', 'cancelled', 'rolled_back'] as const
const PROVIDER_DRIVER = /^[a-zA-Z][a-zA-Z0-9_-]*$/u
const count = z.number().int().nonnegative().safe()
const at = z.string().datetime().nullish()

const turnUsage = z.object({
  usageStatus: z.enum(['complete', 'partial', 'unavailable']),
  inputTokens: count.optional(), outputTokens: count.optional(),
  cachedInputTokens: count.optional(), cacheCreationTokens: count.optional(),
  hasSubagents: z.boolean().optional(), models: z.array(z.string()).optional(),
  // A local slash command. Its counters describe the command, not model work.
  localCommand: z.boolean().optional(),
  otherUsage: z.object({ inputTokens: count, outputTokens: count }).optional(),
})
type TurnUsage = z.infer<typeof turnUsage>

const providerThreadRow = z.object({
  id: z.string(), driver: z.string().nullish(),
})

const subagentRow = z.object({
  origin: z.string().nullish(),
  childThreadId: z.string().nullish(),
  remoteChild: z.object({ environmentId: z.string(), threadId: z.string() }).nullish(),
  workflow: z.object({
    agents: z.array(z.unknown()).optional(),
  }).nullish(),
})

const workflowAgentRow = z.object({ childThreadId: z.string().nullish() })

const snapshot = z.object({ projection: z.object({
  thread: z.object({ id: z.string() }),
  // Parse new sections row-by-row so one unfamiliar record never drops existing usage.
  providerThreads: z.array(z.unknown()).optional().catch(undefined),
  runs: z.array(z.object({
    id: z.string(), ordinal: z.number().int().positive(), status: z.string(), startedAt: at, completedAt: at,
    providerThreadId: z.string().nullish().catch(undefined),
    modelSelection: z.object({ options: z.unknown() }).nullish(),
  })),
  attempts: z.array(z.object({ id: z.string(), runId: z.string(), attemptOrdinal: z.number().int().positive() })),
  providerTurns: z.array(z.object({
    id: z.string(), runAttemptId: z.string().nullish(),
    providerThreadId: z.string().nullish().catch(undefined),
    model: z.string().nullish(),
    // An unfamiliar shape is unknown usage, not a failed read.
    turnTokenUsage: turnUsage.optional().catch(undefined),
  })),
  subagents: z.array(z.unknown()).optional().catch(undefined),
}) })

export type ProjectedThreadUsage = {
  runs: T3RunUsage[]
  childThreads: T3ThreadUsageChild[]
}

const named = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : null

const driverSlug = (value: unknown) => {
  const slug = typeof value === 'string' ? value.trim() : ''
  return slug && slug.length <= 64 && PROVIDER_DRIVER.test(slug) ? slug : null
}

/** T3 saves options as a list of id and value, or as a map on older threads. */
function effortOf(options: unknown): string | null {
  const entries: [unknown, unknown][] = Array.isArray(options)
    ? options.flatMap(option => option && typeof option === 'object' ? [[option.id, option.value]] : [])
    : Object.entries(options && typeof options === 'object' ? options : {})
  return named(entries.find(([id]) => id === 'effort' || id === 'reasoningEffort')?.[1])
}

/** The sum, or null when one of the counted turns did not report this counter. */
const total = (turns: readonly TurnUsage[], read: (turn: TurnUsage) => number | undefined) =>
  turns.length && turns.every(turn => read(turn) !== undefined)
    ? turns.reduce((sum, turn) => sum + read(turn)!, 0) : null

/**
 * Extracts only `app_owned` delegated child threads (separate T3 sessions whose
 * tokens are not counted in the parent's `otherUsage`), keeping the newest 50.
 */
function extractChildThreads(rawSubagents: readonly unknown[], selfThreadId: string): T3ThreadUsageChild[] {
  const ordered: T3ThreadUsageChild[] = []
  const add = (candidate: unknown) => {
    const parsed = T3ThreadUsageChildSchema.safeParse(candidate)
    if (!parsed.success) return
    if (!parsed.data.environmentId && parsed.data.threadId === selfThreadId) return
    ordered.push(parsed.data)
  }
  for (const rawRow of rawSubagents) {
    const parsed = subagentRow.safeParse(rawRow)
    if (!parsed.success || parsed.data.origin !== 'app_owned') continue
    if (parsed.data.childThreadId) add({ threadId: parsed.data.childThreadId })
    if (parsed.data.remoteChild) {
      add({ environmentId: parsed.data.remoteChild.environmentId, threadId: parsed.data.remoteChild.threadId })
    }
    for (const rawAgent of parsed.data.workflow?.agents ?? []) {
      const agent = workflowAgentRow.safeParse(rawAgent)
      if (agent.success && agent.data.childThreadId) add({ threadId: agent.data.childThreadId })
    }
  }
  // Walk newest-first so duplicates keep the latest position and the cap retains the newest children.
  const seen = new Set<string>()
  const newest: T3ThreadUsageChild[] = []
  for (let i = ordered.length - 1; i >= 0; i--) {
    const child = ordered[i]!
    const key = `${child.environmentId ?? ''}\0${child.threadId}`
    if (seen.has(key)) continue
    seen.add(key)
    newest.push(child)
    if (newest.length >= T3_THREAD_USAGE_CHILDREN_MAX) break
  }
  return newest.reverse()
}

/**
 * The usage of a thread's finished runs and any app-owned delegated child
 * threads from T3's own thread snapshot. A bounded snapshot can retain
 * a run for its todo list while omitting that run's attempts and turns.
 */
export function projectThreadUsageDetail(raw: unknown, threadId: string): ProjectedThreadUsage {
  const { projection } = snapshot.parse(raw)
  if (projection.thread.id !== threadId) throw new Error('T3 returned a different session.')
  const providerByThread = new Map<string, string>()
  for (const rawThread of projection.providerThreads ?? []) {
    const parsed = providerThreadRow.safeParse(rawThread)
    const driver = parsed.success ? driverSlug(parsed.data.driver) : null
    if (parsed.success && driver) providerByThread.set(parsed.data.id, driver)
  }
  const turns = [...new Map(projection.providerTurns.map(turn => [turn.id, turn])).values()]
  const runs = projection.runs.flatMap(run => {
    const status = FINISHED.find(value => value === run.status)
    if (!status) return []
    const attempts = projection.attempts.filter(attempt => attempt.runId === run.id)
    const starts = attempts.reduce((latest, attempt) => Math.max(latest, attempt.attemptOrdinal), 0)
    const byAttempt = attempts.map(attempt => turns.filter(turn => turn.runAttemptId === attempt.id))
    const own = byAttempt.flat()
    const work = own.filter(turn => !turn.turnTokenUsage?.localCommand)
    const reported = work.flatMap(turn => turn.turnTokenUsage && turn.turnTokenUsage.usageStatus !== 'unavailable'
      ? [turn.turnTokenUsage] : [])
    const complete = attempts.length === starts && byAttempt.every(list => list.length > 0)
      && reported.length === work.length
      && reported.every(turn => turn.usageStatus === 'complete' && (!turn.hasSubagents || turn.otherUsage))
    const other = reported.flatMap(turn => turn.otherUsage ? [turn.otherUsage] : [])
    const models = [...new Set(own.flatMap(turn => turn.turnTokenUsage?.models ?? [turn.model]).flatMap(model =>
      named(model) ?? []))].slice(0, 8)
    const turnProvider = own.map(turn => turn.providerThreadId ? providerByThread.get(turn.providerThreadId) : null)
      .find((value): value is string => Boolean(value))
    const runProvider = run.providerThreadId ? providerByThread.get(run.providerThreadId) ?? null : null
    const provider = turnProvider ?? runProvider ?? null
    return [T3RunUsageSchema.parse({
      runId: run.id, ordinal: run.ordinal, status, attempts: starts,
      startedAt: run.startedAt ?? null, completedAt: run.completedAt ?? null,
      provider, models, effort: effortOf(run.modelSelection?.options),
      coverage: !run.startedAt && !own.length ? 'not_started'
        : !reported.length ? 'unavailable' : complete ? 'complete' : 'partial',
      inputTokens: total(reported, turn => turn.inputTokens),
      cacheReadTokens: total(reported, turn => turn.cachedInputTokens),
      cacheWriteTokens: total(reported, turn => turn.cacheCreationTokens),
      outputTokens: total(reported, turn => turn.outputTokens),
      otherInputTokens: other.length ? other.reduce((sum, item) => sum + item.inputTokens, 0) : null,
      otherOutputTokens: other.length ? other.reduce((sum, item) => sum + item.outputTokens, 0) : null,
    })]
  }).sort((a, b) => a.ordinal - b.ordinal).slice(-T3_THREAD_USAGE_RUNS_MAX)
  const childThreads = extractChildThreads(projection.subagents ?? [], threadId)
  return { runs, childThreads }
}
