import {
  EXECUTOR_CODING_SESSIONS_MCP_SERVER_NAME,
  EXECUTOR_KELPIE_MCP_SERVER_NAME,
  ExecutorLocalMcpReportSchema,
  LOCAL_MCP_REFRESH_INTERVAL_MS,
  type ExecutorCodingModelCatalog,
  type ExecutorCodingSessionSummary,
  type ExecutorLocalMcpReport,
  type ExecutorLocalMcpStatus,
} from '@nessie/executor-protocol'

import { reportExecutorFault } from './error-reporting.js'
import { describeKelpie } from './kelpie-detect.js'
import type { ExecutorLocalMcpServer } from './mcp-servers.js'
import type { ExecutorMcpProbeOutcome, ExecutorMcpSessionManager } from './mcp-session-manager.js'

/**
 * What the daemon last observed about each MCP server its policy names.
 *
 * This is deliberately *not* computed on the heartbeat. A discovery sweep
 * takes seconds and a heartbeat must not wait for one, so the report is
 * refreshed on its own cadence and every heartbeat carries the last one, with
 * the `observedAt` that says how old it is. A reader that treats it as live is
 * reading it wrong, and the timestamp is there so it does not have to.
 */

/** How often the daemon re-probes. Kelpie instances come and go on a network. */
export { LOCAL_MCP_REFRESH_INTERVAL_MS }

export type LocalMcpReporter = {
  /** The last observed report, or undefined before the first sweep finishes. */
  current: () => ExecutorLocalMcpReport | undefined
  refresh: () => Promise<ExecutorLocalMcpReport>
  stop: () => void
}

/** The built-in coding-sessions bridge's open sessions; see `CodingSessionsDaemon.report`. */
export type CodingSessionsReport = () => Promise<ExecutorCodingSessionSummary[] | undefined>

type DescribeKelpie = typeof describeKelpie
type CodingBridgeProbe = () => Promise<ExecutorMcpProbeOutcome | undefined>
type CodingModelReport = () => Promise<ExecutorCodingModelCatalog | undefined>

/** How long an ordinary local MCP server's clean probe is reused on background ticks without respawning it. */
const ORDINARY_AVAILABLE_CACHE_MS = 30 * 60_000

const statusForServer = async (
  spec: ExecutorLocalMcpServer,
  sessions: ExecutorMcpSessionManager,
  codingSessions: CodingSessionsReport | undefined,
  describe: DescribeKelpie,
  codingModelCatalog: CodingModelReport | undefined,
  codingBridgeProbe: CodingBridgeProbe | undefined,
  cached?: ExecutorLocalMcpStatus,
): Promise<ExecutorLocalMcpStatus> => {
  if (cached) return cached
  const observedAt = new Date().toISOString()
  const probe = (spec.name === EXECUTOR_CODING_SESSIONS_MCP_SERVER_NAME
    ? await codingBridgeProbe?.().catch(() => undefined)
    : undefined) ?? await sessions.probe(spec.name)
  if (!probe.available) {
    return { available: false, observedAt, reason: probe.reason, server: spec.name }
  }
  const base: ExecutorLocalMcpStatus = {
    available: true,
    catalogDigest: probe.catalogDigest,
    observedAt,
    server: spec.name,
    toolCount: probe.toolCount,
    ...(probe.serverVersion === undefined ? {} : { serverVersion: probe.serverVersion }),
  }
  if (spec.name === EXECUTOR_CODING_SESSIONS_MCP_SERVER_NAME && codingSessions) {
    // Titles, statuses and owners only — never a transcript. A bridge that
    // could not answer leaves the field absent, which reads "not asked".
    const [open, models] = await Promise.all([
      codingSessions().catch(() => undefined), codingModelCatalog?.().catch(() => undefined),
    ])
    return { ...base, ...(open === undefined ? {} : { codingSessions: open }),
      ...(models === undefined ? {} : { codingModelCatalog: models }) }
  }
  if (spec.name !== EXECUTOR_KELPIE_MCP_SERVER_NAME) return base
  // Only Kelpie is enumerated, because only Kelpie states a contract for what
  // is on the network. A Kelpie too old to answer `describe` leaves the field
  // absent, which the wire contract reads as "not probed for instances" —
  // never as "no instances".
  //
  // A describe that throws — a program that cannot even be spawned — is this
  // server's problem alone: the sweep reports every server together, so one
  // uncaught throw here used to cost every other server its report.
  let description: Awaited<ReturnType<DescribeKelpie>>
  try {
    description = await describe(spec)
  } catch {
    description = undefined
  }
  if (!description) return base
  return {
    ...base,
    kelpieDevices: description.devices,
    ...(description.cliVersion === undefined ? {} : { serverVersion: description.cliVersion }),
  }
}

