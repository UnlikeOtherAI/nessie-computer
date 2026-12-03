import type { ExecutorCodingSessionAuthority } from '@nessie/executor-protocol'
import { codingAgentChoices, offeredCodingAgents, type LoadedCodingSessionsConfig } from './config.js'
import type { CodingRootSet } from './roots.js'
import { codingSessionPaths, readJsonPatiently } from './session-files.js'
import { listSessionMetas, readSessionMeta } from './session-requests.js'
import { deriveCodingStatus } from './status.js'
import { STRUCTURED_CODING_AGENT_NAMES, type CodingSessionState } from './types.js'
import { requireManagedSessionEvidence } from './session-authority.js'

/** Bound lists read only the canonical selected identities; an empty page reads no history. */
export const listManagedSessions = async (
  loaded: LoadedCodingSessionsConfig, roots: CodingRootSet, ownerKey: string,
  authority?: ExecutorCodingSessionAuthority,
) => {
  const metas = authority ? await Promise.all(authority.admissions.map(async row => {
    const meta = await readSessionMeta(codingSessionPaths(loaded.stateDir, row.sessionId))
    if (!meta) throw new Error('Original session evidence is unavailable')
    requireManagedSessionEvidence(authority, meta)
    return meta
  })) : (await listSessionMetas(loaded.stateDir)).filter(meta => meta.ownerKey === ownerKey)
  const sessions = []
  for (const meta of metas) {
    const paths = codingSessionPaths(loaded.stateDir, meta.sessionId)
    const state = await readJsonPatiently<CodingSessionState>(paths.state)
    const derived = await deriveCodingStatus(paths, state)
    const lastResult = state?.lastResult
    const observed = lastResult?.isError === false && lastResult.resolvedModel ? lastResult : undefined
    sessions.push({ sessionId: meta.sessionId, title: meta.title, status: derived.status,
      ...(derived.reason ? { reason: derived.reason } : {}), agent: meta.agent,
      ...(meta.model === undefined ? {} : { model: meta.model }),
      ...(meta.effort === undefined ? {} : { effort: meta.effort }), root: meta.rootName,
      ...(state?.resolvedModel === undefined ? {} : { resolvedModel: state.resolvedModel }),
      ...(meta.selectionReason === undefined ? {} : { selectionReason: meta.selectionReason }),
      ...(meta.profilePin ? { connectionSelection: meta.profilePin.selection } : {}),
      ...(observed ? { lastTurnModel: observed.resolvedModel,
        lastTurnDurationMs: observed.durationMs, lastTurnCostUsd: observed.costUsd } : {}),
      path: meta.path, turn: state?.turn ?? 0, updatedAt: state?.updatedAt ?? meta.createdAt })
  }
  if (!authority) sessions.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  return { roots: roots.roots.map(root => ({ name: root.name, available: root.canonical !== undefined })),
    agents: offeredCodingAgents(loaded.config),
    // What a start may choose for each agent: the models and efforts the owner allowed.
    choices: Object.fromEntries(STRUCTURED_CODING_AGENT_NAMES.flatMap((name) => {
      const configured = loaded.config.agents[name]
      return configured ? [[name, codingAgentChoices(configured)]] : []
    })),
    sessions: authority ? sessions : sessions.slice(0, 30),
    ...(authority?.nextCursor ? { nextCursor: authority.nextCursor } : {}) }
}
