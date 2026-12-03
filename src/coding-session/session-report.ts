import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { EXECUTOR_CODING_SESSION_OPEN_STATUSES, EXECUTOR_CODING_SESSION_REPORT_MAXIMUM,
  ExecutorCodingSessionSummarySchema } from '@nessie/executor-protocol'

import { ticketQuestionRows } from './ticket-questions.js'
import type { PathRewriter } from './path-rewrite.js'
import { codingSessionPaths, readJsonPatiently } from './session-files.js'
import { pendingOf, readSessionRequests } from './session-request-file.js'
import { readReportState } from './session-report-state.js'
import { scanSessionMetas, type CommandRecord } from './session-requests.js'
import { deriveCodingStatus } from './status.js'
import type { CodingSessionState } from './types.js'

/** Keep open sessions first, preserving recency within each group. A capped list cannot prove absence. */
export const openFirst = <T extends { status?: unknown }>(
  sessions: readonly T[], maximum = EXECUTOR_CODING_SESSION_REPORT_MAXIMUM,
): T[] => {
  const open = (session: T) => EXECUTOR_CODING_SESSION_OPEN_STATUSES.has(String(session.status))
  return [...sessions.filter(open), ...sessions.filter((session) => !open(session))]
    .slice(0, maximum)
}

/** The report's own limit; a title a rewrite lengthened is clipped rather than dropped from the report. */
const TITLE_MAX = 120

const clipTitle = (title: string): string => (title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title)

/**
 * What the session has cost across its turns, once a turn has reported a cost — the figure
 * `session_status` answers, which a ticket's work and the heartbeat intake add to its spend.
 */
export const costOf = (state: CodingSessionState | undefined): { totalCostUsd?: number } => (
  state?.totalCostUsd === undefined ? {} : { totalCostUsd: state.totalCostUsd }
)

export const managedSessionsIdle = async (stateDir: string): Promise<boolean> => {
  const scan = await scanSessionMetas(stateDir)
  if (!scan.complete) return false
  for (const session of scan.metas) {
    const paths = codingSessionPaths(stateDir, session.sessionId)
    // The host flushes the resumed turn before unlinking its request. Observe the inbox before reading that state.
    const inbox = await readdir(paths.inbox).catch(() => undefined)
    if (!inbox || inbox.some(name => name.endsWith('.json'))) return false
    const state = await readReportState(paths, session)
    if (!state || state.agentIdentity !== undefined) return false
    const derived = await deriveCodingStatus(paths, state, 0)
    if (derived.hostStarting || !['closed', 'failed', 'interrupted'].includes(derived.status)) return false
  }
  return true
}

/**
 * What the daemon reports on its heartbeat (open sessions only) and in its
 * inventory (closed ones too): newest first, by title, status, agent, root,
 * owner, its turn count, when its last turn ended, what it has cost so far
 * and what kind of answer it waits on — nothing any of them said or did.
 */
export const reportCodingSessions = async (
  stateDir: string, rewriter: PathRewriter, includeClosed: boolean,
) => {
  const scanStartedAt = new Date().toISOString()
  const scan = await scanSessionMetas(stateDir)
  let complete = scan.complete
  const sessions = []
  for (const session of scan.metas) {
    const paths = codingSessionPaths(stateDir, session.sessionId)
    const state = await readReportState(paths, session)
    if (!state) {
      complete = false
      continue
    }
    const derived = await deriveCodingStatus(paths, state)
    if (!includeClosed && derived.status === 'closed') continue
    const claim = session.localTicketStart && session.localTranscriptExecutorId
      ? await readJsonPatiently<CommandRecord>(join(paths.dir, 'local-ticket-start.json')) : undefined
    const localStartCommandId = claim && claim.tool === 'session_start' && claim.ownerKey === session.ownerKey
      && claim.sessionId === session.sessionId
      && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(claim.commandId)
      ? claim.commandId : undefined
    const requests = await readSessionRequests(paths, derived.hostLive)
    const question = ticketQuestionRows(state, requests).find(row => row.status === 'pending')
    const row = {
      sessionId: session.sessionId, ownerKey: session.ownerKey,
      ...(localStartCommandId ? { localStartCommandId } : {}),
      title: clipTitle(rewriter.rewrite(session.title)), status: derived.status,
      ...(derived.reason ? { reason: derived.reason } : {}),
      agent: session.agent, root: session.rootName, updatedAt: state.updatedAt,
      turn: state.turn, lastTurnEndedAt: state.lastTurnEndedAt ?? null, ...costOf(state),
      ...pendingOf(requests),
      ...(question ? { ticketQuestionId: question.requestId } : {}),
    }
    if (!ExecutorCodingSessionSummarySchema.safeParse(row).success) {
      complete = false
      continue
    }
    sessions.push(row)
  }
  sessions.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  const maximum = includeClosed ? 5000 : EXECUTOR_CODING_SESSION_REPORT_MAXIMUM
  return { sessions: openFirst(sessions, maximum), complete: complete && sessions.length < maximum, scanStartedAt }
}
