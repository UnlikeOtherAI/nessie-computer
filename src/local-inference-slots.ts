import type { LocalInferenceTermination } from '@nessie/executor-protocol'
import { LocalInferenceTerminationSchema } from '@nessie/executor-protocol'

/** What a capacity pool keeps on disk: its control, its slots and the hosts waiting to poll. */
export type CoordinatorState = {
  capacity: number; controlRevision: number; paused: boolean; resourceId: string | null
  pendingAction: 'pause' | 'resume' | null
}
export type Slot = {
  owner: string
  hostId: string | null
  pid: number
  state: 'reserved' | 'running' | 'confirmed' | 'uncertain'
  termination: LocalInferenceTermination | null
  /** When the poll token was issued; absent on a slot written before it was recorded. */
  reservedAt?: number
  processStartedAt?: string
}
export type PollIntent = { hostId: string; pid: number; expiresAt: number }
export const POLL_INTENT_TTL_MS = 5_000
export const MAX_POLL_INTENTS = 256
export const pollIntentsAreValid = (value: unknown): value is PollIntent[] => {
  if (!Array.isArray(value) || value.length > MAX_POLL_INTENTS) return false
  const hosts = new Set<string>()
  return value.every((candidate: unknown) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false
    const intent = candidate as PollIntent
    if (Object.keys(candidate).length !== 3 || typeof intent.hostId !== 'string'
      || intent.hostId.length === 0 || intent.hostId.length > 128 || hosts.has(intent.hostId)
      || !Number.isSafeInteger(intent.pid) || intent.pid < 1
      || !Number.isSafeInteger(intent.expiresAt) || intent.expiresAt < 1) return false
    hosts.add(intent.hostId)
    return true
  })
}

export const stateIsValid = (value: unknown): value is CoordinatorState => {
  if (!value || typeof value !== 'object') return false
  const state = value as CoordinatorState
  return Number.isInteger(state.capacity) && state.capacity >= 1 && state.capacity <= 16
    && Number.isInteger(state.controlRevision) && state.controlRevision >= 0
    && typeof state.paused === 'boolean' && (state.resourceId === null || typeof state.resourceId === 'string')
    && (state.pendingAction === null || state.pendingAction === 'pause' || state.pendingAction === 'resume')
}

export const slotIsValid = (value: unknown): value is Slot => {
  if (!value || typeof value !== 'object') return false
  const slot = value as Slot
  return typeof slot.owner === 'string' && Number.isSafeInteger(slot.pid) && slot.pid >= 0
    && (slot.hostId === null || typeof slot.hostId === 'string')
    && ['reserved', 'running', 'confirmed', 'uncertain'].includes(slot.state)
    && (slot.termination === null || LocalInferenceTerminationSchema.safeParse(slot.termination).success)
    && (slot.reservedAt === undefined || Number.isSafeInteger(slot.reservedAt) && slot.reservedAt >= 0)
    && (slot.processStartedAt === undefined || /^[0-9]+$/.test(slot.processStartedAt))
}

export const processIsAlive = (pid: number): boolean => {
  if (pid < 1) return false
  try { process.kill(pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
}
