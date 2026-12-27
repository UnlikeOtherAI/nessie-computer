import { watch, type FSWatcher } from 'node:fs'
import { basename, dirname } from 'node:path'
import { T3TicketWatchSchema, type T3TicketWatch } from '@nessie/executor-protocol'
import { localTerminalCommandRefusal, type LocalCommandPolicy } from './command-policy.js'
import type { LocalMcpPolicy } from './mcp-policy.js'
import { t3AppAllowed } from './t3-connect-heartbeat.js'
import { verifiedT3Runtime } from './t3-local-sessions.js'
import { readT3SessionDatabase } from './t3-session-reader.js'

export type TicketWatchHeartbeat = { report?: T3TicketWatch; accepted(request?: unknown): void }

type Source = () => Promise<{ environmentId: string; file: string } | undefined>
type Read = (file: string, writers: string[]) => Promise<Array<[string, string]> | undefined>
const readPending: Read = async (file, writers) => {
  const result = await readT3SessionDatabase(file, false, undefined, writers)
  return result && result !== 'busy' ? result.attention : undefined
}

// Wake the signed heartbeat only on arrival. Its reply renews the short watch,
// independently of the owner's optional personal session list. A file event or
// even a matching local row never grants a permission or answers a question.
export function createTicketWatch(wake: () => void, source: Source = verifiedT3Runtime, read: Read = readPending) {
  let epoch: string | undefined
  let generation = 0
  let granted = () => false
  let scope: T3TicketWatch | undefined
  let feed: FSWatcher | undefined
  let file: string | undefined
  let expiry: NodeJS.Timeout | undefined
  let timer: NodeJS.Timeout | undefined
  let reading = false
  let again = false
  let seen = new Set<string>()
  let ready: T3TicketWatch | undefined
  let until = 0
  const stop = () => {
    generation++
    feed?.close()
    clearTimeout(timer)
    clearTimeout(expiry)
    scope = undefined
    file = undefined
    ready = undefined
    feed = undefined
    timer = undefined
    expiry = undefined
    reading = false
    again = false
    seen.clear()
  }
  const current = (cycle: number) => {
    if (cycle !== generation) return false
    if (Date.now() < until && granted()) return true
    stop()
    return false
  }
  const schedule = (cycle: number) => {
    if (!current(cycle) || timer) return
    if (reading) { again = true; return }
    timer = setTimeout(() => {
      timer = undefined
      void sample(cycle)
    }, 500)
    timer.unref()
  }
  const sample = async (cycle: number) => {
    if (!scope || !current(cycle)) return
    const request = scope
    reading = true
    try {
      const runtime = await source()
      if (!current(cycle)) return
      if (runtime?.environmentId !== request.environmentId) { stop(); return }
      if (!feed || file !== runtime.file) {
        feed?.close()
        const base = basename(runtime.file)
        file = runtime.file
        // Subscribe before the read, including WAL commits and atomic replacements.
        feed = watch(dirname(file), { persistent: false }, (_, name) => {
          if (!name || name === base || name === base + '-wal') schedule(cycle)
        })
        feed.on('error', () => { if (current(cycle)) stop() })
      }
      const pending = await read(runtime.file, request.threadIds)
      if (!current(cycle) || !pending) return
      const next = new Set<string>()
      const changed = new Set<string>()
      for (const [parent, digest] of pending) {
        if (!request.threadIds.includes(parent)) continue
        const key = parent + '/' + digest
        next.add(key)
        if (!seen.has(key)) changed.add(parent)
      }
      seen = next
      if (changed.size) {
        // A second arrival for the same parent still needs a new receipt object.
        // An in-flight heartbeat acknowledges only the object it captured.
        for (const parent of ready?.threadIds ?? []) changed.add(parent)
        ready = { environmentId: request.environmentId, threadIds: [...changed] }
        wake()
      }
    } catch {
      // The remote checker also runs without this observer.
      if (current(cycle)) stop()
    } finally {
      if (current(cycle)) {
        reading = false
        if (again) { again = false; schedule(cycle) }
      }
    }
  }
  const heartbeat = (connectionEpoch: string | undefined, paused: boolean, apps: LocalMcpPolicy,
    rules: LocalCommandPolicy, named: readonly string[] = [], live = () => true): TicketWatchHeartbeat | undefined => {
    if (connectionEpoch !== epoch || scope && (!granted() || Date.now() >= until)) {
      stop()
      epoch = connectionEpoch
    }
    if (!epoch || paused || !live() || !t3AppAllowed(apps, named)
      || process.platform === 'win32' && process.env.NESSIE_EXECUTOR_SUPERVISOR === 'service'
      || localTerminalCommandRefusal(rules, ['t3', 'thread', 'list', '--json'])) {
      stop()
      return undefined
    }
    const cycle = generation
    const report = ready
    return {
      // Compatibility retries re-read this before signing. A newer connection
      // cannot lend its grant to an old observation, even under the same epoch.
      get report() {
        if (!report || !live() || !current(cycle)) return undefined
        return report
      },
      accepted(raw) {
        if (cycle !== generation) return
        if (!live()) { stop(); return }
        if (ready === report) ready = undefined
        const parsed = T3TicketWatchSchema.safeParse(raw)
        if (!parsed.success) { stop(); return }
        const next = parsed.data
        if (JSON.stringify(next) !== JSON.stringify(scope)) {
          stop()
          scope = next
        }
        granted = live
        clearTimeout(expiry)
        until = Date.now() + 45_000
        expiry = setTimeout(stop, 45_000)
        expiry.unref()
        schedule(generation)
      },
    }
  }
  return { heartbeat, stop }
}
