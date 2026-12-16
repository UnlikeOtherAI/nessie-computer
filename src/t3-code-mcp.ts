import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { runT3Cli } from './t3-cli.js'
import { readLocalT3Sessions, verifiedT3Runtime } from './t3-local-sessions.js'
import { bounded, linkedPage, linkedRead, readFailure, type Deadline } from './t3-linked-sources.js'
import { closeT3Readers, openT3Reader, type Reader } from './t3-read-client.js'
import { count, environment, fromThread, invalid, nonEmptyString, readResult, sections, sessionRow, summary,
  T3CodeMcpError, targetOf, textResult, writeReceipt, type Query } from './t3-session-model.js'
import { sessionPage } from './t3-session-page.js'
import { maxCursorLength, resume } from './t3-session-cursor.js'

export { T3CodeMcpError } from './t3-session-model.js'
export { resolveDirectT3Executable } from './t3-cli.js'

export const EXECUTOR_T3_CODE_MCP_SERVER_NAME = 't3-code'

const pageFields = {
  environmentId: { type: 'string', minLength: 1, maxLength: 128,
    description: 'Omit for local. Pass "all" for this computer and every linked computer, or one environment ID.' },
  cursor: { type: 'string', minLength: 1, maxLength: maxCursorLength,
    description: 'Return nextCursor with the same filters.' },
  limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
}

const tools = [
  {
    name: 't3_list_sessions',
    description: 'List local T3 sessions. Use environmentId "all" to include linked computers and children. Check coverage and follow nextCursor. Read a row with its ref.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        ...pageFields,
        section: { type: 'string', enum: sections },
      },
    },
  },
  {
    name: 't3_thread_list',
    description: 'List local project threads or pass environmentId "all" for all linked computers. Check coverage and follow nextCursor.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        ...pageFields,
        project: { type: 'string', minLength: 1, maxLength: 500,
          description: 'Local project ID or path. With environmentId use a project ID or omit for all projects.' },
      },
    },
  },
  {
    name: 't3_thread_show',
    description: 'Read a T3 Code thread’s current state and latest messages.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      required: ['threadId'],
      properties: {
        threadId: { type: 'string', minLength: 1, maxLength: 660, description: 'Session ref or plain thread ID.' },
        environmentId: { type: 'string', minLength: 1, maxLength: 128, description: 'Source ID for a plain thread ID.' },
        messages: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 't3_thread_start',
    description: 'Start a new T3 Code thread in a project with an initial message.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      required: ['project', 'message'],
      properties: {
        project: { type: 'string', minLength: 1, maxLength: 500, description: 'Project ID or folder path.' },
        message: { type: 'string', minLength: 1, maxLength: 32_000 },
        title: { type: 'string', minLength: 1, maxLength: 200 },
        provider: { type: 'string', minLength: 1, maxLength: 80 },
        model: { type: 'string', minLength: 1, maxLength: 120 },
        worktree: { type: 'string', minLength: 1, maxLength: 200 },
        branch: { type: 'string', minLength: 1, maxLength: 200 },
      },
    },
  },
  {
    name: 't3_thread_send',
    description: 'Send a follow-up message to an existing T3 Code thread on this computer.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      required: ['threadId', 'message'],
      properties: {
        threadId: { type: 'string', minLength: 1, maxLength: 512 },
        message: { type: 'string', minLength: 1, maxLength: 32_000 },
      },
    },
  },
]

type Dependencies = {
  signal?: AbortSignal
  cliPath?: string
  readSessions?: typeof readLocalT3Sessions
  runCli?: (cliPath: string, args: string[]) => Promise<unknown>
  openReader?: typeof openT3Reader
  cursorKey?: () => Promise<Buffer>
  cursorDirectory?: string
  timeoutMs?: number
  localId?: () => Promise<string | undefined>
}
type Input = Dependencies & { name: string; args: Record<string, unknown> }

async function withReader<T>(input: Input, cli: string, work: (reader: Reader, deadline: Deadline) => Promise<T>) {
  // Work backwards from 25 s. Discovery can borrow unused setup time
  // without spending the first source's full allocation.
  const publishBy = Date.now() + 25_000 - 2000
  const until = publishBy - 2500
  const discoveryUntil = until - 6500
  const setupUntil = discoveryUntil - 1000
  let reader: Reader | undefined
  try {
    return await bounded(publishBy - Date.now(), async signal => {
      reader = await (input.openReader ?? openT3Reader)(cli, signal, setupUntil)
      if (signal.aborted) {
        await reader.close()
        signal.throwIfAborted()
      }
      return work(reader, { signal, until, discoveryUntil })
    }, input.signal)
  } finally { await reader?.close() }
}

