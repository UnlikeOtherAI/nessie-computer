import { commandPollFailureStopsSessions } from './command-attachments.js'
import type { DaemonLiveState } from './daemon-live-state.js'
import type { DaemonToolbox } from './daemon-tools.js'

/** A server response can change only the bridge and connection epoch that sent its request. */
export const beginCodingSessionExchange = (tools: DaemonToolbox, live: DaemonLiveState) => {
  const state = live.current
  const bridge = tools.current.codingBridge
  const grantCurrent = bridge.heartbeatGuard()
  const sameConnection = () => tools.current.codingBridge === bridge
    && live.current.connectionEpoch === state.connectionEpoch
  const current = () => sameConnection() && !tools.stale() && grantCurrent()
  return {
    state, current,
    accepted: async (allowed: boolean) => {
      if (current()) await bridge.connectionHealthy(allowed)
    },
    close: (instructions: unknown) => current() ? bridge.close(instructions) : Promise.resolve(),
    failed: async (
      reason: 'heartbeat_failed' | 'command_poll_failed' | 'claim_failed', error: unknown, cleanup?: () => Promise<void>,
    ) => {
      if (!sameConnection() || !grantCurrent()) return false
      // Publish the withdrawal even if status reporting or a runtime stop never completes.
      const withdrawn = bridge.connectionFailed(reason, error).catch(() => undefined)
      await Promise.all([withdrawn, cleanup?.()])
      return sameConnection()
    },
  }
}

export const pollSessionCommands = async (
  toolbox: DaemonToolbox, live: DaemonLiveState,
  commands: { poll: () => Promise<void>; dispatcher: { idle: () => boolean } }, stopIdleSessions: () => Promise<void>,
) => {
  const attempt = beginCodingSessionExchange(toolbox, live)
  try {
    await commands.poll()
  } catch (error) {
    // Held commands keep reporting on their own receipts. Only an idle, current poll may stop sessions.
    if (commands.dispatcher.idle() && commandPollFailureStopsSessions(error)) {
      await attempt.failed('command_poll_failed', error, stopIdleSessions)
    }
    throw error
  }
}
