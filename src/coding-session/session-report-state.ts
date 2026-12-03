import { stat } from 'node:fs/promises'

import { EVENT_LINE_MAX_BYTES, readEventPage } from './session-events.js'
import { readJsonFile, type CodingSessionPaths } from './session-files.js'
import type { CodingSessionMeta, CodingSessionState } from './types.js'

const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const statuses = new Set(['starting', 'working', 'waiting_for_input', 'interrupted', 'failed', 'closed'])

/** The host appends each status transition before its final state flush. Read only its bounded journal tail. */
const closedTransition = async (paths: CodingSessionPaths, state: CodingSessionState, createdAt: number) => {
  if (state.lastSeq === 0 || state.agentIdentity !== undefined || state.turnStartedAt !== undefined) return false
  const size = (await stat(paths.events)).size
  const maxBytes = EVENT_LINE_MAX_BYTES * 4
  const offset = Math.max(0, size - maxBytes)
  const page = await readEventPage(paths, state.eventsGeneration,
    { generation: state.eventsGeneration, offset, seq: 0 }, { maxBytes, maxEvents: maxBytes })
  if (page.more || page.events.at(-1)?.seq !== state.lastSeq) return false
  const last = page.events.reverse().find(row => row?.kind === 'system' && row.subtype === 'status')
  return last?.kind === 'system' && last.status === 'closed' && last.reason === state.reason
    && count(last.seq) && last.seq > 0 && last.seq <= state.lastSeq && Date.parse(last.at) >= createdAt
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