async function list(input: Input, cli: string) {
  const { name, args } = input
  const section = args.section === undefined ? 'all' : nonEmptyString(args.section, 32, 'section')
  if (!sections.some(item => item === section)) invalid('section')
  const project = args.project === undefined ? undefined : nonEmptyString(args.project, 500, 'project')
  const environmentId = args.environmentId === undefined ? undefined
    : nonEmptyString(args.environmentId, 128, 'environmentId')
  if (environmentId && environmentId !== 'all' && !environment.safeParse(environmentId).success) invalid('environmentId')
  const limit = count(args.limit, 50, 200, 'limit')
  const query: Query = { tool: name, section, project, environmentId }
  const scan = await resume(query, args.cursor, input.cursorKey, input.cursorDirectory)
  if (environmentId) {
    return withReader(input, cli, (reader, deadline) =>
      linkedPage(reader, query, scan, limit, deadline, input.timeoutMs))
  }
  if (name === 't3_list_sessions') {
    const sample = await (input.readSessions ?? readLocalT3Sessions)()
    if (!sample) throw new T3CodeMcpError('t3_server_not_running', 'No running local T3 Code server was detected.')
    if (sample === 'busy') throw new T3CodeMcpError('t3_database_busy', 'T3 Code database is busy. Retry shortly.')
    const source = { environmentId: environment.parse(sample.environmentId), label: 'Local' }
    const rows = sample.rows.map(row => sessionRow(source, row))
      .filter(row => section === 'all' || row.section === section)
    return sessionPage(query, scan, source.environmentId, [{
      source, rows, state: sample.more ? 'partial' : 'complete',
    }], limit, input.signal)
  }
  const localId = input.localId ?? (async () => (await verifiedT3Runtime())?.environmentId)
  const id = await localId()
  if (!id) throw new T3CodeMcpError('t3_server_not_running')
  const source = { environmentId: environment.parse(id), label: 'Local' }
  const argv = ['thread', 'list', '--json']
  if (project !== undefined) argv.push('--project', project)
  const result = await (input.runCli ?? runT3Cli)(cli, argv)
  if (await localId() !== id) throw new T3CodeMcpError('t3_server_not_running')
  const rows = z.array(summary).parse(result).map(row => fromThread(source, row))
  return sessionPage(query, scan, id, [{ source, rows, state: 'complete' }], limit, input.signal)
}

export const callT3CodeMcpTool = async (input: Input): Promise<unknown> => {
  const cli = input.cliPath ?? process.env.T3_CLI_PATH ?? 't3'
  const run = input.runCli ?? runT3Cli

  const spec = tools.find(tool => tool.name === input.name)
  if (!spec) throw new T3CodeMcpError('unsupported_tool')
  for (const key of Object.keys(input.args)) {
    if (!Object.hasOwn(spec.inputSchema.properties, key)) invalid('arguments')
  }
  if (input.name === 't3_list_sessions' || input.name === 't3_thread_list') return list(input, cli)
  if (input.name === 't3_thread_show') {
    const target = targetOf(input.args)
    const messages = count(input.args.messages, 10, 100, 'messages')
    try {
      if (target.environmentId) {
        return await withReader(input, cli, (reader, deadline) =>
          linkedRead(reader, target, messages, deadline, input.timeoutMs))
      }
      const argv = ['thread', 'show', '--json']
      if (input.args.messages !== undefined) argv.push('--messages', String(messages))
      argv.push('--', target.threadId)
      return readResult(target, await run(cli, argv), messages)
    } catch (error) { readFailure(target, error) }
  }

  if (input.name === 't3_thread_start') {
    const project = nonEmptyString(input.args.project, 500, 'project')
    const message = nonEmptyString(input.args.message, 32_000, 'message')
    const args = ['thread', 'start', '--json']
    if (input.args.title !== undefined) args.push('--title', nonEmptyString(input.args.title, 200, 'title'))
    if (input.args.provider !== undefined) args.push('--provider', nonEmptyString(input.args.provider, 80, 'provider'))
    if (input.args.model !== undefined) args.push('--model', nonEmptyString(input.args.model, 120, 'model'))
    if (input.args.worktree !== undefined) args.push('--worktree', nonEmptyString(input.args.worktree, 200, 'worktree'))
    if (input.args.branch !== undefined) args.push('--branch', nonEmptyString(input.args.branch, 200, 'branch'))
    args.push('--', project, message)
    return writeReceipt(await run(cli, args))
  }

  if (input.name === 't3_thread_send') {
    const { threadId, environmentId } = targetOf(input.args)
    if (environmentId) invalid('threadId')
    const message = nonEmptyString(input.args.message, 32_000, 'message')
    return writeReceipt(await run(cli, ['thread', 'send', '--json', '--', threadId, message]), threadId)
  }

  throw new T3CodeMcpError('unsupported_tool')
}

export const createT3CodeMcp = (dependencies: Dependencies = {}) => {
  const server = new Server({ name: 'nessie-t3-code', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    try {
      const result = await callT3CodeMcpTool({
        ...dependencies, name: request.params.name,
        signal: dependencies.signal ? AbortSignal.any([extra.signal, dependencies.signal]) : extra.signal,
        args: (request.params.arguments ?? {}) as Record<string, unknown>,
      })
      return textResult(result)
    } catch (error) {
      const code = error instanceof T3CodeMcpError ? error.code : 't3_unavailable'
      const message = error instanceof T3CodeMcpError ? error.message : 'T3 Code is unavailable.'
      return { isError: true, ...textResult({ code, message }) }
    }
  })
  return server
}

export const serveT3CodeMcp = async (): Promise<void> => {
  const transport = new StdioServerTransport()
  const stopping = new AbortController()
  const server = createT3CodeMcp({ signal: stopping.signal })
  const shutdown = () => {
    if (stopping.signal.aborted) return
    stopping.abort()
    // The daemon grants two seconds between SIGTERM and forced termination.
    setTimeout(() => process.exit(0), 1850).unref()
    void Promise.allSettled([closeT3Readers(), server.close()]).then(() => process.exit(0))
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  process.stdin.once('end', shutdown)
  transport.onclose = shutdown
  await server.connect(transport)
}
