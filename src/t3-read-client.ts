import { execFile } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { z } from 'zod'
import { loopbackFetch, rpcSignal } from './t3-loopback.js'
import { resolveDirectT3Launch, type DirectT3Launch } from './t3-cli.js'
import { verifiedT3Runtime } from './t3-local-sessions.js'
import { sourceLabel, environment, T3CodeMcpError, type Source, type Unavailable } from './t3-session-model.js'

type Tool = 't3_environment_read' | 't3_environment_links' | 't3_project_list' | 't3_thread_list' | 't3_thread_read'
export type ReadTool = (name: Tool, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
export type Reader = { local: Source; call: ReadTool; close: () => Promise<void> }

export class SourceError extends Error {
  constructor(readonly state: Unavailable) { super(state) }
}

const issuedSession = z.object({ sessionId: z.string().uuid() })
const session = issuedSession.extend({
  token: z.string().min(1).regex(/^\S+$/u),
  method: z.literal('bearer-access-token'), subject: z.literal('mcp-client'),
  scopes: z.tuple([z.literal('orchestration:read')]),
})
const execute = promisify(execFile)
const options = {
  killSignal: 'SIGKILL', shell: false, windowsHide: true, maxBuffer: 16 * 1024, encoding: 'utf8',
} as const

const failure = z.object({ code: z.string() })
function refusal(content: unknown): never {
  const text = z.array(z.object({ text: z.string() })).safeParse(content)
  let denied = false
  try {
    const { code } = failure.parse(JSON.parse(text.data?.[0]?.text ?? ''))
    denied = ['capability_denied', 'thread_not_found', 'project_not_found', 'access_denied',
      'permission_denied', 'forbidden', 'not_linked'].includes(code)
  } catch { /* Never forward raw diagnostics, even from a linked server. */ }
  throw new SourceError(denied ? 'restricted' : 'unreachable')
}

type SetupStage = 'verify' | 'issue' | 'connect'
export class ReaderSetupError extends T3CodeMcpError {
  constructor(readonly stage: SetupStage, missing = false) {
    super(missing ? 't3_server_not_running' : 't3_reader_unavailable',
      'Unable to open the local T3 Code read-only connection (' + stage + ').')
  }
}

const active = new Set<Reader['close']>()
export async function closeT3Readers() {
  await Promise.allSettled([...active].map(close => close()))
}

// Only T3's local server ever holds or sends a peer credential. Like 't3 thread',
// authenticate to /mcp as an outside client, narrowed to orchestration reads.
// Use a fresh, self-expiring local session. Never put its bearer on argv, disk,
// in a tool argument, in a returned error or in a continuation.
export async function openT3Reader(cli: string, signal: AbortSignal, until = Date.now() + 13_000): Promise<Reader> {
  let stage: SetupStage = 'verify'
  const remaining = () => {
    const ms = until - Date.now()
    if (ms <= 0 || signal.aborted) throw new ReaderSetupError(stage)
    return ms
  }
  const setup = AbortSignal.any([signal, AbortSignal.timeout(remaining())])
  const verify = () => verifiedT3Runtime(undefined, true, { until, signal: setup })
  const runtime = await verify()
  if (!runtime) throw new ReaderSetupError(stage, !setup.aborted)
  const client = new Client({ name: 'nessie-computer', version: '1.0.0' })
  let launch: DirectT3Launch | undefined
  let issued: string | undefined
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    // Start revocation independently of SDK teardown. Never wait indefinitely
    // on a stuck CLI or an inherited pipe. T3 expires the grant after a minute.
    const id = issued
    const revoke = id && launch ? execute(launch.program, [...launch.prefixArgs, 'auth', 'session', 'revoke', id],
      { ...options, ...(launch.env ? { env: { ...process.env, ...launch.env } } : {}), timeout: 1700 }) : undefined
    await Promise.race([
      Promise.allSettled([client.close(), revoke]),
      delay(1800, undefined, { ref: false }),
    ])
    active.delete(close)
  })()
  try {
    stage = 'issue'
    launch = resolveDirectT3Launch(cli)
    const launchEnv = launch.env ? { env: { ...process.env, ...launch.env } } : {}
    const { stdout } = await execute(launch.program, [
      ...launch.prefixArgs,
      'auth', 'session', 'issue', '--subject', 'mcp-client', '--scope', 'orchestration:read',
      '--ttl', '1m', '--label', 'Nessie Computer reader', '--json',
    ], { ...options, ...launchEnv, signal: setup, timeout: remaining() })
    const response: unknown = JSON.parse(stdout)
    issued = issuedSession.parse(response).sessionId
    active.add(close)
    const auth = session.parse(response)
    stage = 'verify'
    const live = await verify()
    if (!live || live.pid !== runtime.pid || live.port !== runtime.port || live.environmentId !== runtime.environmentId
      || setup.aborted) throw new SourceError('restricted')
    stage = 'connect'
    const transport = new StreamableHTTPClientTransport(new URL('/mcp', runtime.origin), {
      fetch: loopbackFetch(runtime.port, signal),
      requestInit: { headers: { authorization: 'Bearer ' + auth.token }, redirect: 'error' },
    })
    await rpcSignal.run(setup, () => client.connect(transport, { timeout: remaining(), signal: setup }))
    const call: ReadTool = async (name, args, signal) => {
      signal.throwIfAborted()
      const timeout = signal === setup ? remaining() : 8000
      const result = await rpcSignal.run(signal, () =>
        client.callTool({ name, arguments: args }, undefined, { signal, timeout }))
      if (result.isError) refusal(result.content)
      return result.structuredContent
    }
    const local = z.object({ environmentId: environment, label: z.unknown() })
      .parse(await call('t3_environment_read', {}, setup))
    if (local.environmentId !== live.environmentId) throw new SourceError('restricted')
    const label = sourceLabel(local.environmentId, local.label)
    return { local: { environmentId: local.environmentId, label }, call, close }
  } catch {
    await close()
    throw new ReaderSetupError(stage)
  }
}
