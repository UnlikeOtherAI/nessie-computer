import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { renameWithRetry } from './file-rename.js'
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

type Receipt = z.infer<typeof threadReceipt>
type Observation = { executedModel: string; effort: string }

async function writeReceipt(path: string, intent: string, receipt: () => Receipt & { branch: string }) {
  const staging = path + '.' + randomUUID()
  const file = await open(staging, 'wx', 0o600)
  try {
    let confirmed: ReturnType<typeof receipt>
    try {
      confirmed = receipt()
      await file.writeFile(JSON.stringify({ intent, receipt: confirmed }))
      await file.sync()
    } finally { await file.close() }
    await renameWithRetry(staging, path)
    return confirmed
  } catch (error) {
    await unlink(staging).catch(() => undefined)
    throw error
  }
}

export async function launchT3Once(input: {
  key: string; intent: string; projectId: string; title: string; call: ReadTool; directory?: string;
  reconcileOnly?: boolean; launch: (branch: string) => Promise<unknown>
  observe?: (receipt: Receipt) => Promise<Observation>; keepRead?: (work: Promise<unknown>) => void
}) {
  const directory = input.directory ?? join(t3DataDir(), 'nessie-launches')
  const path = join(directory, input.key + '.json')
  const recoveredPath = path + '.recovered'
  const branch = 'nessie/' + input.key.slice(0, 32)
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
    const hasRecovery = await ownedFile(recoveredPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false
      throw error
    })
    if (hasRecovery) {
      const recovered = stored.safeParse(JSON.parse(await readFile(recoveredPath, 'utf8'))).data
      if (recovered?.intent === input.intent && recovered.receipt) return recovered.receipt
    }
  }
  let receipt: Receipt | undefined
  if (claimed) {
    receipt = threadReceipt.safeParse(await input.launch(branch)).data
  } else {
    const result = listed.safeParse(await input.call('t3_thread_list', { projectId: input.projectId, limit: 100 }))
    // Sessions can share a title. The branch was made for this launch key alone.
    for (const { threadId } of result.data?.threads.filter(thread => thread.title === input.title) ?? []) {
      const found = read.safeParse(await input.call('t3_thread_read', { threadId, view: 'activity', limit: 1 })).data?.thread
      if (found?.threadId !== threadId || found.projectId !== input.projectId || found.branch !== branch) continue
      // The thread and its worktree are proven. Its latest run may be a later turn.
      receipt = { threadId, projectId: found.projectId, worktreePath: found.worktreePath, runId: null }
      break
    }
  }
  if (!receipt || receipt.projectId && receipt.projectId !== input.projectId) throw unconfirmed()
  const original = receipt
  // Recovery has no original run ID. Its separate fallback cannot overwrite the launch receipt.
  if (!claimed) return writeReceipt(recoveredPath, input.intent, () => ({ ...original, branch }))
  let observed: Observation | undefined
  const observation = original.runId && input.observe?.(original).then(value => { observed = value }, () => undefined)
  const withEvidence = () => ({ ...original, branch,
    executedModel: original.executedModel ?? (observed?.executedModel !== 'unknown' ? observed?.executedModel : undefined),
    executedEffort: original.executedEffort ?? (observed?.effort !== 'unknown' ? observed?.effort : undefined),
  })
  if (observation) input.keepRead?.(observation)
  const confirmed = await writeReceipt(path, input.intent, withEvidence)
  if (observation) void observation.then(async () => {
    const updated = withEvidence()
    if (updated.executedModel !== confirmed.executedModel || updated.executedEffort !== confirmed.executedEffort) {
      await writeReceipt(path, input.intent, () => updated)
    }
  }).catch(() => undefined)
  return confirmed
}
