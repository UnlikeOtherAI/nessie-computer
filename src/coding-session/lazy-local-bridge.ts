import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { dirname } from 'node:path'

import {
  EXECUTOR_CODING_SESSION_REPORT_MAXIMUM,
  ExecutorCodingModelCatalogSchema,
  ExecutorCodingSessionSummarySchema,
  ExecutorSessionInventoryPageSchema,
  type ExecutorCodingModelCatalog,
  type ExecutorCodingSessionSummary,
  type ExecutorSessionInventoryPage,
} from '@nessie/executor-protocol'

import { ExistingSessions } from '../existing-session/manager.js'
import { createExistingProjection } from '../existing-session/projection.js'
import { buildExecutorMcpCatalog } from '../mcp-session-catalog.js'
import type { ExecutorMcpProbeOutcome } from '../mcp-session-manager.js'
import { rewriteCodingAnswer } from './bridge-server.js'
import { codingBridgeTools } from './bridge-tools.js'
import { hasIsolatedRoots, loadCodingSessionsConfig, type LoadedCodingSessionsConfig } from './config.js'
import { createCodingModelCatalog } from './model-catalog.js'
import { resolveCodingRoots, type CodingRootSet } from './roots.js'
import { codingSessionPaths, readJsonPatiently } from './session-files.js'
import { openFirst, reportCodingSessions } from './session-report.js'
import { listSessionMetas } from './session-requests.js'
import { deriveCodingStatus } from './status.js'
import type { CodingSessionState } from './types.js'

const CODING_BRIDGE_SERVER_VERSION = '1.0.0'

/** Matches `callCodingBridgeTool`'s JSON-RPC boundary: rewrites host paths and drops `undefined` keys. */
const toWireValue = (value: unknown, rewriter: CodingRootSet['rewriter']): unknown => (
  JSON.parse(JSON.stringify(rewriteCodingAnswer(value, rewriter))) as unknown
)

type CachedState = {
  stamp: string
  loaded: LoadedCodingSessionsConfig
  rootSet: CodingRootSet
  modelCatalog: ReturnType<typeof createCodingModelCatalog>
  existing?: ExistingSessions
  project: ReturnType<typeof createExistingProjection>
}

export type LazyLocalCodingBridge = {
  probe: () => Promise<ExecutorMcpProbeOutcome | undefined>
  report: () => Promise<ExecutorCodingSessionSummary[] | undefined>
  inventory: (cursor?: string) => Promise<ExecutorSessionInventoryPage | undefined>
  modelCatalog: () => Promise<ExecutorCodingModelCatalog | undefined>
  refreshExisting: () => Promise<boolean>
  hasOpenManagedSessions: () => Promise<boolean>
  close: () => Promise<void>
}

