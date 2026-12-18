import { LocalInferenceApiError } from './local-inference-api.js'
import { reportExecutorFault } from './error-reporting.js'
import { connectExecutorLocalInference } from './local-inference-runtime.js'
import type { ExecutorLocalState } from './state-store.js'
import type { LocalCliSessionGate } from './local-cli-engine-backend.js'
import { createLocalCliEngineManager } from './local-cli-engine-manager.js'

export type ExecutorLocalInferenceSupervisor = {
  drain: () => Promise<void>
  resume: () => void
  isIdle: () => boolean
  heartbeat: () => Promise<void>
  reconnect: (state: ExecutorLocalState) => Promise<ExecutorLocalState>
  stop: () => Promise<void>
  /** Ends the Claude Code and Codex turns of these runs (the owner's Stop, a closed session). */
  stopRuns: (runIds: readonly string[]) => void
  setSessionGate: (gate: LocalCliSessionGate) => void
}

type Connected = Awaited<ReturnType<typeof connectExecutorLocalInference>>

/** Half the challenge bucket's window: a claim refused for rate, not authority, is not retried every heartbeat. */
const RATE_LIMIT_BACKOFF_MS = 5 * 60_000
/** How long a heartbeat waits for a freshly claimed host's socket to open before leaving it to reconnect alone. */
const SOCKET_READY_WAIT_MS = 15_000
/** Bounded backoff when a live socket is refused/replaced, so recovery does not wait for the 20 s heartbeat. */
const REFUSED_RETRY_INITIAL_MS = 1_500
const REFUSED_RETRY_MAX_MS = 30_000

/** Settles true when the socket opened, false when Nessie refused it, null when neither happened in time. */
const socketReady = (session: Connected['session']): Promise<boolean | null> => new Promise((resolve) => {
  const timer = setTimeout(() => resolve(null), SOCKET_READY_WAIT_MS)
  timer.unref()
  void session.connected.then(() => { clearTimeout(timer); resolve(true) })
  void session.refused.then(() => { clearTimeout(timer); resolve(false) })
})

/**
 * Keep the local host tied to the executor daemon lifecycle. Its socket
 * reconnects by itself and a generation in flight continues across a drop;
 * only a refusal of the host's authority starts over with a fresh claim,
 * which fences any previous process before it can receive another attempt.
 */
