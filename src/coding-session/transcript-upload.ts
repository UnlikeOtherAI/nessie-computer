import { ExecutorTranscriptUploadSchema, type ExecutorSessionPairingSource,
  type ExecutorTranscriptUpload } from '@nessie/executor-protocol'
import { managedSessionEvidence } from './session-authority.js'
import { codingSessionPaths, readJson } from './session-files.js'
import { readSessionMeta } from './session-requests.js'
import { readSessionRequests } from './session-request-file.js'
import { deriveCodingStatus } from './status.js'
import { readTranscript, type TranscriptPosition } from './transcript-log.js'
import type { CodingSessionState } from './types.js'

export type LocalTranscriptPage = { upload: ExecutorTranscriptUpload; positions: TranscriptPosition[]; more: boolean }

export const readTranscriptUpload = async (
  stateDir: string, source: ExecutorSessionPairingSource | undefined,
  target: Pick<ExecutorTranscriptUpload, 'sessionId' | 'ownerKey'>, position: TranscriptPosition,
): Promise<LocalTranscriptPage | null> => {
  if (!source) return null
  const paths = codingSessionPaths(stateDir, target.sessionId)
  const meta = await readSessionMeta(paths)
  if (!meta || meta.agent === 'terminal' || meta.ownerKey !== target.ownerKey) return null
  const start = meta.originalManagedStart
  if (source.kind === 'bound' && (!start || start.executorId !== source.executorId
    || start.originalOwnerGeneration !== source.originalOwnerGeneration)) return null
  if (source.kind === 'unbound_local' && (start || meta.localTranscriptExecutorId !== source.executorId)) return null
  const page = await readTranscript(paths.dir, position)
  if (!page) return null
  const state = await readJson<CodingSessionState>(paths.state)
  const derived = await deriveCodingStatus(paths, state)
  const settled = derived.status === 'closed' || derived.status === 'failed'
  const working = derived.status === 'working' || derived.status === 'starting'
  return { positions: page.positions, more: page.more, upload: ExecutorTranscriptUploadSchema.parse({
    ...target,
    ...(start ? { evidence: managedSessionEvidence(start, meta.sessionId, meta.ownerKey) } : {}),
    events: page.events,
    controls: { capturedAt: new Date().toISOString(), sendMode: settled ? null : 'managed', canInterrupt: working,
      requests: await readSessionRequests(paths, derived.hostLive) },
    summary: { ...state?.transcriptSummary,
      ...(state?.resolvedModel ? { model: state.resolvedModel } : {}),
      workingSince: working ? state?.transcriptSummary?.workingSince ?? state?.turnStartedAt ?? null : null },
  }) }
}
