import { request as httpRequest } from 'node:http'
import { dirname } from 'node:path'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { z } from 'zod'
import type {
  T3LocalBridgeOperation,
  T3LocalBridgeReply,
  T3LocalBridgeRequest,
} from '@nessie/executor-protocol'
import { locateT3Cli } from './local-app-discovery.js'
import { resolveT3CliLaunch, runT3Launch } from './t3-code-cli.js'
import { t3DataDir } from './t3-connect-discovery.js'
import { verifiedT3Runtime } from './t3-local-sessions.js'
import { projectBridgeCatalogue, type T3BridgeCatalogue } from './t3-bridge-catalogue.js'
import { projectBridgeSnapshot } from './t3-bridge-projection.js'
import { createUsageHistory } from './t3-usage-history.js'
import { projectThreadUsageDetail, type ProjectedThreadUsage } from './t3-thread-usage.js'
import { localT3Json, LocalT3HttpError, readT3Descriptor } from './t3-code-loopback.js'
import type { LocalCommandPolicy } from './command-policy.js'
import { mayOrganizeT3, t3OwnerRevokeArgs } from './t3-code-owner-client.js'

const compress = promisify(gzip)
const HTTP_TIMEOUT_MS = 15_000
const SNAPSHOT_TIMEOUT_MS = 30_000
const CLI_TIMEOUT_MS = 10_000
const MAX_HTTP_BYTES = 8 * 1024 * 1024
const MAX_WS_BYTES = 4 * 1024 * 1024
const MAX_GZIP_B64_CHARS = 2_000_000
const TOKEN_TTL_MS = 5 * 60_000
const TOKEN_RENEW_BUFFER_MS = 30_000
const CONFIG_CACHE_MS = 30_000
const BRIDGE_SUBJECT = 'nessie-computer-t3-bridge'
const BRIDGE_SCOPES = [
  'orchestration:read',
  'orchestration:operate',
  'filesystem:read',
] as const

// Favourites live in T3's settings. The key for them opens nothing else, and only while one is saved.
const FAVORITE_SCOPES = ['settings:write'] as const

const issueArgs = (directory: string, scopes: readonly string[] = BRIDGE_SCOPES, ttl = '5m') => [
  'auth', 'session', 'issue',
  '--base-dir', dirname(directory),
  '--subject', BRIDGE_SUBJECT,
  ...scopes.flatMap(scope => ['--scope', scope]),
  '--ttl', ttl,
  '--label', 'Nessie Computer local T3 session',
  '--json',
]

const grantFor = (scopes: readonly string[]) => z.object({
  subject: z.literal(BRIDGE_SUBJECT),
  method: z.literal('bearer-access-token'),
  scopes: z.array(z.string()).length(scopes.length).refine(granted => scopes.every(scope => granted.includes(scope))),
  token: z.string().min(1).max(4096),
  sessionId: z.string().min(1).max(200),
})
const TicketSchema = z.object({ ticket: z.string().min(1).max(4096) })
const RpcExitSchema = z.object({
  _tag: z.literal('Exit'),
  requestId: z.literal('1'),
  exit: z.union([
    z.object({ _tag: z.literal('Success'), value: z.unknown() }),
    z.object({
      _tag: z.literal('Failure'),
      cause: z.array(z.object({ _tag: z.string(), error: z.unknown().optional() })),
    }),
  ]),
})

type VerifiedRuntime = NonNullable<Awaited<ReturnType<typeof verifiedT3Runtime>>> & { directory: string }
type CachedToken = {
  pid: number
  port: number
  directory: string
  token: string
  sessionId: string
  expiresAt: number
}
type CachedCatalogue = { pid: number; port: number; expiresAt: number; value: T3BridgeCatalogue }

export type LocalT3BridgeClient = {
  probe: () => Promise<{ environmentId: string } | undefined>
  execute: (
    request: T3LocalBridgeRequest, current: () => boolean, rules: LocalCommandPolicy,
  ) => Promise<T3LocalBridgeReply>
  /** What a thread's finished runs used and its delegated children; empty when T3 no longer has the thread. */
  usage: (environmentId: string, threadId: string, rules: LocalCommandPolicy,
    current?: () => boolean) => Promise<ProjectedThreadUsage>
  dispose: () => Promise<void>
}

