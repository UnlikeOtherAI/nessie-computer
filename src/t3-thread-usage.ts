import { z } from 'zod'
import {
  T3RunUsageSchema, T3ThreadUsageChildSchema, T3_THREAD_USAGE_CHILDREN_MAX, T3_THREAD_USAGE_RUNS_MAX,
  type T3RunUsage, type T3ThreadUsageChild,
} from '@nessie/executor-protocol'

const FINISHED = ['completed', 'interrupted', 'failed', 'cancelled', 'rolled_back'] as const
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

const snapshot = z.object({ projection: z.object({
  thread: z.object({ id: z.string() }),
  providerThreads: z.array(z.object({
    id: z.string(), driver: z.string().nullish(),
  })).optional(),
  runs: z.array(z.object({
    id: z.string(), ordinal: z.number().int().positive(), status: z.string(), startedAt: at, completedAt: at,
    providerThreadId: z.string().nullish(),
    modelSelection: z.object({ provider: z.string().nullish(), options: z.unknown() }).nullish(),
  })),
  attempts: z.array(z.object({ id: z.string(), runId: z.string(), attemptOrdinal: z.number().int().positive() })),
  providerTurns: z.array(z.object({
    id: z.string(), runAttemptId: z.string().nullish(), providerThreadId: z.string().nullish(),
    model: z.string().nullish(),
    // An unfamiliar shape is unknown usage, not a failed read.
    turnTokenUsage: turnUsage.optional().catch(undefined),
  })),
  subagents: z.array(z.object({
    childThreadId: z.string().nullish(),
    remoteChild: z.object({ environmentId: z.string(), threadId: z.string() }).nullish(),
    workflow: z.object({
      agents: z.array(z.object({ childThreadId: z.string().nullish() })).optional(),
    }).nullish(),
  })).optional(),
}) })

export type ProjectedThreadUsage = {
  runs: T3RunUsage[]
  childThreads: T3ThreadUsageChild[]
}

const named = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : null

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

function extractChildThreads(
  subagents: NonNullable<z.infer<typeof snapshot>['projection']['subagents']>,
  selfThreadId: string,
): T3ThreadUsageChild[] {
  const seen = new Set<string>()
  const children: T3ThreadUsageChild[] = []
  const add = (candidate: unknown) => {
    const parsed = T3ThreadUsageChildSchema.safeParse(candidate)
    if (!parsed.success) return
    if (!parsed.data.environmentId && parsed.data.threadId === selfThreadId) return
    const key = `${parsed.data.environmentId ?? ''}\0${parsed.data.threadId}`
    if (seen.has(key)) return
    seen.add(key)
    children.push(parsed.data)
  }
  for (const subagent of subagents) {
    if (subagent.childThreadId) add({ threadId: subagent.childThreadId })
    if (subagent.remoteChild) {
      add({ environmentId: subagent.remoteChild.environmentId, threadId: subagent.remoteChild.threadId })
    }
    for (const agent of subagent.workflow?.agents ?? []) {
      if (agent.childThreadId) add({ threadId: agent.childThreadId })
    }
  }
  return children.slice(0, T3_THREAD_USAGE_CHILDREN_MAX)
}

/**
 * The usage of a thread's finished runs and any delegated child threads from
 * T3's own thread snapshot. T3 returns every provider turn of the runs it
 * includes, so a run here is whole.
 */
export function projectThreadUsageDetail(raw: unknown, threadId: string): ProjectedThreadUsage {
  const { projection } = snapshot.parse(raw)
  if (projection.thread.id !== threadId) throw new Error('T3 returned a different session.')
  const providerByThread = new Map(
    (projection.providerThreads ?? []).flatMap(pt => {
      const driver = named(pt.driver)
      return driver ? [[pt.id, driver] as const] : []
    }),
  )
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
    const provider = turnProvider ?? runProvider ?? named(run.modelSelection?.provider) ?? null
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

/** Finished run usage only, for callers that do not track child threads. */
export function projectThreadUsage(raw: unknown, threadId: string): T3RunUsage[] {
  return projectThreadUsageDetail(raw, threadId).runs
}
