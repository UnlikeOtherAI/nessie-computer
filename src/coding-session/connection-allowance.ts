import type { ExecutorSubscription } from '@nessie/executor-protocol'

/** Source readings come from the native CLI under the same environment as launch. */
const MAX_READING_AGE_MS = 60_000

const comparableWindows = (reading: ExecutorSubscription, now: number) => {
  const age = now - Date.parse(reading.checkedAt)
  if (reading.status !== 'ready' || !reading.plan || reading.plan === 'unknown' || !Number.isFinite(age)
    || age < 0 || age >= MAX_READING_AGE_MS || !reading.windows.length) return undefined
  const windows = new Map<string, number>()
  for (const window of reading.windows) {
    // An extra spend budget, model-specific limit or unrecognised bucket may
    // constrain this launch differently. Never substitute another model's limit.
    const known = reading.provider === 'codex' ? /^codex:(primary|secondary)$/u.test(window.id)
      : reading.provider === 'claude' && ['five_hour', 'seven_day'].includes(window.id)
    if (!known || !window.durationMinutes || !window.resetsAt || !(Date.parse(window.resetsAt) > now)
      || !Number.isFinite(window.remainingPercent) || window.remainingPercent < 0 || window.remainingPercent > 100) {
      return undefined
    }
    const key = JSON.stringify([reading.provider, reading.plan, window.id, window.kind, window.durationMinutes])
    if (windows.has(key)) return undefined
    windows.set(key, window.remainingPercent)
  }
  return windows
}

/** Choose a route only if its remaining share is at least as high on every
 * comparable allowance window. Equality keeps the owner's configured order. */
export const highestComparableAllowance = (
  readings: readonly (ExecutorSubscription | undefined)[], now = Date.now(),
): number | undefined => {
  if (readings.length < 2) return undefined
  const windows = readings.map(reading => reading && comparableWindows(reading, now))
  const best = windows.findIndex(candidate => candidate && windows.every(other =>
    other && candidate.size === other.size && [...candidate].every(([key, remaining]) => {
      const rival = other.get(key)
      return rival !== undefined && remaining >= rival
    })))
  return best < 0 ? undefined : best
}
