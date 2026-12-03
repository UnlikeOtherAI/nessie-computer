import { canonicalExecutorJson } from '@nessie/executor-protocol'
import { createCodingSessionConnection, type CodingSessionConnection } from './coding-session-connection.js'
import { createSessionAuthorityClient } from './session-authority-client.js'

import { withBridgeOnRuntime, type ExecutorRuntime } from './coding-sessions-policy.js'
import { createCodingSessionsDaemon, withDaemonSupervisor, type CodingSessionsDaemon } from './coding-sessions-daemon.js'
import type { LocalCommandPolicy } from './command-policy.js'
import type { DaemonLiveState } from './daemon-live-state.js'
import { createLocalMcpReporter, type LocalMcpReporter } from './local-mcp-report.js'
import type { ExecutorLocalMcpServer } from './mcp-servers.js'
import { createLocalAppStartStatusWriter } from './local-app-start-status.js'
import { createExecutorMcpSessionManager, type ExecutorMcpSessionManager } from './mcp-session-manager.js'
import type { LocalAppStartFailure } from './mcp-start-backoff.js'
import type { OwnerRequestsGate } from './owner-requests-gate.js'
import { createSessionViewRelay, type SessionViewRelay } from './session-view-relay.js'
import type { ExecutorLocalState } from './state-store.js'

/**
 * The local MCP servers a team names — its local apps and the built-in
 * coding-sessions bridge among them — and what is built on them: the session
 * manager that starts them, the bridge's daemon side, the local-app report and
 * the session view relay.
 *
 * They are built from the saved launch specs, the bridge's reviewed facts and
 * the limits. When a live apply changes any of those, the toolbox builds a new
 * set and retires the old one while no local-app command runs, so no command
 * is using it and no connection, browser, guest or coding session is touched: coding
 * sessions run in their own host processes and outlive the bridge, as they
 * outlive a daemon restart. Command rules are not among the inputs — the
 * bridge stamps each call with the rules that hold at that moment.
 */
export type DaemonTools = {
  servers: readonly ExecutorLocalMcpServer[]
  mcpSessions: ExecutorMcpSessionManager
  codingBridge: CodingSessionsDaemon
  localMcp: LocalMcpReporter
  relayScreens: SessionViewRelay
}

export const daemonToolsKey = (state: ExecutorLocalState): string => canonicalExecutorJson({
  codingSessions: state.descriptor.codingSessions ?? null,
  limits: state.descriptor.limits,
  mcpServers: state.mcpServers ?? [],
})

const buildDaemonTools = (
  state: ExecutorLocalState,
  commandRules: () => LocalCommandPolicy,
  ownerRequestsGate: OwnerRequestsGate,
  readsScanProof: () => boolean,
  connection: CodingSessionConnection,
  runtime: ExecutorRuntime | undefined,
  onStartFailures: ((apps: LocalAppStartFailure[]) => void) | undefined,
): DaemonTools => {
  const servers = withDaemonSupervisor(withBridgeOnRuntime(state.mcpServers ?? [], runtime))
  const mcpSessions = createExecutorMcpSessionManager(servers, state.descriptor.limits,
    onStartFailures ? { onStartFailures } : {})
  const checkSessionAuthority = createSessionAuthorityClient(() => state)
  const codingBridge = createCodingSessionsDaemon({
    pairingSource: () => state.sessionPairingSource,
    validateSessionAuthority: checkSessionAuthority,
    connectionEpoch: () => state.connectionEpoch,
    executorId: state.executorId,
    commandRules,
    facts: state.descriptor.codingSessions,
    servers,
    sessions: mcpSessions,
    connection,
  })
  const localMcp = createLocalMcpReporter(servers, mcpSessions, {
    codingSessions: codingBridge.report, codingModelCatalog: codingBridge.modelCatalog,
  })
  const relayScreens = createSessionViewRelay(codingBridge, ownerRequestsGate.understood,
    ownerRequestsGate.holdReports, readsScanProof)
  void localMcp.refresh().catch(() => undefined)
  return { servers, mcpSessions, codingBridge, localMcp, relayScreens }
}

export type DaemonToolbox = {
  readonly current: DaemonTools
  stopConnection: () => Promise<void>
  /** The saved inputs changed since the last build. */
  stale: () => boolean
  /**
   * Rebuilds when the saved inputs changed since the last build; called while
   * no local-app command runs (`CommandDispatcher.between`). True when it rebuilt.
   */
  refresh: () => Promise<boolean>
  /** Empties the local apps' start status (`local-app-start-status.ts`) as the daemon stops. */
  forgetStartFailures: () => Promise<void>
}

export const createDaemonToolbox = (input: {
  live: DaemonLiveState
  /** The saved command rules, read as each call is stamped, so a saved rule needs no rebuild. */
  commandRules: () => LocalCommandPolicy
  ownerRequestsGate: OwnerRequestsGate
  readsScanProof?: () => boolean
  runtime?: ExecutorRuntime
  /** Settles once nothing outside the commands uses the current set (the session view relay). */
  quiesce: () => Promise<void>
  /** The team's folder, where the local apps' start status is kept for `describe`. */
  stateDir?: string
}): DaemonToolbox => {
  const saveStatus = input.stateDir ? createLocalAppStartStatusWriter(input.stateDir) : undefined
  const connection = createCodingSessionConnection({
    epoch: () => input.live.current.connectionEpoch, readsRequests: input.ownerRequestsGate.understood,
    defaultDirectory: input.stateDir, log: message => console.error(`[nessie-executor] ${message}`),
  })
  let generation = 0
  // Each set starts with no failures, and only the current set's are saved.
  const build = (): DaemonTools => {
    const built = ++generation
    void saveStatus?.([])
    return buildDaemonTools(input.live.view, input.commandRules, input.ownerRequestsGate,
      input.readsScanProof ?? (() => false), connection, input.runtime,
      saveStatus && ((apps) => { if (built === generation) void saveStatus(apps) }))
  }
  let key = daemonToolsKey(input.live.current)
  let tools = build()
  return {
    stopConnection: connection.stop,
    forgetStartFailures: async () => {
      generation += 1
      await saveStatus?.([])
    },
    get current() { return tools },
    stale: () => daemonToolsKey(input.live.current) !== key,
    refresh: async () => {
      const next = daemonToolsKey(input.live.current)
      if (next === key) return false
      const retired = tools
      key = next
      tools = build()
      await Promise.all([connection.settled(), input.quiesce()])
      retired.localMcp.stop()
      await retired.mcpSessions.stopAll()
      return true
    },
  }
}