const configStamp = async (configPath: string): Promise<string | undefined> => {
  const info = await lstat(configPath).catch(() => undefined)
  if (!info?.isFile() || info.isSymbolicLink()) return undefined
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`
}

/**
 * In-process read/idle handler for the trusted built-in `coding-sessions` bridge.
 *
 * Keeps `serve-coding-session-mcp` unspawned while the computer is idle: probes,
 * heartbeat session summaries, model catalog reads, inventory pages and empty
 * teardown checks all run directly against the reviewed config and on-disk state.
 * Any real coding tool call still spawns the bridge process on demand.
 */
export const createLazyLocalCodingBridge = (
  serverName: string,
  configPath: string,
  reviewedDigest: string | undefined,
): LazyLocalCodingBridge => {
  let cached: CachedState | undefined
  let loading: Promise<CachedState | undefined> | undefined
  let inventory: { id: string; observedAt: string; complete: boolean; sessions: Record<string, unknown>[] } | undefined

  const loadState = async (): Promise<CachedState | undefined> => {
    const stamp = await configStamp(configPath)
    if (!stamp) return undefined
    if (cached && cached.stamp === stamp) return cached
    if (loading) return loading
    loading = (async () => {
      try {
        const loaded = await loadCodingSessionsConfig(configPath)
        const reviewed = !reviewedDigest || loaded.digest === reviewedDigest
        const rootSet = await resolveCodingRoots(
          reviewed ? loaded : { ...loaded, config: { ...loaded.config, roots: [] } },
        )
        const previous = cached
        const existing = hasIsolatedRoots(loaded.config)
          ? undefined
          : (previous?.existing ?? new ExistingSessions(dirname(loaded.configPath)))
        if (hasIsolatedRoots(loaded.config) && previous?.existing) {
          await previous.existing.close().catch(() => undefined)
        }
        cached = {
          stamp,
          loaded,
          rootSet,
          modelCatalog: createCodingModelCatalog(loaded),
          existing,
          project: createExistingProjection(rootSet.rewriter),
        }
        return cached
      } catch {
        return undefined
      }
    })().finally(() => { loading = undefined })
    return loading
  }

  return {
    probe: async () => {
      const state = await loadState()
      if (!state) return undefined
      const catalog = buildExecutorMcpCatalog(
        serverName,
        CODING_BRIDGE_SERVER_VERSION,
        codingBridgeTools(state.loaded),
      )
      return {
        available: true,
        catalogDigest: catalog.digest,
        serverVersion: CODING_BRIDGE_SERVER_VERSION,
        toolCount: catalog.content.tools.length,
      }
    },
    report: async () => {
      const state = await loadState()
      if (!state) return undefined
      const managed = await reportCodingSessions(state.loaded.stateDir, state.rootSet.rewriter, false)
      const native = state.existing ? state.project(await state.existing.inventory()) : []
      const combined = toWireValue(
        state.existing ? openFirst([...managed, ...native]) : managed,
        state.rootSet.rewriter,
      )
      if (!Array.isArray(combined)) return undefined
      return combined.flatMap((entry) => {
        const parsed = ExecutorCodingSessionSummarySchema.safeParse(entry)
        return parsed.success ? [parsed.data] : []
      }).slice(0, EXECUTOR_CODING_SESSION_REPORT_MAXIMUM)
    },
    inventory: async (cursorInput) => {
      const state = await loadState()
      if (!state) return undefined
      const cursor = typeof cursorInput === 'string' ? /^([a-f0-9-]{36}):(\d+)$/u.exec(cursorInput) : null
      if (!cursor || !inventory || cursor[1] !== inventory.id) {
        const managed = await reportCodingSessions(state.loaded.stateDir, state.rootSet.rewriter, true)
        const native = state.existing ? state.project(await state.existing.inventory()) : []
        inventory = {
          id: randomUUID(),
          observedAt: new Date().toISOString(),
          complete: state.existing?.inventoryIsComplete() ?? true,
          sessions: openFirst([...managed, ...native], 5000),
        }
      }
      const offset = cursor?.[1] === inventory.id ? Math.min(5000, Number(cursor[2])) : 0
      const sessions = inventory.sessions.slice(offset, offset + 32)
      const end = offset + sessions.length >= inventory.sessions.length
      const complete = end && inventory.complete
      const page = toWireValue({
        sessions,
        inventory: { id: inventory.id, observedAt: inventory.observedAt, complete },
        nextCursor: end ? null : `${inventory.id}:${offset + sessions.length}`,
      }, state.rootSet.rewriter)
      const parsed = ExecutorSessionInventoryPageSchema.safeParse(page)
      return parsed.success ? parsed.data : undefined
    },
    modelCatalog: async () => {
      const state = await loadState()
      if (!state) return undefined
      if (reviewedDigest && state.loaded.digest !== reviewedDigest) return undefined
      if (state.loaded.config.roots.some((root) => root.isolationId)) return undefined
      const raw = await state.modelCatalog()
      const wire = toWireValue(raw, state.rootSet.rewriter)
      return ExecutorCodingModelCatalogSchema.safeParse(wire).data
    },
    refreshExisting: async () => {
      const state = await loadState()
      if (!state?.existing) return false
      return await state.existing.refreshStatuses().catch(() => false)
    },
    hasOpenManagedSessions: async () => {
      const state = await loadState()
      if (!state) return true
      const metas = await listSessionMetas(state.loaded.stateDir)
      for (const session of metas) {
        const paths = codingSessionPaths(state.loaded.stateDir, session.sessionId)
        const derived = await deriveCodingStatus(paths, await readJsonPatiently<CodingSessionState>(paths.state))
        if (derived.status !== 'closed') return true
      }
      return false
    },
    close: async () => {
      await cached?.existing?.close().catch(() => undefined)
      cached = undefined
      inventory = undefined
    },
  }
}