export const createLocalMcpReporter = (
  servers: readonly ExecutorLocalMcpServer[],
  sessions: ExecutorMcpSessionManager,
  options: {
    codingBridgeProbe?: CodingBridgeProbe
    codingSessions?: CodingSessionsReport
    codingModelCatalog?: CodingModelReport
    describe?: DescribeKelpie
    intervalMs?: number
    now?: () => number
  } = {},
): LocalMcpReporter => {
  const describe = options.describe ?? describeKelpie
  const now = options.now ?? Date.now
  let last: ExecutorLocalMcpReport | undefined
  const cachedAvailable = new Map<string, { status: ExecutorLocalMcpStatus; at: number }>()
  let timer: NodeJS.Timeout | undefined
  let inFlight: Promise<ExecutorLocalMcpReport> | undefined

  const cachedOrdinary = (name: string, reuseAvailable: boolean): ExecutorLocalMcpStatus | undefined => {
    if (
      !reuseAvailable
      || name === EXECUTOR_KELPIE_MCP_SERVER_NAME
      || name === EXECUTOR_CODING_SESSIONS_MCP_SERVER_NAME
    ) {
      return undefined
    }
    const entry = cachedAvailable.get(name)
    return entry && now() - entry.at < ORDINARY_AVAILABLE_CACHE_MS ? entry.status : undefined
  }

  const sweep = async (reuseAvailable: boolean): Promise<ExecutorLocalMcpReport> => {
    // Servers are probed in parallel: one Kelpie taking its full discovery
    // timeout must not delay the answer about an unrelated server.
    const statuses = await Promise.all(
      servers.map(async spec => {
        const cached = cachedOrdinary(spec.name, reuseAvailable)
        const status = await statusForServer(
          spec, sessions, options.codingSessions, describe, options.codingModelCatalog,
          options.codingBridgeProbe, cached,
        )
        if (!cached) {
          if (status.available) cachedAvailable.set(spec.name, { status, at: now() })
          else cachedAvailable.delete(spec.name)
        }
        return status
      }),
    )
    const report = ExecutorLocalMcpReportSchema.parse(statuses)
    last = report
    return report
  }

  const runRefresh = async (reuseAvailable: boolean): Promise<ExecutorLocalMcpReport> => {
    // A slow sweep must not stack behind the interval timer; a second caller
    // joins the one in flight rather than starting a competing set of probes.
    inFlight ??= sweep(reuseAvailable).catch((error: unknown) => {
      reportExecutorFault('local_mcp', 'refresh_failed', error)
      throw error
    }).finally(() => {
      inFlight = undefined
    })
    return inFlight
  }

  const refresh = (): Promise<ExecutorLocalMcpReport> => runRefresh(false)

  const intervalMs = options.intervalMs ?? LOCAL_MCP_REFRESH_INTERVAL_MS
  if (servers.length > 0) {
    timer = setInterval(() => {
      void runRefresh(true).catch(() => undefined)
    }, intervalMs)
    timer.unref?.()
  }

  return {
    // An executor that names no server reports an empty array, not absence:
    // absence means a daemon too old to report at all.
    current: () => (servers.length === 0 ? [] : last),
    refresh,
    stop: () => {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
