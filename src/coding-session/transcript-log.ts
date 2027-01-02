import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import {
  EXECUTOR_TRANSCRIPT_EVENT_TEXT, EXECUTOR_TRANSCRIPT_PAGE_SIZE, ExecutorTranscriptEventSchema,
  type ExecutorTranscriptEntry, type ExecutorTranscriptEvent,
} from '@nessie/executor-protocol'
import type { CodingEventBody } from './types.js'

type TextEntry = Extract<ExecutorTranscriptEntry, { text: string }>
type DraftOf<T> = T extends TextEntry ? Omit<T, 'mode' | 'id'> & { id?: string } : T
export type TranscriptDraft = DraftOf<ExecutorTranscriptEntry>
const pathOf = (dir: string) => join(dir, 'transcript-v2.jsonl')
// One 16,000-character event fits even if each character must be JSON-escaped.
const READ_BYTES = 128 * 1024

const entries = (draft: TranscriptDraft): ExecutorTranscriptEntry[] => {
  if (!('text' in draft)) return [draft]
  const id = draft.id ?? randomUUID()
  const result: TextEntry[] = []
  let start = 0
  do {
    let end = Math.min(start + EXECUTOR_TRANSCRIPT_EVENT_TEXT, draft.text.length)
    const last = draft.text.charCodeAt(end - 1)
    if (end < draft.text.length && last >= 0xd800 && last <= 0xdbff) end -= 1
    result.push({ ...draft, id, mode: start === 0 ? 'replace' : 'append', text: draft.text.slice(start, end) })
    start = end
  } while (start < draft.text.length)
  return result
}

export const eventTranscript = (body: CodingEventBody): TranscriptDraft[] => {
  if (body.transcript) return body.transcript
  if (body.kind === 'user' || body.kind === 'assistant') return [{ kind: 'message', role: body.kind,
    text: body.text, ...(body.kind === 'user' && body.inputId ? { inputId: body.inputId } : {}) }]
  if (body.kind === 'tool') return [{ kind: 'tool_call', name: body.name, text: body.summary }]
  if (body.kind === 'tool_result') return [{ kind: 'tool_result', name: body.name,
    text: body.summary, isError: body.isError }]
  if (body.kind === 'system' && body.message) return [{ kind: 'message', role: 'system', text: body.message }]
  return []
}

/** The session host is the sole writer. Recover the sequence from the file, including after a hard stop. */
export const openTranscript = async (
  dir: string, changed: () => void, failed: (error: unknown) => void,
) => {
  // Windows append handles cannot truncate a torn line. The sole writer
  // appends at the last complete byte and can roll back a short write.
  const handle = await open(pathOf(dir), constants.O_CREAT | constants.O_RDWR, 0o600)
  let seq = 0
  let offset: number
  let pending = Promise.resolve()
  try {
    offset = (await handle.stat()).size
    // Complete lines fit one window. The window may also contain a torn final write.
    const start = Math.max(0, offset - 2 * READ_BYTES)
    const bytes = Buffer.alloc(offset - start)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, start)
    if (bytesRead !== bytes.length) throw new Error('Incomplete transcript tail read')
    const end = bytes.subarray(0, bytesRead).lastIndexOf(10)
    if (end >= 0) {
      const prev = bytes.lastIndexOf(10, end - 1)
      if (prev < 0 && start !== 0) throw new Error('Transcript tail is unreadable')
      seq = ExecutorTranscriptEventSchema.parse(JSON.parse(bytes.toString('utf8', prev + 1, end))).seq
    }
    const complete = end < 0 ? 0 : start + end + 1
    if (end < 0 && start > 0) throw new Error('Transcript tail is unreadable')
    if (complete !== offset) await handle.truncate(complete)
    offset = complete
  } catch (error) {
    await handle.close()
    throw error
  }
  return {
    append: (drafts: TranscriptDraft[]) => {
      if (!drafts.length) return
      const at = new Date().toISOString()
      pending = pending.then(async () => {
        for (const entry of drafts.flatMap(entries)) {
          const event = ExecutorTranscriptEventSchema.parse({ seq: seq + 1, at, entry })
          const line = Buffer.from(JSON.stringify(event) + '\n')
          try {
            const { bytesWritten } = await handle.write(line, 0, line.length, offset)
            if (bytesWritten !== line.length) throw new Error('Incomplete transcript write')
          } catch (error) {
            await handle.truncate(offset)
            throw error
          }
          seq += 1
          offset += line.length
        }
        await handle.datasync()
        changed()
      }).catch(failed)
    },
    close: async () => { await pending; await handle.close() },
  }
}

export type TranscriptPosition = { seq: number; offset: number }
export const readTranscript = async (dir: string, position: TranscriptPosition) => {
  const handle = await open(pathOf(dir), 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!handle) return null
  try {
    const bytes = Buffer.alloc(READ_BYTES)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, position.offset)
    const events: ExecutorTranscriptEvent[] = []
    const positions: TranscriptPosition[] = []
    let start = 0
    while (events.length < EXECUTOR_TRANSCRIPT_PAGE_SIZE) {
      const end = bytes.subarray(0, bytesRead).indexOf(10, start)
      if (end < 0) break
      const event = ExecutorTranscriptEventSchema.parse(JSON.parse(bytes.toString('utf8', start, end)))
      if (event.seq !== position.seq + events.length + 1) throw new Error('Transcript sequence is discontinuous')
      start = end + 1
      events.push(event)
      positions.push({ seq: event.seq, offset: position.offset + start })
    }
    const size = (await handle.stat()).size
    return { events, positions, more: start > 0 && position.offset + start < size }
  } finally {
    await handle.close()
  }
}
