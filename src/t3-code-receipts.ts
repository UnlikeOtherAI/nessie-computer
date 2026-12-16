import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { ownedFile, t3DataDir } from './t3-connect-discovery.js'
import type { ReadTool } from './t3-code-catalog.js'

export const receiptHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

const identifier = z.string().min(1).max(200)
const threadReceipt = z.object({ threadId: identifier, projectId: identifier.optional(), runId: identifier.nullish(),
  worktreePath: z.string().min(1).max(4096).nullish(),
  executedModel: identifier.nullish(), executedEffort: identifier.nullish() })
const stored = z.object({ intent: z.string(), receipt: threadReceipt.extend({ branch: identifier }).optional() })
const listed = z.object({ threads: z.array(z.object({ threadId: identifier, title: z.string() })).max(100) })
const read = z.object({ thread: z.object({ threadId: identifier, projectId: identifier,
  branch: identifier, worktreePath: z.string().min(1),
}) })

export class T3ReceiptError extends Error {
  constructor(readonly code: 't3_launch_unconfirmed' | 't3_launch_key_conflict', message: string) { super(message) }
}
const unconfirmed = () => new T3ReceiptError('t3_launch_unconfirmed',
  'T3 Code did not confirm this launch. Retry with the original key to reconcile it.')

export async function launchT3Once(input: {
  key: string; intent: string; projectId: string; call: ReadTool; directory?: string;
  reconcileOnly?: boolean; launch: (branch: string, marker: string) => Promise<unknown>
}) {
  const directory = input.directory ?? join(t3DataDir(), 'nessie-launches')
  const path = join(directory, input.key + '.json')
  const branch = 'nessie/' + input.key.slice(0, 32)
  const marker = '[Nessie ' + input.key + ']'
  await mkdir(directory, { mode: 0o700, recursive: true })
  const info = await lstat(directory)
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
    throw unconfirmed()
  }
  let claimed = false
  if (!input.reconcileOnly) try {
    const file = await open(path, 'wx', 0o600)
    try {
      await file.writeFile(JSON.stringify({ intent: input.intent }))
      await file.sync()
      claimed = true
    } finally { await file.close() }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw unconfirmed()
  }
  if (!claimed) {
    if (!await ownedFile(path)) throw unconfirmed()
    const row = stored.safeParse(JSON.parse(await readFile(path, 'utf8')))
    if (!row.success) throw unconfirmed()
    if (row.data.intent !== input.intent) {
      throw new T3ReceiptError('t3_launch_key_conflict', 'This launch key belongs to a different T3 request.')
    }
    if (row.data.receipt) return row.data.receipt
  }
  let receipt
  if (claimed) {
    receipt = threadReceipt.safeParse(await input.launch(branch, marker)).data
  } else {
    const result = listed.safeParse(await input.call('t3_thread_list', { projectId: input.projectId, limit: 100 }))
    const matches = result.data?.threads.filter(thread => thread.title.endsWith(marker)) ?? []
    if (matches.length !== 1) throw unconfirmed()
    const id = matches[0]!.threadId
    const found = read.safeParse(await input.call('t3_thread_read', { threadId: id, view: 'activity', limit: 1 })).data?.thread
    if (found?.threadId === id && found.projectId === input.projectId && found.branch === branch) {
      // The thread and its worktree are proven. Its latest run may be a later turn.
      receipt = { threadId: id, projectId: found.projectId, worktreePath: found.worktreePath, runId: null }
    }
  }
  if (!receipt || receipt.projectId && receipt.projectId !== input.projectId) throw unconfirmed()
  const staging = path + '.' + randomUUID()
  const confirmed = { ...receipt, branch }
  await writeFile(staging, JSON.stringify({ intent: input.intent, receipt: confirmed }),
    { flag: 'wx', mode: 0o600, flush: true })
  await rename(staging, path)
  return confirmed
}
