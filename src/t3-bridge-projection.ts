import { z } from 'zod'

// Only send the timeline and the fields the session controls need. In particular
// never forward the server configuration, native request refs or auth state.
const row = z.object({
  sourceThreadId: z.string(), sourceItemId: z.string(), visibility: z.string(),
  position: z.number(), item: z.record(z.string(), z.unknown()),
})
const maybeText = z.string().nullish()
const modelSelection = z.object({
  instanceId: maybeText, model: z.string(),
  options: z.array(z.object({ id: z.string(), value: z.union([z.string(), z.boolean()]) })).optional().catch(undefined),
}).nullish()
const projection = z.object({
  thread: z.object({
    id: z.string(), title: z.string(), projectId: maybeText, branch: maybeText, worktreePath: maybeText,
    providerInstanceId: maybeText, modelSelection,
    runtimeMode: maybeText, interactionMode: maybeText,
  }),
  runs: z.array(z.object({
    id: z.string(), ordinal: z.number(), status: z.string(), requestedAt: maybeText, startedAt: maybeText,
    completedAt: maybeText, providerInstanceId: maybeText, modelSelection,
  })),
  runtimeRequests: z.array(z.object({ id: z.string(), kind: z.string(), status: z.string() })),
  visibleTurnItems: z.array(row),
  turnItems: z.array(z.record(z.string(), z.unknown())),
  messages: z.array(z.object({ id: z.string(), text: z.string() })),
  checkpoints: z.array(z.object({
    id: z.string(), files: z.array(z.unknown()), status: z.string(),
    runId: maybeText, appRunOrdinal: z.number().nullish(),
  })),
  subagents: z.array(z.record(z.string(), z.unknown())).default([]),
})
const bounded = z.object({
  historyCursor: maybeText, hasMoreHistory: z.boolean(), snapshotSequence: z.number(), projection,
})

export function projectBridgeSnapshot(raw: unknown, threadId: string) {
  const { projection: data, ...meta } = bounded.parse(raw)
  if (data.thread.id !== threadId) throw new Error('T3 returned a different session.')
  const { thread, runs, runtimeRequests, messages, checkpoints, subagents } = data
  const bodies = new Map(messages.map(message => [message.id, message.text]))
  const files = new Map(checkpoints.map(checkpoint => [checkpoint.id, checkpoint.files]))
  const children = new Map(subagents.map(child => [child.id, child]))
  const visibleTurnItems = data.visibleTurnItems
  const shown = new Set(visibleTurnItems.map(entry => entry.sourceItemId))
  const pending = new Set(runtimeRequests.filter(req => req.status === 'pending').map(req => req.id))
  for (const item of data.turnItems) {
    if ((item.type !== 'approval_request' && item.type !== 'user_input_request')
      || typeof item.id !== 'string' || shown.has(item.id)
      || typeof item.requestId !== 'string' || !pending.has(item.requestId)) continue
    visibleTurnItems.push({ sourceItemId: item.id, sourceThreadId: threadId,
      item, position: visibleTurnItems.length, visibility: 'local' })
  }
  for (const entry of visibleTurnItems) {
    if (entry.sourceThreadId !== threadId) continue
    const { item } = entry
    if (item.textOmitted && typeof item.messageId === 'string' && bodies.has(item.messageId)) {
      item.text = bodies.get(item.messageId)
      delete item.textOmitted
    }
    if (item.filesOmitted && typeof item.checkpointId === 'string' && files.has(item.checkpointId)) {
      item.files = files.get(item.checkpointId)
      delete item.filesOmitted
    }
    const child = children.get(item.subagentId)
    for (const field of ['prompt', 'result']) {
      if (!item[field + 'Omitted'] || typeof child?.[field] !== 'string') continue
      item[field] = child[field]
      delete item[field + 'Omitted']
    }
  }
  // T3 can save a ready checkpoint for a stopped or failed run, but its
  // full-thread diff endpoint only accepts checkpoints from completed runs.
  const completed = new Set(runs.filter(run => run.status === 'completed').map(run => run.id))
  const toTurnCount = checkpoints.reduce((latest, checkpoint) =>
    checkpoint.status === 'ready' && checkpoint.runId && completed.has(checkpoint.runId)
      ? Math.max(latest, checkpoint.appRunOrdinal ?? 0) : latest, 0)
  return { ...meta, projection: { thread, runs, runtimeRequests, visibleTurnItems }, toTurnCount }
}
