import { open } from 'node:fs/promises'

import { EVENT_LINE_MAX_BYTES } from './session-events.js'
import { readJsonFile, type CodingSessionPaths } from './session-files.js'
import type { CodingSessionEvent, CodingSessionMeta, CodingSessionState } from './types.js'

const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const statuses = new Set(['starting', 'working', 'waiting_for_input', 'interrupted', 'failed', 'closed'])

/** The host appends each status transition before its final state flush. Read only its bounded journal tail. */
const closedTransition = async (paths: CodingSessionPaths, state: CodingSessionState, createdAt: number) => {
  if (state.lastSeq === 0 || state.queued !== 0 || (state.backgroundTasks !== undefined && state.backgroundTasks !== 0)
    || state.agentIdentity !== undefined || state.turnStartedAt !== undefined) return false
  const journal = await open(paths.events, 'r')
  try {
    const { size } = await journal.stat()
    const tail = Buffer.alloc(Math.min(size, EVENT_LINE_MAX_BYTES * 4))
    const offset = size - tail.length
    const { bytesRead } = await journal.read(tail, 0, tail.length, offset)
    if (bytesRead !== tail.length || tail.at(-1) !== 10) return false
    const lines = tail.toString('utf8').split('\n')
    lines.pop()
    if (offset) lines.shift()
    let seq = state.lastSeq
    for (const line of lines.reverse()) {
      const row = JSON.parse(line) as CodingSessionEvent
      if (seq <= 0 || row.seq !== seq || typeof row.at !== 'string' || !(Date.parse(row.at) >= createdAt)) return false
      if (row.kind === 'system' && row.subtype === 'status') {
        return row.status === 'closed' && row.reason === state.reason
      }
      seq -= 1
    }
    return false
  } finally {
    await journal.close()
  }
}

export const readReportState = async (paths: CodingSessionPaths, meta: CodingSessionMeta) => {
  const read = await readJsonFile<CodingSessionState>(paths.state)
  if (read.found !== 'yes') return undefined
  const state = read.value
  const createdAt = Date.parse(meta.createdAt)
  if (!state || state.version !== 1 || (state.sessionId !== undefined && state.sessionId !== meta.sessionId)
    || !statuses.has(state.status) || (state.reason !== undefined && typeof state.reason !== 'string')
    || typeof state.updatedAt !== 'string' || !(Date.parse(state.updatedAt) >= createdAt)
    || !count(state.turn) || !count(state.queued) || !count(state.lastSeq) || !count(state.eventsGeneration)
    || !Array.isArray(state.permissionDenials)) return undefined
  if (state.status === 'closed' && !await closedTransition(paths, state, createdAt).catch(() => false)) return undefined
  return state
}
