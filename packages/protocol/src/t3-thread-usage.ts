import { z } from 'zod'
import { T3LocalThreadIdSchema as threadId } from './t3-local-sessions.js'

export const T3_THREAD_USAGE_THREADS_MAX = 4
export const T3_THREAD_USAGE_RUNS_MAX = 100
export const T3_THREAD_USAGE_CHILDREN_MAX = 50

const count = z.number().int().nonnegative().safe()
// T3 leaves out a counter its provider did not report. Null keeps it unknown; it is never sent as zero.
const tokens = count.nullable()
const name = z.string().min(1).max(200)
const providerDriver = z.string().min(1).max(64).regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/u)

/**
 * What one finished T3 run used, as T3 recorded it from the provider. Input
 * includes the cache reads and writes, which are also reported on their own.
 */
export const T3RunUsageSchema = z.object({
  runId: z.string().min(1).max(1024),
  ordinal: z.number().int().positive().safe(),
  status: z.enum(['completed', 'interrupted', 'failed', 'cancelled', 'rolled_back']),
  /** Every start of the run, so a steered or retried run says so. */
  attempts: count,
  startedAt: z.string().datetime().nullable(),
  completedAt: z.string().datetime().nullable(),
  /** Canonical T3 provider driver slug (`codex`, `claudeAgent`, `antigravity`, ...). Never a user instance label. */
  provider: providerDriver.nullable().optional(),
  /** Models the provider named for the work. Empty means it named none. */
  models: z.array(name).max(8),
  /** The effort the run was asked to use. */
  effort: name.nullable(),
  /**
   * `partial`: some of the work reported no usage, so the counts are a lower
   * bound. `unavailable`: none did. `not_started`: the run never reached a provider.
   */
  coverage: z.enum(['complete', 'partial', 'unavailable', 'not_started']),
  inputTokens: tokens,
  cacheReadTokens: tokens,
  cacheWriteTokens: tokens,
  outputTokens: tokens,
  /** Subagents and compaction, which T3 counts apart from the main agent. */
  otherInputTokens: tokens,
  otherOutputTokens: tokens,
}).strict()
export type T3RunUsage = z.infer<typeof T3RunUsageSchema>

/** An app-owned delegated child thread discovered inside a tracked ticket T3 session. */
export const T3ThreadUsageChildSchema = z.object({
  threadId,
  /** Set when the delegated child runs on another linked T3 environment. */
  environmentId: z.string().uuid().optional(),
}).strict()
export type T3ThreadUsageChild = z.infer<typeof T3ThreadUsageChildSchema>

/**
 * Nessie names the ticket threads it wants; the computer reads only those threads
 * and may include app-owned delegated child thread references discovered inside them.
 */
export const T3ThreadUsageRequestSchema = z.object({
  environmentId: z.string().uuid(),
  threadIds: z.array(threadId).min(1).max(T3_THREAD_USAGE_THREADS_MAX),
}).strict()
export type T3ThreadUsageRequest = z.infer<typeof T3ThreadUsageRequestSchema>

export const T3ThreadUsageReportSchema = z.object({
  environmentId: z.string().uuid(),
  threads: z.array(z.object({
    threadId,
    /** The latest finished runs. A thread T3 no longer has answers with none. */
    runs: z.array(T3RunUsageSchema).max(T3_THREAD_USAGE_RUNS_MAX),
    /** Newest app-owned delegated child threads (local or on another linked T3 environment) spawned by this thread. */
    childThreads: z.array(T3ThreadUsageChildSchema).max(T3_THREAD_USAGE_CHILDREN_MAX).optional(),
  }).strict()).min(1).max(T3_THREAD_USAGE_THREADS_MAX),
}).strict()
export type T3ThreadUsageReport = z.infer<typeof T3ThreadUsageReportSchema>
