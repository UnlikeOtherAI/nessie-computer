import { z } from 'zod'
import { T3RunUsageSchema, T3_THREAD_USAGE_RUNS_MAX, type T3RunUsage } from '@nessie/executor-protocol'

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
  runs: z.array(z.object({
    id: z.string(), ordinal: z.number().int().positive(), status: z.string(), startedAt: at, completedAt: at,
    modelSelection: z.object({ options: z.unknown() }).nullish(),
  })),
  attempts: z.array(z.object({ id: z.string(), runId: z.string(), attemptOrdinal: z.number().int().positive() })),
  providerTurns: z.array(z.object({
    id: z.string(), runAttemptId: z.string().nullish(), model: z.string().nullish(),
    // An unfamiliar shape is unknown usage, not a failed read.
    turnTokenUsage: turnUsage.optional().catch(undefined),
  })),
}) })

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

/**
 * The usage of a thread's finished runs from T3's own thread snapshot. T3
 * returns every provider turn of the runs it includes, so a run here is whole.
 */
export function projectThreadUsage(raw: unknown, threadId: string): T3RunUsage[] {
  const { projection } = snapshot.parse(raw)
  if (projection.thread.id !== threadId) throw new Error('T3 returned a different session.')
  const turns = [...new Map(projection.providerTurns.map(turn => [turn.id, turn])).values()]
  return projection.runs.flatMap(run => {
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
    return [T3RunUsageSchema.parse({
      runId: run.id, ordinal: run.ordinal, status, attempts: starts,
      startedAt: run.startedAt ?? null, completedAt: run.completedAt ?? null,
      models, effort: effortOf(run.modelSelection?.options),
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
}
