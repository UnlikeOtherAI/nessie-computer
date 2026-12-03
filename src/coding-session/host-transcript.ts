import { ExecutorTranscriptSummarySchema } from '@nessie/executor-protocol'
import { readTranscriptGit } from './review.js'
import { markCodingSessionChanged } from './session-change-marker.js'
import { eventTranscript, openTranscript } from './transcript-log.js'
import type { Projector } from './projection.js'
import type { CodingEventBody, CodingSessionMeta, CodingSessionState } from './types.js'

export const openHostTranscript = async (input: {
  dir: string; stateDir: string; meta: CodingSessionMeta; projector: Projector; state: CodingSessionState
  log: (message: string) => void; save: () => Promise<unknown>
}) => {
  const { dir, stateDir, meta, projector, state, log, save } = input
  if (meta.agent === 'terminal') return null
  let marker: ReturnType<typeof setTimeout> | undefined
  const changed = () => {
    marker ??= setTimeout(() => {
      marker = undefined
      void markCodingSessionChanged(stateDir, meta.sessionId)
    }, 250)
  }
  const transcript = await openTranscript(dir, changed, () => log('transcript event write failed'))
  let folder: string | undefined
  let env: NodeJS.ProcessEnv | undefined
  let inspection: Promise<void> | undefined
  let endNumber = 0
  const setModel = (value: unknown) => {
    const model = projector.transcript(value).slice(0, 100)
    if (model && state.transcriptSummary?.model !== model) {
      state.transcriptSummary = { ...state.transcriptSummary, model }
      void save().then(changed)
    }
  }
  return {
    identify: (value: string, environment: NodeJS.ProcessEnv) => {
      folder = value
      env = environment
    },
    emit: (body: CodingEventBody) => {
      if (body.kind === 'system' && body.subtype === 'init') setModel(body.model)
      transcript.append(eventTranscript(body))
    },
    transition: (previous: CodingSessionState['status']) => {
      if (previous === state.status) return
      if (previous !== 'working' && state.status === 'working') {
        state.transcriptSummary = { ...state.transcriptSummary, workingSince: state.turnStartedAt ?? state.updatedAt }
        transcript.append([{ kind: 'turn_started', turn: state.turn }])
      } else if (previous === 'working' && state.status !== 'starting') {
        transcript.append([{ kind: 'turn_ended', turn: state.turn }])
        if (!folder || !env) return
        const number = ++endNumber
        inspection = readTranscriptGit(folder, env).then(({ branch, pullRequest }) => {
          if (number !== endNumber) return
          const url = pullRequest ? projector.transcript(pullRequest) : null
          state.transcriptSummary = ExecutorTranscriptSummarySchema.parse({
            ...state.transcriptSummary, branch: branch ? projector.transcript(branch).slice(0, 255) : null,
            pullRequest: ExecutorTranscriptSummarySchema.shape.pullRequest.safeParse(url).success ? url : null,
          })
          return save().then(changed)
        }).catch(() => log('session branch lookup failed'))
      }
    },
    close: async () => {
      await Promise.all([inspection, transcript.close()])
      if (marker) clearTimeout(marker)
      await markCodingSessionChanged(stateDir, meta.sessionId)
    },
  }
}
