import { AgentProcessStopUnproved, type AgentProcess, type AgentDriverContext } from './agent-process.js'
import type { SessionEffectAuthority } from './session-effect-authority.js'
import type { CodingProcessIdentity } from './types.js'

const CLOSE_GRACE_MS = 2_000
const delay = (ms: number): Promise<void> => new Promise((settle) => { setTimeout(settle, ms).unref() })

export async function shutdownCodex(context: AgentDriverContext, current: AgentProcess | undefined,
  identity: CodingProcessIdentity, effect?: SessionEffectAuthority) {
  const snapshot = await context.control.descendants(identity)
  await effect?.consume()
  effect?.assertLive()
  if (current?.alive()) {
    // The app-server leaves when its input ends; anything it leaves behind is stopped below.
    try {
      await current.endInput(effect)
      await Promise.race([current.exited, delay(CLOSE_GRACE_MS)])
    } catch { context.log('Graceful provider shutdown was not acknowledged; stopping the recorded tree.') }
  }
  await effect?.consume()
  effect?.assertLive()
  await context.control.killTree(identity, snapshot, effect)
  if (current?.alive()) throw new AgentProcessStopUnproved(identity)
}
