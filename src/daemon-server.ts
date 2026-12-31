import { reportExecutorFault } from './error-reporting.js'
import { beginCodingSessionExchange, pollSessionCommands } from './daemon-session-exchange.js'
import type { Readable, Writable } from 'node:stream'
import { createRetainedDaemonRuntime } from './t3-session/runtime/daemon-handoff.js'
import { attachRetainedParentHandoff } from './t3-session/runtime/parent-handoff.js'
import { registerMachineT3Sources } from './t3-session/source/owner.js'
import { createProtectedSessionRuntime } from './t3-session/runtime/protected-runtime.js'
import { isT3NativeLaunchOperation } from '@nessie/executor-protocol/t3-session'
import { enableLocalSessionBridge } from './local-session-bridge.js'
import type { ExecutorRuntime } from './coding-sessions-policy.js'

import { executorApi } from './api-client.js'
import { createExecutorBrowserSessionManager } from './browser-session-manager.js'
import { createExecutorCodingSessionManager } from './coding-session-manager.js'
import { createExecutorCommandSessionManager } from './command-session-manager.js'
import { claimExecutor, heartbeatExecutor } from './daemon.js'
import { createDaemonCommands } from './daemon-commands.js'
import { createNonOverlappingExecutorTask, waitForExecutorDaemonShutdown } from './daemon-tasks.js'
import { FolderSyncEngine } from './folder-sync/engine.js'
import { startFolderSyncLoop } from './folder-sync/engine-loop.js'
import { createFolderSyncTransport } from './folder-sync/transport.js'
import { acquireExecutorDaemonLease } from './daemon-lease.js'
import { createConnectionStatusWriter } from './daemon-connection-status.js'
import { createDaemonLiveApply } from './daemon-live-apply.js'
import { createDaemonLiveState } from './daemon-live-state.js'
import { watchLocalFiles } from './daemon-local-watch.js'
import { createDaemonOwnerPause } from './daemon-owner-pause.js'
import { createBuilderellaHeartbeat } from './builderella-heartbeat.js'
import { createT3LocalBridgeHeartbeat } from './t3-local-bridge-heartbeat.js'
import { createTicketWatch } from './t3-ticket-watch.js'
import { createPlacementMonitor } from './t3-placement-allowances.js'
import { existingSessionsEnabled, existingSessionsPath } from './existing-session/settings.js'
import { createT3ThreadUsageHeartbeat } from './t3-thread-usage-heartbeat.js'
import { createT3ConnectHeartbeat, ownerNamedApps } from './t3-connect-heartbeat.js'
import { createDaemonIMessage } from './imessage/imessage-daemon.js'
import { createDaemonToolbox } from './daemon-tools.js'
import { stopKelpieDescribes } from './kelpie-detect.js'
import { startExecutorLocalInferenceSupervisor } from './local-inference-supervisor.js'
import { ownerPausePath } from './owner-pause.js'
import { createProgramRequestGate } from './program-request-gate.js'
import { openProgramRequestStore } from './program-requests.js'
import { sessionStopsPath } from './session-stops.js'
import { refreshLocalApps } from './local-mcp-apps.js'
import { localMcpPolicyOf } from './mcp-policy.js'
import { executorStatePath, loadExecutorState, type ExecutorLocalState } from './state-store.js'
import { createT3SessionLane } from './t3-session-lane.js'
import { createDaemonCadence } from './daemon-cadence.js'
import { ExecutorDaemonDoorbell } from './daemon-doorbell.js'
import { createOwnerRequestsGate, reportForServer } from './owner-requests-gate.js'
import { watchSessionChanges } from './session-change-watch.js'
import { startComputerMonitor } from './computer-monitor.js'
import { PersonalInferenceGuard } from './personal-inference-guard.js'
import { heartbeatSoftwareReader, requestSoftwareUpdate } from './updates/native-client.js'

// A shutdown that opted in to closing coding sessions gets this long to ask the bridge.
const CODING_SESSION_SHUTDOWN_BUDGET_MS = 5_000
// How often the Codex threads found open on this computer are asked whether they wait on their own client.
const EXISTING_STATUS_REFRESH_MS = 5_000
// Periodic rescan for newly installed local apps (startup and settings saves still run immediately).
const LOCAL_APPS_REFRESH_INTERVAL_MS = 10 * 60_000

