import { Worker } from 'node:worker_threads'
import type { T3LocalSnapshot } from '@nessie/executor-protocol'

type Sample = Pick<T3LocalSnapshot, 'rows' | 'more'> & {
  activeT3Sessions?: number; activeT3ThreadIds?: string[]; attention?: Array<[string, string]>
}
export type T3SessionRead = Sample | 'busy' | undefined

// Keep synchronous SQLite off the daemon's event loop. The program is embedded
// so the standalone runtime uses the same worker without an extra bundle entry.
const program = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const { DatabaseSync } = require('node:sqlite')
const COLORS = [
  'gray', 'red', 'orange', 'amber', 'yellow', 'lime', 'green', 'emerald',
  'teal', 'cyan', 'sky', 'blue', 'indigo', 'violet', 'purple', 'fuchsia', 'pink', 'rose',
]
const COLOR_SET = new Set(COLORS)
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const toIso = value => {
  if (typeof value !== 'string' || !value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}
const projectMonogram = name => {
  const words = String(name || '').normalize('NFKC').trim().match(/[\p{L}\p{N}]+/gu) || []
  const firstWord = words[0]
  if (!firstWord) return 'PR'
  const glyphs = Array.from(firstWord)
  const first = glyphs[0] || 'P'
  if (/^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u.test(first)) return first
  const digit = glyphs.slice(1).find(g => /\p{N}/u.test(g))
  const second = digit || (words.length > 1 ? Array.from(words[words.length - 1])[0] : glyphs[glyphs.length - 1]) || first
  return (first.toUpperCase()[0] || first) + (second.toUpperCase()[0] || second)
}
const projectColor = name => {
  const seed = String(name || '').normalize('NFKC').trim().toLowerCase() || 'project'
  let index = 0
  for (const ch of seed) index = (index * 31 + (ch.codePointAt(0) || 0)) % COLORS.length
  return COLORS[index] || 'blue'
}
const parseIcon = raw => {
  if (typeof raw !== 'string' || !raw) return null
  try {
    const icon = JSON.parse(raw)
    if (!icon || typeof icon !== 'object') return null
    if (icon.kind === 'emoji' && typeof icon.emoji === 'string' && icon.emoji.length > 0 && icon.emoji.length <= 16) {
      return { kind: 'emoji', emoji: icon.emoji }
    }
    if (icon.kind === 'monogram' && typeof icon.text === 'string' && icon.text.length > 0 && icon.text.length <= 4 && COLOR_SET.has(icon.color)) {
      return { kind: 'monogram', text: icon.text, color: icon.color }
    }
    if (icon.kind === 'lucide' && typeof icon.name === 'string' && icon.name.length > 0 && icon.name.length <= 60 && COLOR_SET.has(icon.color)) {
      return { kind: 'lucide', name: icon.name, color: icon.color }
    }
  } catch {}
  return null
}
const parseGroup = group => {
  if (!group || typeof group.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(group.id)
    || typeof group.name !== 'string' || !group.name.trim() || group.name.length > 80 || /\p{Cc}/u.test(group.name)) return null
  const { icon } = group
  let mark
  if (icon?.kind === 'emoji' && typeof icon.emoji === 'string' && icon.emoji.length > 0 && icon.emoji.length <= 32) {
    mark = { kind: 'emoji', emoji: icon.emoji }
  } else if (COLOR_SET.has(icon?.color)) {
    if (icon.kind === 'lucide' && typeof icon.name === 'string' && icon.name.length <= 64
      && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(icon.name)) mark = { kind: 'lucide', name: icon.name, color: icon.color }
    if (icon.kind === 'monogram' && typeof icon.text === 'string' && icon.text.length <= 32
      && [...graphemes.segment(icon.text)].length <= 2
      && /^[\p{L}\p{N}][\p{L}\p{N}\p{M}\u200c\u200d]*$/u.test(icon.text)) {
      mark = { kind: 'monogram', text: icon.text, color: icon.color }
    }
  }
  return { id: group.id, name: group.name.trim(), ...(mark ? { icon: mark } : {}),
    ...(mark?.color ? { color: mark.color } : {}) }
}
const read = () => {
try {
  const db = new DatabaseSync(workerData.file, { readOnly: true, allowExtension: false })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=200')
    const hasTable = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
    const tableCols = name => {
      if (!hasTable(name)) return new Set()
      return new Set(db.prepare("PRAGMA table_info(" + name + ")").all().map(c => String(c.name)))
    }
    if (workerData.writers) {
      // A pending child's parent or terminal run state is just a hint. The server must prove
      // the originating turn against its own grants before it can notify anyone. Read no bodies.
      const writersJson = JSON.stringify(workerData.writers)
      const pending = hasTable('orchestration_v2_projection_runtime_requests') ? db.prepare(
        "WITH watched AS (SELECT value AS id FROM json_each(?)) " +
        "SELECT CASE WHEN q.thread_id IN watched THEN q.thread_id ELSE " +
        "json_extract(t.payload_json, '$.lineage.parentThreadId') END AS writer, q.runtime_request_id AS id " +
        "FROM orchestration_v2_projection_runtime_requests q JOIN orchestration_v2_projection_threads t " +
        "ON t.thread_id=q.thread_id WHERE q.status='pending' AND t.archived_at IS NULL AND t.deleted_at IS NULL " +
        "AND CASE WHEN q.thread_id IN watched THEN 1 WHEN json_valid(t.payload_json) THEN " +
        "json_extract(t.payload_json, '$.lineage.relationshipToParent')='subagent' " +
        "AND json_extract(t.payload_json, '$.lineage.parentThreadId') IN watched ELSE 0 END " +
        "ORDER BY q.created_at DESC, q.runtime_request_id LIMIT 256"
      ).all(writersJson) : []
      const { createHash } = require('node:crypto')
      const attention = pending.map(row => [row.writer, createHash('sha256').update(row.id).digest('hex')])
      const rCols = tableCols('orchestration_v2_projection_runs')
      if (hasTable('orchestration_v2_projection_threads') && rCols.size > 0) {
        const runKeyCol = rCols.has('run_id') ? 'r.run_id' : 'CAST(r.ordinal AS TEXT)'
        const stopped = db.prepare(
          "WITH watched AS (SELECT value AS id FROM json_each(?)) " +
          "SELECT t.thread_id AS writer, t.archived_at AS archivedAt, t.deleted_at AS deletedAt, " +
          "(SELECT " + runKeyCol + " FROM orchestration_v2_projection_runs r WHERE r.thread_id=t.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS runKey, " +
          "(SELECT r.status FROM orchestration_v2_projection_runs r WHERE r.thread_id=t.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS runStatus " +
          "FROM orchestration_v2_projection_threads t WHERE t.thread_id IN watched " +
          "ORDER BY t.thread_id LIMIT 256"
        ).all(writersJson)
        const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'rolled_back'])
        for (const row of stopped) {
          if (row.archivedAt != null || row.deletedAt != null || terminal.has(row.runStatus)) {
            const token = JSON.stringify(['stop', row.writer, row.runKey ?? null, row.runStatus ?? null,
              row.archivedAt != null, row.deletedAt != null])
            attention.push([row.writer, createHash('sha256').update(token).digest('hex')])
          }
        }
      }
      parentPort.postMessage({ rows: [], more: false, attention })
      return
    }
    if (workerData.capacityOnly) {
      const result = db.prepare(
        "SELECT t.thread_id AS id, COUNT(*) OVER () AS count FROM orchestration_v2_projection_threads t" +
        " JOIN projection_projects p ON p.project_id = t.project_id" +
        " WHERE t.archived_at IS NULL AND t.deleted_at IS NULL AND p.archived_at IS NULL AND p.deleted_at IS NULL" +
        " AND (SELECT r.status FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id" +
        " ORDER BY r.ordinal DESC LIMIT 1) IN ('preparing', 'queued', 'starting', 'running', 'waiting')" +
        " ORDER BY t.thread_id LIMIT 257"
      ).all()
      parentPort.postMessage({ activeT3Sessions: result[0]?.count ?? 0,
        ...(result.length <= 256 ? { activeT3ThreadIds: result.map(row => row.id) } : {}), rows: [], more: false })
      return
    }
    const tCols = tableCols('orchestration_v2_projection_threads')
    const pCols = tableCols('projection_projects')
    const rCols = tableCols('orchestration_v2_projection_runs')
    const hasRequests = hasTable('orchestration_v2_projection_runtime_requests')
    const hasPrs = hasTable('projection_thread_pull_requests')
    const hasRuntime = hasTable('provider_session_runtime')
    const nowMs = Date.now()
    const col = (cols, alias, name) => (cols.has(name) ? alias + "." + name : "NULL AS " + name)
    const baseWhere = " WHERE t.deleted_at IS NULL AND p.archived_at IS NULL AND p.deleted_at IS NULL" +
      (tCols.has('payload_json')
        ? " AND (CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json,'$.lineage.parentThreadId') END) IS NULL"
        : "")
    const candidates = "SELECT t.thread_id FROM orchestration_v2_projection_threads t" +
      " JOIN projection_projects p ON p.project_id=t.project_id" + baseWhere +
      (workerData.threadId ? " AND t.thread_id = ?" : "")
    const sql =
      "WITH open AS MATERIALIZED (" + candidates + " AND t.archived_at IS NULL" +
      " ORDER BY t.updated_at DESC, t.thread_id DESC LIMIT 1001)," +
      " archived AS MATERIALIZED (" + candidates + " AND t.archived_at IS NOT NULL" +
      " ORDER BY t.archived_at DESC, t.thread_id DESC LIMIT 101)," +
      " recent AS MATERIALIZED (" +
      " SELECT t.thread_id, substr(t.title,1,240) AS title, t.updated_at, t.archived_at," +
      "   " + col(tCols, 't', 'created_at') + "," +
      "   " + col(tCols, 't', 'default_provider') + "," +
      "   " + col(tCols, 't', 'provider_instance_id') + "," +
      "   " + col(tCols, 't', 'payload_json') + "," +
      "   " + (pCols.has('title') ? "substr(p.title,1,120) AS project_title," : "NULL AS project_title,") +
      "   " + col(pCols, 'p', 'workspace_root') + "," +
      "   " + col(pCols, 'p', 'project_icon_json') +
      " FROM (SELECT thread_id FROM open UNION ALL SELECT thread_id FROM archived) ids" +
      " JOIN orchestration_v2_projection_threads t ON t.thread_id=ids.thread_id" +
      " JOIN projection_projects p ON p.project_id=t.project_id)" +
      " SELECT t.thread_id AS id, t.title, t.updated_at AS updatedAt, t.created_at AS createdAt, t.archived_at AS archivedAt," +
      "   t.default_provider AS defaultProvider, t.provider_instance_id AS providerInstanceId, t.payload_json AS payloadJson," +
      "   t.project_title AS projectTitle, t.workspace_root AS workspaceRoot, t.project_icon_json AS projectIconJson," +
      "   (SELECT r.status FROM orchestration_v2_projection_runs r WHERE r.thread_id=t.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS runStatus," +
      (rCols.has('requested_at')
        ? " (SELECT r.requested_at FROM orchestration_v2_projection_runs r WHERE r.thread_id=t.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS runRequestedAt,"
        : " NULL AS runRequestedAt,") +
      (rCols.has('completed_at')
        ? " (SELECT r.completed_at FROM orchestration_v2_projection_runs r WHERE r.thread_id=t.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS runCompletedAt,"
        : " NULL AS runCompletedAt,") +
      (rCols.has('provider')
        ? " (SELECT r.provider FROM orchestration_v2_projection_runs r WHERE r.thread_id=t.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS runProvider,"
        : " NULL AS runProvider,") +
      (hasRequests
        ? " (SELECT q.kind FROM orchestration_v2_projection_runtime_requests q WHERE q.thread_id=t.thread_id AND q.status='pending' ORDER BY CASE q.kind WHEN 'approval' THEN 0 ELSE 1 END, q.created_at ASC LIMIT 1) AS pendingKind,"
        : " NULL AS pendingKind,") +
      (hasRuntime
        ? " (SELECT ps.status FROM provider_session_runtime ps WHERE ps.thread_id=t.thread_id LIMIT 1) AS runtimeStatus,"
        : " NULL AS runtimeStatus,") +
      (hasPrs
        ? " (SELECT COUNT(*) FROM projection_thread_pull_requests pr WHERE pr.thread_id=t.thread_id) AS prCount,"
        : " 0 AS prCount,") +
      "   1 AS ok" +
      " FROM recent t ORDER BY t.archived_at IS NOT NULL ASC, t.archived_at DESC, t.updated_at DESC, t.thread_id DESC"
    const threads = db.prepare(sql)
    const rows = []
    let bytes = 0
    let more = false
    let archivedCount = 0
    for (const item of threads.iterate(...(workerData.threadId ? [workerData.threadId, workerData.threadId] : []))) {
      let payload = {}
      try { payload = JSON.parse(String(item.payloadJson || '{}')) } catch {}
      const updatedAt = toIso(item.updatedAt) || new Date().toISOString()
      const runStatus = item.runStatus ? String(item.runStatus) : null
      const runtimeStatus = item.runtimeStatus ? String(item.runtimeStatus) : null
      const pendingKind = item.pendingKind ? String(item.pendingKind) : null
      const runRequestedAt = toIso(item.runRequestedAt)
      const runCompletedAt = toIso(item.runCompletedAt)
      const lastVisitedAt = toIso(payload.lastVisitedAt)
      const settledAt = toIso(payload.settledAt)
      const pinnedAt = toIso(payload.pinnedAt)
      const snoozedUntil = toIso(payload.snoozedUntil)
      const isSnoozed = snoozedUntil !== null && Date.parse(snoozedUntil) > nowMs
      const isSettled = payload.settledOverride === 'settled'
      const archivedAt = toIso(item.archivedAt)
      const group = parseGroup(payload.group)
      if (item.archivedAt !== null && (!archivedAt || ++archivedCount > 100)) {
        more = true
        continue
      }
      const isRunning = runStatus === 'running' || runStatus === 'queued' || runStatus === 'starting' || runtimeStatus === 'running'
      let status = 'ready'
      if (pendingKind === 'approval') status = 'approval'
      else if (pendingKind === 'user_input') status = 'input'
      else if (runtimeStatus === 'preparing') status = 'preparing'
      else if (isRunning) status = 'working'
      else if (runtimeStatus === 'idle' || runStatus === 'waiting') status = 'waiting'
      else if (runStatus === 'failed' || runtimeStatus === 'failed') {
        const unseenFail = !lastVisitedAt || (runCompletedAt && Date.parse(runCompletedAt) > Date.parse(lastVisitedAt))
        status = unseenFail ? 'failed' : 'ready'
      } else if (runCompletedAt && runStatus !== 'interrupted' && runStatus !== 'cancelled' && lastVisitedAt && Date.parse(runCompletedAt) > Date.parse(lastVisitedAt)) {
        status = 'done'
      }
      const section = archivedAt ? 'archived' : isSnoozed ? 'snoozed' : isSettled ? 'settled' : pinnedAt ? 'pinned'
        : (status === 'working' || status === 'preparing' || status === 'waiting') ? 'working' : 'active'
      const activityCandidates = [toIso(payload.latestUserMessageAt), runRequestedAt, runCompletedAt, updatedAt].filter(Boolean)
      let activityAt = updatedAt
      for (const c of activityCandidates) if (Date.parse(c) > Date.parse(activityAt)) activityAt = c
      if (section === 'settled' && settledAt) activityAt = settledAt
      const projectTitle = String(item.projectTitle || '').slice(0, 120)
      const wsRoot = String(item.workspaceRoot || '').toLowerCase()
      const isScratch = wsRoot.endsWith('/scratch') || wsRoot.endsWith('\\scratch') || projectTitle.toLowerCase() === 'scratch'
      const icon = parseIcon(item.projectIconJson)
      const monogram = icon && icon.kind === 'monogram' ? icon.text : projectMonogram(projectTitle)
      const color = icon && (icon.kind === 'monogram' || icon.kind === 'lucide') ? icon.color : projectColor(projectTitle)
      const providerRaw = String(payload.providerInstanceId || item.providerInstanceId || item.runProvider || item.defaultProvider || '').slice(0, 60)
      const modelRaw = payload.modelSelection && typeof payload.modelSelection.model === 'string'
        ? payload.modelSelection.model.slice(0, 120) : ''
      const branchRaw = typeof payload.branch === 'string'
        ? payload.branch.slice(0, 160)
        : (payload.git && typeof payload.git.branch === 'string' ? payload.git.branch.slice(0, 160) : '')
      const prArrayCount = Array.isArray(payload.pullRequests) ? payload.pullRequests.length : 0
      const prCount = Math.max(Number(item.prCount || 0), prArrayCount)
      const row = {
        id: String(item.id),
        title: String(item.title ?? '').slice(0, 280),
        updatedAt,
        running: !archivedAt && isRunning,
        settled: isSettled, archived: Boolean(archivedAt), pinned: Boolean(pinnedAt), snoozed: isSnoozed,
        ...(archivedAt ? { archivedAt } : {}),
        ...(group ? { group } : {}),
        section,
        status,
        ...(isRunning && runRequestedAt ? { workingStartedAt: runRequestedAt } : {}),
        activityAt,
        ...(typeof payload.activeOrderKey === 'string' ? { activeOrderKey: payload.activeOrderKey.slice(0, 120) } : {}),
        ...(pinnedAt ? { pinnedAt } : {}),
        ...(snoozedUntil ? { snoozedUntil } : {}),
        ...(settledAt ? { settledAt } : {}),
        ...(projectTitle ? { projectTitle, projectMonogram: monogram, projectColor: color } : {}),
        ...(icon ? { projectIcon: icon } : {}),
        ...(isScratch ? { isScratch: true } : {}),
        ...(providerRaw ? { provider: providerRaw } : {}),
        ...(modelRaw ? { model: modelRaw } : {}),
        ...(branchRaw ? { branch: branchRaw } : {}),
        ...(prCount > 0 ? { pullRequestCount: Math.min(prCount, 999) } : {}),
      }
      bytes += Buffer.byteLength(JSON.stringify(row))
      if (rows.length >= 1000 || bytes > 512 * 1024) { more = true; break }
      rows.push(row)
    }
    parentPort.postMessage({ rows, more, observedAt: new Date(nowMs).toISOString(), supportsArchive: true })
  } finally { db.close() }
} catch (error) {
  const primary = error.errcode & 0xff
  parentPort.postMessage(primary === 5 || primary === 6 ? 'busy' : undefined)
}
}
read()
`

export const readT3SessionDatabase = async (file: string, capacityOnly = false,
  threadId?: string, writers?: string[]): Promise<T3SessionRead> => {
  const worker = new Worker(program, { eval: true, execArgv: [],
    workerData: { file, capacityOnly, threadId, writers } })
  const result = await new Promise<T3SessionRead>(resolve => {
    const done = (sample: T3SessionRead) => { clearTimeout(timeout); resolve(sample) }
    const timeout = setTimeout(() => done('busy'), 5000)
    worker.once('message', done)
    worker.once('error', () => done(undefined))
    worker.once('exit', () => done(undefined))
  })
  await worker.terminate()
  return result
}