class LocalBridgeHttpError extends Error {
  constructor(readonly status: number, readonly bodyText: string) {
    super(`Local T3 HTTP ${status}`)
  }
}

function localHttpRequest(
  port: number,
  method: 'GET' | 'POST',
  path: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: '127.0.0.1', port, path, method, agent: false, headers, signal },
      res => {
        const chunks: Buffer[] = []
        let bytes = 0
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > MAX_HTTP_BYTES) {
            res.destroy(new Error('Local T3 response exceeds size limit'))
            return
          }
          chunks.push(chunk)
        })
        res.on('error', reject)
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

type WsRpcOutcome = { ok: true; value: unknown } | { ok: false; error: string; code?: string }

function wsRpcCall(url: URL, method: string, payload: unknown, current: () => boolean): Promise<WsRpcOutcome> {
  return new Promise(resolve => {
    let finished = false
    const ws = new WebSocket(url)
    const finish = (outcome: WsRpcOutcome) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      try { ws.close() } catch { /* ignore */ }
      resolve(outcome)
    }
    const timer = setTimeout(
      () => finish({ ok: false, error: 'Local T3 RPC timed out.', code: 'timeout' }),
      HTTP_TIMEOUT_MS,
    )
    ws.addEventListener('open', () => {
      try {
        if (finished || !current()) {
          finish({ ok: false, error: 'Session is no longer available.' })
          return
        }
        ws.send(JSON.stringify({ _tag: 'Request', id: '1', tag: method, payload, headers: [] }))
      } catch {
        finish({ ok: false, error: 'Failed to send request to local T3.', code: 'ws_send_failed' })
      }
    }, { once: true })
    ws.addEventListener('error', () => finish({ ok: false, error: 'Local T3 WebSocket error.', code: 'ws_error' }), { once: true })
    ws.addEventListener('close', () => finish({ ok: false, error: 'Local T3 WebSocket closed.', code: 'ws_closed' }), { once: true })
    ws.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string' || data.length > MAX_WS_BYTES) {
        finish({ ok: false, error: 'Local T3 RPC reply exceeded limit.', code: 'payload_too_large' })
        return
      }
      try {
        const parsed: unknown = JSON.parse(data)
        for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
          const exitMsg = RpcExitSchema.safeParse(item)
          if (!exitMsg.success) continue
          const { exit } = exitMsg.data
          if (exit._tag === 'Success') {
            finish({ ok: true, value: exit.value })
            return
          }
          const failure = exit.cause.find(entry => entry.error !== undefined)?.error
          const rec = failure && typeof failure === 'object' ? failure as Record<string, unknown> : undefined
          const code = typeof rec?._tag === 'string' ? rec._tag : typeof rec?.name === 'string' ? rec.name : 'rpc_error'
          const detail = typeof rec?.detail === 'string'
            ? rec.detail
            : typeof rec?.message === 'string' ? rec.message : code
          finish({ ok: false, error: detail.slice(0, 480), code: code.slice(0, 120) })
          return
        }
      } catch {
        finish({ ok: false, error: 'Malformed local T3 RPC reply.', code: 'malformed_reply' })
      }
    })
  })
}

async function compressPayload(value: unknown): Promise<string> {
  const raw = Buffer.from(JSON.stringify(value), 'utf8')
  const zipped = await compress(raw)
  const b64 = zipped.toString('base64url')
  if (b64.length > MAX_GZIP_B64_CHARS) {
    throw new Error('Compressed T3 payload exceeds transport limit.')
  }
  return b64
}