const withinShutdownBudget = (work: Promise<void>): Promise<void> => Promise.race([
  work.catch(() => undefined),
  new Promise<void>((settle) => { setTimeout(settle, CODING_SESSION_SHUTDOWN_BUDGET_MS).unref() }),
])

/**
 * Runs the paired executor and its sibling local Ollama host under one lease.
 *
 * Saving never restarts it: the owner's saves (`configure`, `pause`,
 * `resume`, a program request's answer) reach it through `watchLocalFiles`,
 * and it applies them on its current connection (`daemon-live-apply.ts`).
 */
export const serveExecutor = async (
  stateDir: string,
  state: ExecutorLocalState,
  options: { parentLiveness?: Readable; retainedParentOutput?: Writable; runtime?: ExecutorRuntime } = {},
): Promise<void> => {
  const daemonLease = await acquireExecutorDaemonLease(stateDir)
  const reportConnecting = createConnectionStatusWriter(stateDir)
  let protectionRuntime: Awaited<ReturnType<PersonalInferenceGuard['registerRuntime']>> | null = null
  let releaseT3Sources: (() => void) | undefined
  let retained: ReturnType<typeof createRetainedDaemonRuntime> | undefined
  let executing: ReturnType<typeof createProtectedSessionRuntime> | undefined
  let retainedParent: ReturnType<typeof attachRetainedParentHandoff> | undefined
  let retainedFailure: unknown
  const closeRetained = async () => {
    try { await executing?.close() } catch (error) { retainedFailure ??= error }
    try { await retained?.close() } catch (error) { retainedFailure ??= error }
    try { await retainedParent?.close() } catch (error) { retainedFailure ??= error }
  }
  try {
    await reportConnecting(true)
    if (process.env.NESSIE_EXECUTOR_PACKAGED_CLI === '1') {
      protectionRuntime = await PersonalInferenceGuard.open().registerRuntime(`executor:${state.executorId}`)
    }
    // Read before the claim, so a team paused before it started never starts anything new.
    const pause = createDaemonOwnerPause(stateDir)
    await pause.load()
    const programRequests = openProgramRequestStore(stateDir)
    await programRequests.sweep()
    const imessage = createDaemonIMessage(stateDir, pause.paused)
    const claimed = await claimExecutor(stateDir,
      await imessage.prepareState(await enableLocalSessionBridge(stateDir, state, options.runtime)))
    await reportConnecting(false)
    const localInference = await startExecutorLocalInferenceSupervisor(stateDir, claimed)
    const live = createDaemonLiveState(localInference.state)
    const liveApply = createDaemonLiveApply(stateDir, live)
    const browserSessions = createExecutorBrowserSessionManager(stateDir, live.view)
    const commandSessions = createExecutorCommandSessionManager(stateDir, live.view)
    const codingSessions = createExecutorCodingSessionManager(stateDir, live.view)
    releaseT3Sources = registerMachineT3Sources(stateDir, live.current.executorId)
    let wakeRetained = () => undefined as void
    const retainedRuntime = createRetainedDaemonRuntime(stateDir, () => live.current, () => wakeRetained(),
      status => retainedParent?.report(status))
    const executingRuntime = createProtectedSessionRuntime(() => live.current, () => wakeRetained())
    executing = executingRuntime
    retained = retainedRuntime
    if (options.retainedParentOutput) {
      if (!options.parentLiveness) throw new Error('retained_handoff_parent_required')
      retainedParent = attachRetainedParentHandoff(options.parentLiveness, options.retainedParentOutput,
        retainedRuntime.accept, retainedRuntime.close)
    }
    // Whether this connection's Nessie reads what sessions wait on their owner for: its doorbell said ready.
    const ownerRequestsGate = createOwnerRequestsGate(() => live.current.connectionEpoch)
    // Coding sessions outlive runs and daemon restarts, so the daemon ends
    // them itself wherever it ends its other sessions.
    const toolbox = createDaemonToolbox({
      live, commandRules: () => live.commandRules, ownerRequestsGate, runtime: options.runtime, stateDir,
      quiesce: async () => { await screenPoll.current()?.catch(() => undefined) },
    })
    const tools = () => toolbox.current
    const programGate = createProgramRequestGate({ store: programRequests })
    const monitor = startComputerMonitor(stateDir)
    const t3Lane = createT3SessionLane({
      describe: () => retainedRuntime.lane.describe(),
      describeInspections: () => executingRuntime.runtime.describeInspections(),
      inspect: (request, signal, delivery) => executingRuntime.runtime.inspect(request, signal, delivery),
      acceptInspection: (request, accepted, signal) =>
        executingRuntime.runtime.acceptInspection(request, accepted, signal),
      releaseInspection: id => executingRuntime.runtime.releaseInspection(id),
      open: (request, signal, delivery) => isT3NativeLaunchOperation(request)
        ? executingRuntime.runtime.open(request, signal, delivery)
        : retainedRuntime.lane.open(request, signal, delivery),
    })
    const screenPoll = createNonOverlappingExecutorTask(async () => {
      await executingRuntime.refresh()
      await Promise.allSettled([tools().relayScreens(live.view), t3Lane.exchangeT3SessionOperations(live.current)])
    })
    let shuttingDown = false
    let drainingForUpdate = false
    let finishUpdateDrain: () => void = () => undefined
    const updateReady = new Promise<void>((resolve) => { finishUpdateDrain = resolve })
    // Paused or draining for an update, the local model host takes no new work either.
    const settleLocalInference = async (): Promise<void> => {
      if (drainingForUpdate || pause.paused()) await localInference.supervisor.drain().catch(() => undefined)
      else localInference.supervisor.resume()
    }
    // Held commands run side by side, each journaled on its own; the poll only
    // fetches work, cancellations and closed sessions (`daemon-commands.ts`).
    let commandsReady = false
    const commands = createDaemonCommands({
      stateDir, live, browserSessions, commandSessions, codingSessions, tools, paused: pause.paused, programGate,
      imessage: imessage.bridge,
      onChange: () => { if (commandsReady && !shuttingDown) cadence.wake(['commands']) },
      onRunEnded: (runId) => localInference.supervisor.stopRuns([runId]),
    })
    localInference.supervisor.setSessionGate({ refused: (sessionId) => commands.dispatcher.isStopped(sessionId) })
    // Local apps are replaced while no local-app command runs; other work goes on.
    const refreshTools = createNonOverlappingExecutorTask(() => commands.dispatcher.between('mcp', async () => {
      if (await toolbox.refresh().catch(() => false)) cadence.wake(['heartbeat'])
    }))
    const commandPoll = createNonOverlappingExecutorTask(async () => {
      if (toolbox.stale()) void refreshTools.run().catch(() => undefined)
      try {
        await pollSessionCommands(toolbox, live, commands, async () => {
          await Promise.all([browserSessions.stopAll(), commandSessions.stopAll(), codingSessions.stopAll()])
        })
      } catch (error) {
        reportExecutorFault('daemon', 'command_poll_failed', error)
        console.error('[nessie-executor] command poll failed:', error instanceof Error ? error.message : String(error))
      }
    })
    // Folder sync runs beside the command poll for the life of this lease. It
    // reads its own switch (folder-sync/config.json) every pass, so turning it
    // on or off never restarts the daemon; off, it only waits.
    const folderSync = startFolderSyncLoop(new FolderSyncEngine({
      stateDir, executorId: live.current.executorId, transport: createFolderSyncTransport(() => live.current),
    }), {
      onError: (error) => {
        reportExecutorFault('daemon', 'folder_sync_failed', error)
        console.error('[nessie-executor] folder sync failed:', error instanceof Error ? error.message : String(error))
      },
    })
    const readSoftware = heartbeatSoftwareReader()
    const IDLE_SOFTWARE_POLL_MS = 60_000
    let lastSoftwareAt = 0
    let softwareIdle = false
    const builderella = createBuilderellaHeartbeat(() => { if (!shuttingDown) cadence.wake(['heartbeat']) })
    const t3LocalBridge = createT3LocalBridgeHeartbeat(() => { if (!shuttingDown) cadence.wake(['heartbeat']) })
    const ticketWatch = createTicketWatch(() => { if (!shuttingDown) cadence.wake(['heartbeat']) })
    const placement = createPlacementMonitor(stateDir)
    const t3ThreadUsage = createT3ThreadUsageHeartbeat(() => { if (!shuttingDown) cadence.wake(['heartbeat']) })
    const t3Connect = createT3ConnectHeartbeat(undefined, () => { if (!shuttingDown) cadence.wake(['heartbeat']) })
    const heartbeat = createNonOverlappingExecutorTask(async () => {
      let attempt = beginCodingSessionExchange(toolbox, live)
      try {
        const shouldReadSoftware = !softwareIdle || Date.now() - lastSoftwareAt >= IDLE_SOFTWARE_POLL_MS
        const software = shouldReadSoftware ? await readSoftware() : undefined
        if (software) {
          lastSoftwareAt = Date.now()
          softwareIdle = software.draining !== true
            && !['checking', 'downloading', 'waiting', 'installing', 'restarting'].includes(software.phase)
        }
        if (software?.canInstall && software.draining !== undefined) {
          const nextDraining = software.draining && software.installedVersion !== software.targetVersion
          if (nextDraining !== drainingForUpdate) {
            drainingForUpdate = nextDraining
            if (commandsReady && !shuttingDown) schedulePoll()
          }
          await settleLocalInference()
        }
        // Closing never delays the next heartbeat: it runs beside it, serialised on its own,
        // and every heartbeat retries whatever an earlier one could not carry out.
        attempt = beginCodingSessionExchange(toolbox, live)
        const report = attempt.current()
          ? reportForServer(tools().localMcp.current(), ownerRequestsGate.understood()) : undefined
        const access = () => {
          if (shuttingDown || pause.paused() || !attempt.current()) return undefined
          return { apps: localMcpPolicyOf(live.current), rules: live.commandRules,
            named: ownerNamedApps(live.current.mcpServers) }
        }
        const quota = placement.heartbeat(attempt.state.connectionEpoch, access)
        const close = await heartbeatExecutor(
          attempt.state, report, async (allowed) => {
            await attempt.accepted(allowed)
            if (attempt.current()) monitor.connected(true)
          }, folderSync.summary(), executorApi, { status: software, onRequest: async request => {
            lastSoftwareAt = 0
            softwareIdle = false
            await requestSoftwareUpdate(request)
          } }, monitor.current(), (request, devSupported, allowances) => {
            quota?.accepted(devSupported && allowances ? request?.expiresAt : undefined)
            // The first upload carries the already sampled minute, without waiting for a new one.
            if (monitor.request(request, devSupported)) cadence.wake(['heartbeat'])
          }, pause.report(live.current.connectionEpoch), imessage.heartbeat(),
          t3Connect(attempt.state.connectionEpoch, pause.paused() || !attempt.current(),
            live.commandRules, localMcpPolicyOf(live.current),
            ownerNamedApps(live.current.mcpServers)),
          builderella(attempt.state.connectionEpoch, pause.paused() || !attempt.current(),
            localMcpPolicyOf(live.current), ownerNamedApps(live.current.mcpServers)),
          t3LocalBridge(attempt.state.connectionEpoch, pause.paused() || !attempt.current(),
            localMcpPolicyOf(live.current), live.commandRules, ownerNamedApps(live.current.mcpServers)),
          t3ThreadUsage(attempt.state.connectionEpoch, pause.paused() || !attempt.current(),
            localMcpPolicyOf(live.current), live.commandRules, ownerNamedApps(live.current.mcpServers)),
          ticketWatch.heartbeat(attempt.state.connectionEpoch, access), quota,
        )
        if (!attempt.current()) return
        await reportConnecting(false)
        void attempt.close(close).catch(() => undefined)
        await liveApply.retry().catch(() => undefined)
      } catch (error) {
        ticketWatch.stop()
        placement.stop()
        if (!await attempt.failed('heartbeat_failed', error, async () => {
          monitor.connected(false)
          await reportConnecting(true)
          await executingRuntime.stopCurrent()
          await retainedRuntime.stopCurrent()
          await browserSessions.stopAll()
          await commandSessions.stopAll()
          await codingSessions.stopAll()
        })) return
        if (!shuttingDown) {
          let claim = beginCodingSessionExchange(toolbox, live)
          try {
            // The claim submits the saved revision itself, under its new epoch.
            live.set(await claimExecutor(stateDir, claim.state))
            claim = beginCodingSessionExchange(toolbox, live)
            await reportConnecting(false)
            liveApply.submitted()
            live.set(await localInference.supervisor.reconnect(live.current))
            // The doorbell proved the old connection epoch; it rings again under the new one.
            doorbell.restart()
          } catch (claimError) {
            await claim.failed('claim_failed', claimError)
            reportExecutorFault('daemon', 'reconnect_failed', claimError)
            console.error('[nessie-executor] reconnect failed:', claimError instanceof Error ? claimError.message : String(claimError))
          }
        }
        reportExecutorFault('daemon', 'heartbeat_failed', error)
        console.error('[nessie-executor] heartbeat failed:', error instanceof Error ? error.message : String(error))
        return
      }
      try {
        await localInference.supervisor.heartbeat()
      } catch (error) {
        reportExecutorFault('daemon', 'inference_heartbeat_failed', error)
        console.error('[nessie-executor] local inference heartbeat failed:', error instanceof Error ? error.message : String(error))
      }
    })
    // Local inference has no tick here: its host holds a socket and claims
    // when Nessie pushes work; only its inventory heartbeat rides the 20 s task.
    const idle = () => !commandPoll.current() && commands.dispatcher.idle() && !screenPoll.current()
      && browserSessions.isIdle() && commandSessions.isIdle() && codingSessions.isIdle()
      && localInference.supervisor.isIdle()
      && !retainedRuntime.busy()
      && !executingRuntime.busy()
    const pollTick = createNonOverlappingExecutorTask(async () => {
      if (shuttingDown) return
      if (drainingForUpdate && idle() && await tools().codingBridge.isIdle() && drainingForUpdate && idle()) {
        shuttingDown = true
        process.exitCode = 75 // supported supervisors retry against the selected immutable release
        finishUpdateDrain()
        return
      }
      // Existing work, including its follow-up commands and Close actions,
      // continues while the update waits. No session is stopped to make it idle.
      cadence.tick()
    })
    // The command poll and the session exchange: once a second, or the doorbell's slower
    // pace while it is open, and at once when it rings or a session changes here.
    let pollTimer: NodeJS.Timeout | undefined
    const schedulePoll = (): void => {
      if (shuttingDown) return
      clearTimeout(pollTimer)
      const delayMs = drainingForUpdate ? 250 : Math.max(50, Math.min(60_000, cadence.nextDueMs()))
      pollTimer = setTimeout(() => {
        pollTimer = undefined
        void pollTick.run().catch(() => undefined).finally(schedulePoll)
      }, delayMs)
    }
    const cadence = createDaemonCadence({
      commands: commandPoll, sessions: screenPoll, heartbeat,
      sessionsHot: () => tools().relayScreens.hot() || t3Lane.hot(), monitorHot: monitor.watching,
      commandsHot: () => !commands.dispatcher.idle(),
      onSchedule: () => { if (commandsReady && !shuttingDown) schedulePoll() },
    })
    wakeRetained = () => { if (!shuttingDown) cadence.wake(['session_views']) }
    imessage.connect(live, () => { if (!shuttingDown) cadence.wake(['heartbeat']) })
    const doorbell = new ExecutorDaemonDoorbell({
      state: () => live.current,
      onReady: (pollSeconds, connectionEpoch) => {
        ownerRequestsGate.ready(connectionEpoch)
        tools().codingBridge.ownerRequestsChanged()
        cadence.ready(pollSeconds)
      },
      onWake: (topics) => { if (!shuttingDown) cadence.wake(topics) },
      onDown: () => cadence.down(),
      onRefused: () => { if (!shuttingDown) cadence.wake(['heartbeat']) },
    })
    const sessionChanged = (): void => {
      if (shuttingDown) return
      tools().relayScreens.forceInventory()
      cadence.sessionChanged()
    }
    const changes = watchSessionChanges({ path: () => tools().codingBridge.changeMarker(), onChange: sessionChanged })
    let existingEnabled = await existingSessionsEnabled(stateDir).catch(() => false)
    const existingRefresh = createNonOverlappingExecutorTask(async () => {
      if (!existingEnabled) return
      if (await tools().codingBridge.refreshExisting().catch(() => false)) sessionChanged()
    })
    // Under the `installed` local-apps policy, a local app installed, removed or switched
    // off is a new revision; saving it reaches `applySaved` below like any other save.
    const proposeLocalApps = createNonOverlappingExecutorTask(async () => {
      const saved = await loadExecutorState(stateDir)
      if (localMcpPolicyOf(saved).mode === 'installed') await refreshLocalApps(stateDir, saved)
    })
    const refreshApps = (): void => {
      void proposeLocalApps.run().catch((error: unknown) => {
        reportExecutorFault('daemon', 'local_apps_refresh_failed', error)
        console.error('[nessie-executor] local apps were not refreshed:', error instanceof Error ? error.message : String(error))
      })
    }
    const localAppsInterval = setInterval(refreshApps, LOCAL_APPS_REFRESH_INTERVAL_MS)
    localAppsInterval.unref()
    // The owner's saves on this computer, applied where the daemon stands.
    const applySaved = createNonOverlappingExecutorTask(async () => {
      if (await liveApply.reload()) {
        ticketWatch.stop()
        placement.stop()
        cadence.wake(['commands', 'heartbeat'])
      }
    })
    const applyPause = createNonOverlappingExecutorTask(async () => {
      if (!await pause.load()) return
      if (pause.paused()) { ticketWatch.stop(); placement.stop() }
      await settleLocalInference()
      // Resumed, the messages that arrived meanwhile go to Nessie now.
      imessage.bridge?.kick()
      // Nessie hears it on the next heartbeat, which goes now.
      cadence.wake(['heartbeat'])
    })
    // The owner's Stop of a session (`session stop`), applied to its held commands at once.
    const applyStops = createNonOverlappingExecutorTask(() => commands.applyStops())
    const saved = watchLocalFiles({
      paths: [executorStatePath(stateDir), ownerPausePath(stateDir), sessionStopsPath(stateDir),
        existingSessionsPath(stateDir)],
      onChange: (path) => {
        if (shuttingDown) return
        if (path === existingSessionsPath(stateDir)) {
          void existingSessionsEnabled(stateDir).then(value => { existingEnabled = value }, () => undefined)
          placement.stop()
          cadence.wake(['heartbeat'])
          return
        }
        const task = path === ownerPausePath(stateDir) ? applyPause
          : path === sessionStopsPath(stateDir) ? applyStops : applySaved
        void task.run().catch(() => undefined)
      },
    })
    if (pause.paused()) await settleLocalInference()
    // Before the first poll: the journal's commands resume and the owner's stops hold.
    await commands.start()
    commandsReady = true
    const existingInterval = setInterval(() => {
      if (existingEnabled) void existingRefresh.run()
    }, EXISTING_STATUS_REFRESH_MS)
    existingInterval.unref()
    cadence.wake(['heartbeat'])
    schedulePoll()
    doorbell.start()
    // Anything saved between the start-up reads and the watch's first look.
    void applySaved.run().catch(() => undefined)
    void applyPause.run().catch(() => undefined)
    refreshApps()
    try {
      await waitForExecutorDaemonShutdown(options.parentLiveness, updateReady)
    } finally {
      shuttingDown = true
      const withdrawn = toolbox.stopConnection()
      imessage.bridge?.stop()
      tools().localMcp.stop()
      saved.stop()
      doorbell.stop()
      await t3Lane?.close()
      ticketWatch.stop()
      placement.stop()
      await t3LocalBridge.dispose()
      // Capture, publication, read demand and native/server withdrawal join
      // before global API cancellation and physical source owner release.
      await closeRetained()
      changes.stop()
      clearTimeout(pollTimer)
      clearInterval(existingInterval)
      clearInterval(localAppsInterval)
      executorApi.cancelPending()
      // Its in-flight calls were just cancelled; whatever a transfer left is in its journal.
      await monitor.stop()
      await folderSync.stop()
      await localInference.supervisor.stop()
      await Promise.allSettled([
        ...(commandPoll.current() ? [commandPoll.current()] : []),
        ...(heartbeat.current() ? [heartbeat.current()] : []),
        ...(screenPoll.current() ? [screenPoll.current()] : []),
        withdrawn, commands.stop(),
      ])
      const { codingBridge, mcpSessions } = tools()
      await Promise.allSettled([
        browserSessions.stopAll(), commandSessions.stopAll(), codingSessions.stopAll(),
        // Describe leads its own process group, which a supervisor's stop of the daemon's group misses.
        stopKelpieDescribes(),
        // The bridge answers through the MCP session, so it closes before that session stops.
        withinShutdownBudget(codingBridge.shutdown()).then(() => mcpSessions.stopAll()),
      ])
      await toolbox.forgetStartFailures()
    }
  } finally {
    await closeRetained()
    releaseT3Sources?.()
    await reportConnecting(false)
    try { await protectionRuntime?.release() } finally { await daemonLease.release() }
    if (retainedFailure) throw retainedFailure
  }
}
