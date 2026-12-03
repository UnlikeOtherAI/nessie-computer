import type { z } from 'zod'
import {
  EXECUTOR_TRANSCRIPT_BATCH_SIZE, type ExecutorSessionInventoryPage, type ExecutorTranscriptAckSchema,
} from '@nessie/executor-protocol'
import type { CodingSessionsDaemon } from './coding-sessions-daemon.js'
import type { TranscriptPosition } from './coding-session/transcript-log.js'

type Target = { sessionId: string; ownerKey: string }
type Entry = Target & { position: TranscriptPosition; acknowledged: number; next: number; settled: boolean }
const origin = { seq: 0, offset: 0 }

export const createSessionTranscriptRelay = (read: CodingSessionsDaemon['transcript']) => {
  const entries = new Map<string, Entry>()
  let backlog = false
  return {
    reset: () => { entries.clear(); backlog = false },
    observe: (page?: ExecutorSessionInventoryPage) => {
      for (const session of page?.sessions ?? []) {
        if (session.agent === 'terminal' || session.origin === 'external') continue
        const entry = entries.get(session.sessionId)
        if (entry && entry.ownerKey !== session.ownerKey) continue
        const settled = session.status === 'closed' || session.status === 'failed'
        entries.set(session.sessionId, {
          ...entry, sessionId: session.sessionId, ownerKey: session.ownerKey, settled,
          position: entry?.position ?? origin, acknowledged: entry?.acknowledged ?? 0, next: 0,
        })
      }
    },
    hot: () => backlog,
    prepare: async () => {
      const now = Date.now()
      const offered = [...entries.values()].filter(entry => entry.next <= now).slice(0, EXECUTOR_TRANSCRIPT_BATCH_SIZE)
      backlog = offered.length > 0 && entries.size > offered.length
      const readPages = await Promise.all(offered.map(async entry => {
        // Maps preserve insertion order. Rotate after each attempt so one large
        // history cannot starve the other sessions on the same computer.
        entries.delete(entry.sessionId)
        entries.set(entry.sessionId, entry)
        const page = await read?.({ sessionId: entry.sessionId, ownerKey: entry.ownerKey }, entry.position)
          .catch(() => null)
        if (!page) { entry.next = now + 15_000; return null }
        const old = page.positions.filter(position => position.seq <= entry.acknowledged).at(-1)
        if (old) entry.position = old
        page.upload.events = page.upload.events.filter(event => event.seq > entry.acknowledged)
        backlog ||= page.more
        return { entry, page }
      }))
      const pages = readPages.filter(page => page !== null)
      return {
        uploads: pages.map(({ page }) => page.upload),
        accept: (acks: z.infer<typeof ExecutorTranscriptAckSchema>[]) => {
          for (const { entry, page } of pages) {
            const cursor = acks.find(ack => ack.sessionId === entry.sessionId)?.cursor
            if (cursor === undefined) { entry.next = now + 15_000; continue }
            if (cursor < entry.position.seq) entry.position = origin
            else entry.position = page.positions.filter(position => position.seq <= cursor).at(-1) ?? entry.position
            entry.acknowledged = cursor
            if (entry.settled && !page.more && (page.positions.at(-1)?.seq ?? entry.position.seq) <= cursor) {
              entry.next = now + 60_000
            } else if (!page.more) entry.next = now + 5_000
          }
        },
      }
    },
  }
}