export const startExecutorLocalInferenceSupervisor = async (
  stateDir: string,
  state: ExecutorLocalState,
  connectLocal: typeof connectExecutorLocalInference = connectExecutorLocalInference,
  createCliEngines: typeof createLocalCliEngineManager = createLocalCliEngineManager,
): Promise<{ state: ExecutorLocalState; supervisor: ExecutorLocalInferenceSupervisor }> => {
  let desiredState = state
  let connected: Connected | null = null
  let draining = false
  let stopped = false
  const connecting = new Set<Promise<ExecutorLocalState>>()
  // The daemon's stderr is the only place a lost local host says why, so each
  // distinct reason is written once, not every twenty seconds; the server's
  // Offline state is what the person sees, this is what the operator reads.
  let lastFailure: string | null = null
  // A fresh claim spends two of the address's shared challenges; after Nessie
  // answers 429 or rejects heartbeats repeatedly, back off instead of
  // reclaiming and rewriting executor-state.json on every heartbeat.
  let claimNotBefore = 0
  let consecutiveFailures = 0
  let refusedRetryMs = REFUSED_RETRY_INITIAL_MS
  let refusedTimer: NodeJS.Timeout | null = null
  const clearRefusedRetry = (): void => {
    if (refusedTimer) clearTimeout(refusedTimer)
    refusedTimer = null
  }
  const diagnose = (stage: 'connect' | 'heartbeat' | 'socket', error: unknown): void => {
    if (error instanceof LocalInferenceApiError && error.status === 429) {
      claimNotBefore = Date.now() + RATE_LIMIT_BACKOFF_MS
    }
    const reason = error instanceof Error ? error.message : String(error)
    if (reason === lastFailure) return
    lastFailure = reason
    console.error(`[nessie-executor] local inference ${stage} failed:`, reason)
  }
  const disconnect = async (): Promise<void> => {
    const current = connected
    connected = null
    await current?.session.stop()
  }
  const scheduleRefusedReconnect = (): void => {
    if (stopped || refusedTimer || connected || connecting.size > 0) return
    const rateWait = Math.max(0, claimNotBefore - Date.now())
    const jittered = Math.round(refusedRetryMs * (0.8 + Math.random() * 0.4))
    const delayMs = Math.max(rateWait, jittered)
    refusedRetryMs = Math.min(refusedRetryMs * 2, REFUSED_RETRY_MAX_MS)
    refusedTimer = setTimeout(() => {
      refusedTimer = null
      if (stopped || connected || connecting.size > 0 || Date.now() < claimNotBefore) return
      void connect(desiredState).then(async () => {
        const live = connected
        if (!live || stopped) return
        if (await socketReady(live.session) === true && !stopped && connected === live) {
          await live.session.heartbeat().catch((error: unknown) => diagnose('heartbeat', error))
        }
      }).catch((error: unknown) => {
        diagnose('connect', error)
        connected = null
        scheduleRefusedReconnect()
      })
    }, delayMs)
    refusedTimer.unref()
  }
  const connectOnce = async (nextState: ExecutorLocalState): Promise<ExecutorLocalState> => {
    if (stopped) return nextState
    clearRefusedRetry()
    await disconnect()
    if (stopped) return nextState
    desiredState = nextState
    const next = await connectLocal(stateDir, desiredState)
    if (stopped) {
      await next.session.stop()
      return next.state
    }
    connected = next
    if (draining) await next.session.loop.drain()
    desiredState = next.state
    void next.session.refused.then(async () => {
      if (connected !== next) return
      diagnose('socket', new Error('LOCAL_HOST_UNAVAILABLE'))
      await disconnect()
      scheduleRefusedReconnect()
    })
    return desiredState
  }
  const connect = (nextState: ExecutorLocalState): Promise<ExecutorLocalState> => {
    const pending = connectOnce(nextState).finally(() => { connecting.delete(pending) })
    connecting.add(pending)
    return pending
  }
  // Claude Code and Codex hosts (contract §12) are siblings of the local-weights
  // host: each follows its own switch, and neither one's failure stops the other.
  const cliEngines = createCliEngines(stateDir, state)
  try {
    await connect(state)
  } catch (error) {
    reportExecutorFault('local_inference', 'connect_failed', error)
    // Local inference is an optional sibling of the paired executor. Its
    // policy/route may be unavailable while browser, command and MCP work must
    // remain live; the regular daemon heartbeat retries this bounded operation.
    diagnose('connect', error)
    connected = null
  }
  // Registration is a network call per engine; the daemon starts without waiting for it.
  void cliEngines.reconcile(desiredState).catch((error: unknown) => diagnose('connect', error))
  return {
    state: desiredState,
    supervisor: {
      drain: async () => {
        draining = true
        await Promise.all([connected?.session.loop.drain(), cliEngines.drain()])
      },
      resume: () => { if (stopped) return; draining = false; connected?.session.loop.resume(); cliEngines.resume() },
      isIdle: () => (connected?.session.loop.isIdle() ?? true) && cliEngines.isIdle(),
      stopRuns: (runIds) => cliEngines.stopRuns(runIds),
      setSessionGate: (gate) => cliEngines.setSessionGate(gate),
      heartbeat: async () => {
        if (stopped) return
        // A sibling: its detection and registrations never hold up the local-weights heartbeat.
        void cliEngines.heartbeat().catch((error: unknown) => diagnose('heartbeat', error))
        let stage: 'connect' | 'heartbeat' = connected ? 'heartbeat' : 'connect'
        if (!connected && Date.now() < claimNotBefore) return
        try {
          if (!connected) await connect(desiredState)
          const live = connected
          if (!live || stopped) return
          // The claim answers before the socket opens, and the socket retries
          // on its own. A heartbeat sent into a socket still opening fails as
          // unreachable; counted against the claim it closed the socket, the
          // next heartbeat claimed afresh (two challenges), and the loop kept
          // the shared challenge bucket empty. So: the first heartbeat waits
          // for `connected`, and from here on a failure is the heartbeat's.
          if (stage === 'connect') {
            const ready = await socketReady(live.session)
            if (ready !== true || stopped) return
          }
          stage = 'heartbeat'
          await live.session.heartbeat()
          refusedRetryMs = REFUSED_RETRY_INITIAL_MS
          consecutiveFailures = 0
          claimNotBefore = 0
          if (lastFailure !== null) {
            lastFailure = null
            console.error('[nessie-executor] local inference host recovered.')
          }
        } catch (error) {
          diagnose(stage, error)
          // Nessie refused the host itself: claim afresh next time. A dropped
          // socket or a busy local server is not a refusal and keeps the host.
          // The first refusal retries at the next heartbeat; repeated consecutive
          // refusals back off exponentially instead of rewriting state in a loop.
          if (stage === 'connect' || error instanceof LocalInferenceApiError && error.status !== undefined) {
            await disconnect()
            consecutiveFailures += 1
            if (consecutiveFailures >= 2) {
              const delayMs = Math.min(15_000 * 2 ** Math.min(consecutiveFailures - 2, 5), RATE_LIMIT_BACKOFF_MS)
              claimNotBefore = Math.max(claimNotBefore, Date.now() + delayMs)
            }
          }
        }
      },
      stop: async () => {
        stopped = true
        clearRefusedRetry()
        await Promise.allSettled([...connecting])
        await Promise.all([disconnect(), cliEngines.stop()])
      },
      reconnect: async (nextState) => {
        if (stopped) return nextState
        clearRefusedRetry()
        refusedRetryMs = REFUSED_RETRY_INITIAL_MS
        consecutiveFailures = 0
        claimNotBefore = 0
        let reconnected = nextState
        try {
          reconnected = await connect(nextState)
        } catch (error) {
          reportExecutorFault('local_inference', 'connect_failed', error)
          connected = null
        }
        if (stopped) return reconnected
        void cliEngines.reconcile(reconnected).catch((error: unknown) => diagnose('connect', error))
        return reconnected
      },
    },
  }
}
