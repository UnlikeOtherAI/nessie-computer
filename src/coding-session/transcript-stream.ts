import { randomUUID } from 'node:crypto'
import type { Projector } from './projection.js'
import type { TranscriptDraft } from './transcript-log.js'

/** Keep unfinished text in the adapter so split credentials are scrubbed together. */
export const createTranscriptStream = (projector: Projector) => {
  const items = new Map<string, { id: string; raw: string; shown: string; at: number }>()
  return {
    delta: (key: string, delta: string, type: 'message' | 'thinking'): TranscriptDraft[] => {
      const item = items.get(key) ?? { id: randomUUID(), raw: '', shown: '', at: 0 }
      item.raw += delta
      items.set(key, item)
      const now = Date.now()
      if (now - item.at < 400) return []
      const text = projector.transcript(item.raw, true)
      if (!text || text === item.shown) return []
      item.at = now
      item.shown = text
      return type === 'thinking'
        ? [{ kind: 'thinking', id: item.id, text }]
        : [{ kind: 'message', role: 'assistant', id: item.id, text }]
    },
    finish: (key: string, draft: TranscriptDraft): TranscriptDraft => {
      const item = items.get(key)
      items.delete(key)
      return item && 'text' in draft ? { ...draft, id: item.id } : draft
    },
    clear: () => items.clear(),
  }
}
