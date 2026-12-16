import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { z } from 'zod'
import { resolveDirectT3Executable } from './t3-cli.js'
import { verifiedT3Runtime } from './t3-local-sessions.js'
import { displayText, environment, T3CodeMcpError, type Source, type Unavailable } from './t3-session-model.js'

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
const options = { shell: false, windowsHide: true, timeout: 3000, maxBuffer: 16 * 1024, encoding: 'utf8' } as const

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

// Only T3's local server ever holds or sends a peer credential. Like 't3 thread',
// authenticate to /mcp as an outside client, narrowed to orchestration reads.
// Use a fresh, self-expiring local session. Never put its bearer on argv, disk,
// in a tool argument, in a returned error or in a continuation.
export async function openT3Reader(cli: string, signal: AbortSignal): Promise<Reader> {
  const runtime = await verifiedT3Runtime()
  if (!runtime) throw new T3CodeMcpError('t3_server_not_running')
  const client = new Client({ name: 'nessie-computer', version: '1.0.0' })
  const program = resolveDirectT3Executable(cli)
  let issued: string | undefined
  const close = async () => {
    await client.close().catch(() => undefined)
    // Revoke only the exact ephemeral session issued above. Its one-minute TTL
    // also bounds a process crash, an unavailable CLI or failed cleanup.
    const id = issued
    issued = undefined
    if (id) await execute(program, ['auth', 'session', 'revoke', id], options).catch(() => undefined)
  }
  try {
    signal.throwIfAborted()
    const { stdout } = await execute(program, [
      'auth', 'session', 'issue', '--subject', 'mcp-client', '--scope', 'orchestration:read',
      '--ttl', '1m', '--label', 'Nessie Computer reader', '--json',
    ], { ...options, signal })
    const response: unknown = JSON.parse(stdout)
    issued = issuedSession.parse(response).sessionId
    const auth = session.parse(response)
    const live = await verifiedT3Runtime()
    if (!live || live.pid !== runtime.pid || live.port !== runtime.port || live.environmentId !== runtime.environmentId
      || signal.aborted) throw new SourceError('restricted')
    const transport = new StreamableHTTPClientTransport(new URL('/mcp', runtime.origin), {
      requestInit: { headers: { authorization: 'Bearer ' + auth.token }, redirect: 'error' },
    })
    await client.connect(transport, { timeout: 4000, signal })
    const call: ReadTool = async (name, args, signal) => {
      signal.throwIfAborted()
      const result = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: 8000 })
      if (result.isError) refusal(result.content)
      return result.structuredContent
    }
    const local = z.object({ environmentId: environment, label: z.string().min(1).max(256).transform(displayText) })
      .parse(await call('t3_environment_read', {}, signal))
    if (local.environmentId !== live.environmentId) throw new SourceError('restricted')
    return { local, call, close }
  } catch {
    await close()
    throw new T3CodeMcpError('t3_reader_unavailable', 'Unable to open the local T3 Code read-only connection.')
  }
}