export function createLocalT3BridgeClient(directoryOf: () => string = t3DataDir): LocalT3BridgeClient {
  const addHistory = createUsageHistory()
  let cachedToken: CachedToken | undefined
  let issuingToken: Promise<CachedToken> | undefined
  let cachedCatalogue: CachedCatalogue | undefined

  const revokeToken = async (entry: Pick<CachedToken, 'directory' | 'sessionId'> | undefined) => {
    if (!entry) return
    try {
      const cli = await locateT3Cli()
      if (!cli) return
      const launch = resolveT3CliLaunch(cli)
      await runT3Launch(launch, t3OwnerRevokeArgs(entry.directory, entry.sessionId), CLI_TIMEOUT_MS)
    } catch { /* best-effort cleanup */ }
  }

  const verifyRuntime = async (): Promise<VerifiedRuntime | undefined> => {
    const directory = directoryOf()
    const runtime = await verifiedT3Runtime(directory, true)
    if (!runtime || !z.string().uuid().safeParse(runtime.environmentId).success) return undefined
    const descriptor = await readT3Descriptor(runtime).catch(() => undefined)
    if (descriptor?.environmentId !== runtime.environmentId) return undefined
    return { ...runtime, directory }
  }

  const mayIssue = async (
    runtime: VerifiedRuntime, rules: LocalCommandPolicy, args = issueArgs(runtime.directory),
  ) => {
    const cli = await locateT3Cli()
    return Boolean(cli && mayOrganizeT3(rules, runtime.directory, resolveT3CliLaunch(cli), args))
  }

  let generation = 0
  const ensureCurrent = async (runtime: VerifiedRuntime) => {
    const live = await verifyRuntime()
    if (!live || live.pid !== runtime.pid || live.port !== runtime.port
      || live.environmentId !== runtime.environmentId || live.directory !== runtime.directory) {
      throw new Error('T3 Code connection changed.')
    }
  }

  const getToken = async (runtime: VerifiedRuntime, forceRefresh = false): Promise<CachedToken> => {
    const now = Date.now()
    if (!forceRefresh && cachedToken && cachedToken.pid === runtime.pid && cachedToken.port === runtime.port
      && cachedToken.directory === runtime.directory && cachedToken.expiresAt - TOKEN_RENEW_BUFFER_MS > now) {
      return cachedToken
    }
    if (forceRefresh && cachedToken) {
      const stale = cachedToken
      cachedToken = undefined
      void revokeToken(stale)
    }
    if (issuingToken) {
      const pending = await issuingToken
      if (pending.pid !== runtime.pid || pending.port !== runtime.port || pending.directory !== runtime.directory) {
        throw new Error('T3 Code connection changed.')
      }
      return pending
    }
    const cycle = generation
    issuingToken = (async () => {
      const previous = cachedToken
      cachedToken = undefined
      if (previous) void revokeToken(previous)
      const cli = await locateT3Cli()
      if (!cli) throw new Error('T3 Code CLI was not found on this computer.')
      const launch = resolveT3CliLaunch(cli)
      const args = issueArgs(runtime.directory)
      const issued = grantFor(BRIDGE_SCOPES).parse(await runT3Launch(launch, args, CLI_TIMEOUT_MS))
      const next: CachedToken = {
        pid: runtime.pid,
        port: runtime.port,
        directory: runtime.directory,
        token: issued.token,
        sessionId: issued.sessionId,
        expiresAt: Date.now() + TOKEN_TTL_MS,
      }
      if (cycle !== generation) {
        await revokeToken(next)
        throw new Error('Connection closed.')
      }
      cachedToken = next
      return next
    })().finally(() => { issuingToken = undefined })
    return issuingToken
  }

  const authedGetJson = async (
    runtime: VerifiedRuntime, path: string, snapshotExpiresAt?: number,
  ): Promise<unknown> => {
    let snapshotSignal: AbortSignal | undefined
    for (let attempt = 0; attempt < 2; attempt++) {
      snapshotSignal?.throwIfAborted()
      const token = await getToken(runtime, attempt > 0)
      await ensureCurrent(runtime)
      if (snapshotExpiresAt !== undefined && !snapshotSignal) {
        const remainingMs = snapshotExpiresAt - Date.now()
        if (remainingMs <= 0) throw new DOMException('The snapshot request expired.', 'TimeoutError')
        snapshotSignal = AbortSignal.timeout(Math.min(SNAPSHOT_TIMEOUT_MS, remainingMs))
      }
      snapshotSignal?.throwIfAborted()
      const res = await localHttpRequest(runtime.port, 'GET', path, {
        authorization: `Bearer ${token.token}`,
        'x-t3-orchestration-protocol': '2',
      }, snapshotSignal ?? AbortSignal.timeout(HTTP_TIMEOUT_MS)).catch(error => {
        snapshotSignal?.throwIfAborted()
        throw error
      })
      if (res.status === 401 && attempt === 0) continue
      if (res.status < 200 || res.status >= 300) {
        throw new LocalBridgeHttpError(res.status >= 400 ? res.status : 502, 'T3 Code could not load this session.')
      }
      return JSON.parse(res.text) as unknown
    }
    throw new LocalBridgeHttpError(401, 'Unauthorized')
  }

  const rpcUrl = async (runtime: VerifiedRuntime, token: string): Promise<URL> => {
    const { ticket } = TicketSchema.parse(await localT3Json(runtime, '/api/auth/websocket-ticket/rpc', token))
    const url = new URL(`ws://127.0.0.1:${runtime.port}/ws`)
    url.searchParams.set('orchestrationProtocol', '2')
    url.searchParams.set('wsTicket', ticket)
    return url
  }

  const authedRpc = async (
    runtime: VerifiedRuntime,
    method: string,
    payload: unknown,
    current: () => boolean = () => true,
  ): Promise<{ ok: true; value: unknown } | { ok: false; error: string; code?: string }> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await getToken(runtime, attempt > 0)
      await ensureCurrent(runtime)
      let url: URL
      try {
        url = await rpcUrl(runtime, token.token)
      } catch (error) {
        if (error instanceof LocalT3HttpError && error.status === 401 && attempt === 0) continue
        throw error
      }
      return wsRpcCall(url, method, payload, current)
    }
    return { ok: false, error: 'Local T3 authorization failed.', code: 'unauthorized' }
  }

  const loadCatalogue = async (runtime: VerifiedRuntime): Promise<T3BridgeCatalogue> => {
    if (cachedCatalogue && cachedCatalogue.pid === runtime.pid && cachedCatalogue.port === runtime.port
      && cachedCatalogue.expiresAt > Date.now()) {
      return cachedCatalogue.value
    }
    const res = await authedRpc(runtime, 'server.getConfig', {}).catch(() => ({ ok: false as const, error: '' }))
    if (!res.ok) return undefined
    const value = projectBridgeCatalogue(res.value)
    cachedCatalogue = { pid: runtime.pid, port: runtime.port, expiresAt: Date.now() + CONFIG_CACHE_MS, value }
    return value
  }

  const saveFavorites = async (
    runtime: VerifiedRuntime, rules: LocalCommandPolicy, current: () => boolean,
    changes: Extract<T3LocalBridgeOperation, { kind: 'favorites' }>['changes'],
  ) => {
    const args = issueArgs(runtime.directory, FAVORITE_SCOPES, '30s')
    const cli = await locateT3Cli()
    if (!cli || !await mayIssue(runtime, rules, args)) throw new Error('T3 Code is unavailable.')
    const grant = grantFor(FAVORITE_SCOPES).parse(await runT3Launch(resolveT3CliLaunch(cli), args, CLI_TIMEOUT_MS))
    try {
      await ensureCurrent(runtime)
      const url = await rpcUrl(runtime, grant.token)
      const result = await wsRpcCall(url, 'server.updateSettings', { patch: { setModelFavorites: changes } }, current)
      if (!result.ok) throw new Error(result.error)
      cachedCatalogue = undefined
      return { saved: true }
    } finally {
      await revokeToken({ directory: runtime.directory, sessionId: grant.sessionId })
    }
  }

  const runOperation = async (
    runtime: VerifiedRuntime, request: T3LocalBridgeRequest, current: () => boolean, rules: LocalCommandPolicy,
  ): Promise<unknown> => {
    const { operation } = request
    const threadId = operation.kind === 'dispatch' ? operation.command.threadId : operation.threadId
    const path = '/api/orchestration/threads/' + encodeURIComponent(threadId)
    const snapshot = async (expiresAt?: number) => projectBridgeSnapshot(await authedGetJson(runtime,
      path + '/bounded?compactTurnItems=1&dedupeBodies=1&deferWork=1', expiresAt), threadId)
    const rpc = async (method: string, payload: unknown) => {
      const result = await authedRpc(runtime, method, payload, current)
      if (!result.ok) throw new Error(result.error)
      return result.value
    }
    switch (operation.kind) {
      case 'bounded_snapshot': {
        const [data, catalogue] = await Promise.all([
          snapshot(request.expiresAt), operation.includeConfig === false ? undefined : loadCatalogue(runtime),
        ])
        return { environmentId: runtime.environmentId, snapshot: data, ...catalogue }
      }
      case 'history_page': {
        const params = new URLSearchParams({ cursor: operation.cursor })
        if (!operation.throughEntryId) params.set('deferWork', '1')
        if (operation.view) params.set('view', operation.view)
        if (operation.throughEntryId) params.set('throughEntryId', operation.throughEntryId)
        return authedGetJson(runtime, path + '/history?' + params.toString())
      }
      case 'turn_item':
        return rpc('orchestration.getTurnItem', { threadId, itemId: operation.itemId })
      case 'dispatch':
        return rpc('orchestration.dispatchCommand', operation.command)
      case 'favorites':
        return saveFavorites(runtime, rules, current, operation.changes)
      case 'force_stop':
        return rpc('orchestration.forceStopThread', { threadId })
      case 'workspace': {
        const cwd = (await snapshot()).projection.thread.worktreePath
        if (!cwd) throw new Error('No worktree for this thread.')
        return rpc('projects.listEntries', { cwd })
      }
      case 'diff': {
        const { toTurnCount } = await snapshot()
        return toTurnCount ? rpc('orchestration.getFullThreadDiff', { threadId, toTurnCount }) : { diff: '' }
      }
    }
  }

  return {
    async probe() {
      const runtime = await verifyRuntime()
      return runtime ? { environmentId: runtime.environmentId } : undefined
    },
    async execute(request, current, rules): Promise<T3LocalBridgeReply> {
      try {
        const runtime = await verifyRuntime()
        if (!runtime || runtime.environmentId !== request.environmentId || !current()) {
          return { id: request.id, ok: false, status: 503, code: 't3_offline', error: 'T3 Code is not running on this computer.' }
        }
        if (!await mayIssue(runtime, rules)) {
          return { id: request.id, ok: false, status: 403, code: 'disabled', error: 'T3 Code is unavailable.' }
        }
        const value = await runOperation(runtime, request, current, rules)
        const payloadGzip = await compressPayload(value)
        return { id: request.id, ok: true, status: 200, payloadGzip }
      } catch (error) {
        if (request.operation.kind === 'bounded_snapshot'
          && error instanceof DOMException && error.name === 'TimeoutError') {
          return { id: request.id, ok: false, status: 504, code: 'bridge_timeout',
            error: 'Timed out waiting for T3 Code on this computer.' }
        }
        if (error instanceof LocalBridgeHttpError) {
          return {
            id: request.id,
            ok: false,
            status: error.status || 502,
            code: error.status === 404 ? 'not_found' : 't3_http_error',
            error: error.bodyText || error.message,
          }
        }
        const message = 'T3 Code could not complete the request.'
        return { id: request.id, ok: false, status: 502, code: 't3_bridge_error', error: message.slice(0, 480) }
      }
    },
    async usage(environmentId, threadId, rules, current = () => true) {
      const cycle = generation
      const runtime = await verifyRuntime()
      if (runtime?.environmentId !== environmentId || !await mayIssue(runtime, rules)) {
        throw new Error('T3 Code is unavailable.')
      }
      try {
        const recent = projectThreadUsageDetail(await authedGetJson(runtime, '/api/orchestration/threads/'
          + encodeURIComponent(threadId) + '/bounded?compactTurnItems=1&dedupeBodies=1&deferWork=1'), threadId)
        const check = async () => {
          await ensureCurrent(runtime)
          if (cycle !== generation || !current()) throw new Error('Connection closed.')
        }
        await check()
        if ((recent.runs.at(-1)?.ordinal ?? 0) <= recent.runs.length) return recent
        const detail = await addHistory(runtime.file, threadId, recent)
        await check()
        return detail
      } catch (error) {
        if (error instanceof LocalBridgeHttpError && error.status === 404) return { runs: [], childThreads: [] }
        throw error
      }
    },
    async dispose() {
      generation++
      cachedCatalogue = undefined
      const current = cachedToken
      cachedToken = undefined
      await revokeToken(current)
    },
  }
}
