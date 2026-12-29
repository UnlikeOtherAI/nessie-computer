import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { ExecutorStandaloneT3AuthoritySchema, t3StartTitle, STANDALONE_T3_AUTHORITY_META,
  STANDALONE_T3_BASE_REF_MAX, STANDALONE_T3_BRIDGE_VERSION } from '@nessie/executor-protocol'
import { z } from 'zod'
import { runT3Cli } from './t3-cli.js'
import { readLocalT3Sessions, verifiedT3Runtime } from './t3-local-sessions.js'
import { requestedT3Options, resolveT3Options, t3CheckoutObservation, t3CheckoutProjects, t3LaunchObservation,
  unknownT3Observation, withT3Read, type WithT3Read } from './t3-code-catalog.js'
import { launchT3Once, receiptHash, T3ReceiptError } from './t3-code-receipts.js'
import { toolOnPath } from './dev-host-telemetry.js'
import { bounded, linkedPage, linkedRead, readFailure, type Deadline } from './t3-linked-sources.js'
import { closeT3Readers, openT3Reader, type Reader } from './t3-read-client.js'
import { count, environment, fromThread, invalid, nonEmptyString, readResult, sections, sessionRow, summary,
  T3CodeMcpError, targetOf, textResult, writeReceipt, type Query } from './t3-session-model.js'
import { sessionPage } from './t3-session-page.js'
import { maxCursorLength, resume } from './t3-session-cursor.js'

export { T3CodeMcpError } from './t3-session-model.js'
export { resolveDirectT3Executable, resolveDirectT3Launch } from './t3-cli.js'

export const EXECUTOR_T3_CODE_MCP_SERVER_NAME = 't3-code'

const projectScopeFields = {
  projectId: { type: 'string', format: 'uuid', description: 'Approved Nessie project.' },
  repository: { type: 'string', description: 'Verified repository in the Nessie project, if it has several.' },
}

const pageFields = {
  environmentId: { type: 'string', minLength: 1, maxLength: 128,
    description: 'Omit for local. Pass "all" for this computer and every linked computer, or one environment ID.' },
  cursor: { type: 'string', minLength: 1, maxLength: maxCursorLength,
    description: 'Return nextCursor with the same filters.' },
  limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
}

const scopedStartProperties = {
  ...projectScopeFields,
  project: { type: 'string', minLength: 1, maxLength: 200, description: 'Local T3 project ID.' },
  requestKey: { type: 'string', format: 'uuid', description: 'Keep this key for retries of the same launch.' },
  message: { type: 'string', minLength: 1, maxLength: 32_000 },
  title: { type: 'string', minLength: 1, maxLength: 200,
    description: 'What the session does, in a few words, without ids. Nessie puts the project name in front of it.' },
  provider: { type: 'string', minLength: 1, maxLength: 80 },
  model: { type: 'string', minLength: 1, maxLength: 120 },
  effort: { type: 'string', minLength: 1, maxLength: 64, description: 'An advertised reasoning effort for the chosen model.' },
  options: { type: 'object', maxProperties: 32,
    additionalProperties: { type: ['string', 'boolean'] },
    description: 'Exact option IDs and values advertised for the chosen model.' },
  worktree: { type: 'string', minLength: 1, maxLength: STANDALONE_T3_BASE_REF_MAX },
  requires: { type: 'array', maxItems: 32, items: { type: 'string', pattern: '^[a-z][a-z0-9.-]{0,39}$' },
    description: 'Required tool names checked on the Computer before launch.' },
}

const scopedTools = [
  {
    name: 'orchestrator_capabilities',
    description: 'Read this computer’s current T3 Code provider, model and option catalogue.',
    inputSchema: { type: 'object' as const, additionalProperties: false, required: ['projectId'], properties: projectScopeFields },
  },
  {
    name: 't3_project_checkout',
    description: 'Find checkouts for the approved repository, or check a specific T3 project and its Git base.',
    inputSchema: { type: 'object' as const, additionalProperties: false, required: ['projectId'],
      properties: { ...projectScopeFields, t3ProjectId: { type: 'string', minLength: 1, maxLength: 200 },
        baseRef: { type: 'string', minLength: 1, maxLength: STANDALONE_T3_BASE_REF_MAX } } },
  },
  {
    name: 't3_thread_start',
    description: 'Start a new T3 Code thread in a project with an initial message.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      required: ['projectId', 'project', 'message', 'requestKey'],
      properties: scopedStartProperties,
    },
  },
]

const tools = [
  {
    name: 't3_list_sessions',
    description: 'List local T3 sessions. Use environmentId "all" to include linked computers and children. Check coverage and follow nextCursor. Read a row with its ref.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: { ...pageFields, section: { type: 'string', enum: sections } },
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
  scopedTools[0]!,
  scopedTools[1]!,
  {
    name: 't3_thread_start',
    description: 'Start a new T3 Code thread in a project with an initial message.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      required: ['project', 'message'],
      properties: { ...scopedStartProperties, branch: { type: 'string', minLength: 1, maxLength: 200 } },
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
  withRead?: WithT3Read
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
  const read = input.withRead ?? withT3Read
  if (input.name === 'orchestrator_capabilities' || input.name === 't3_project_checkout') {
    const projectId = input.name === 't3_project_checkout'
      ? nonEmptyString(input.args.projectId, 200, 'projectId') : null
    const baseRef = input.args.baseRef === undefined ? 'HEAD' : nonEmptyString(input.args.baseRef, 200, 'baseRef')
    try {
      return await read(cli, run, call => projectId
        ? t3CheckoutObservation(projectId, baseRef, call) : call('orchestrator_capabilities', {}))
    } catch {
      throw new T3CodeMcpError('t3_catalog_unavailable', 'T3 Code did not provide live setup data. Check or update T3 Code.')
    }
  }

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
    const title = input.args.title === undefined ? undefined : nonEmptyString(input.args.title, 200, 'title')
    const args = ['thread', 'start', '--json', '--title', t3StartTitle(title, message)]
    const provider = input.args.provider === undefined ? undefined : nonEmptyString(input.args.provider, 80, 'provider')
    const model = input.args.model === undefined ? undefined : nonEmptyString(input.args.model, 120, 'model')
    if (provider) args.push('--provider', provider)
    if (model) args.push('--model', model)
    if (input.args.worktree !== undefined) args.push('--worktree', nonEmptyString(input.args.worktree, 200, 'worktree'))
    if (input.args.branch !== undefined) args.push('--branch', nonEmptyString(input.args.branch, 200, 'branch'))
    const effort = input.args.effort === undefined ? undefined : nonEmptyString(input.args.effort, 64, 'effort')
    const options = requestedT3Options.safeParse(input.args.options === undefined ? {} : input.args.options)
    if (!options.success) throw new T3CodeMcpError('invalid_arguments', 'Invalid model options.', true)
    const hasExplicitOptions = effort !== undefined || Object.keys(options.data).length > 0
    if (hasExplicitOptions && (!provider || !model)) {
      throw new T3CodeMcpError('invalid_arguments', 'Model options require an explicit provider and model.', true)
    }
    const launch = (selected: Record<string, string | boolean>) => run(cli, [...args,
      ...Object.entries(selected).flatMap(([key, value]) => ['--option', key + '=' + String(value)]),
      '--', project, message])
    if (!hasExplicitOptions) return writeReceipt(await launch({}))
    let readingCatalogue = true
    try {
      return await read(cli, run, async call => {
        const selected = resolveT3Options(await call('orchestrator_capabilities', {}), provider!, model!, options.data, effort)
        if (!selected) throw new T3CodeMcpError('invalid_model_option', 'The provider or model did not advertise those options.', true)
        readingCatalogue = false
        const result = await launch(selected)
        const observed = await t3LaunchObservation(result, call)
        return { ...(result && typeof result === 'object' ? result : {}),
          configured: { provider, model, options: selected }, observed }
      })
    } catch (error) {
      if (error instanceof T3CodeMcpError && (!readingCatalogue || error.code !== 't3_cli_failed')) throw error
      throw new T3CodeMcpError(readingCatalogue ? 't3_catalog_unavailable' : 't3_launch_unconfirmed',
        readingCatalogue ? 'T3 Code did not provide a live provider catalogue. Check or update T3 Code.'
          : 'T3 Code did not confirm the launch. Check for the original thread before retrying.')
    }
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
  const server = new Server({ name: 'nessie-t3-code', version: STANDALONE_T3_BRIDGE_VERSION }, { capabilities: { tools: {} } })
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

const scopedStart = z.object({
  project: z.string().min(1).max(200), message: z.string().trim().min(1).max(32000),
  requestKey: z.string().uuid().transform(key => key.toLowerCase()),
  title: z.string().trim().min(1).max(200).optional(),
  provider: z.string().min(1).max(80).optional(), model: z.string().min(1).max(120).optional(),
  effort: z.string().min(1).max(64).optional(), options: requestedT3Options.optional(),
  worktree: z.string().min(1).max(STANDALONE_T3_BASE_REF_MAX).optional(),
  requires: z.array(z.string().regex(/^[a-z][a-z0-9.-]{0,39}$/u)).max(32).optional(),
})

export async function callScopedT3Tool(name: string, args: Record<string, unknown>, rawAuthority: unknown,
  deps: { cli?: string; run?: typeof runT3Cli; read?: WithT3Read; receiptDirectory?: string;
    toolAvailable?: typeof toolOnPath } = {}) {
  const authority = ExecutorStandaloneT3AuthoritySchema.safeParse(rawAuthority).data
  if (!authority || args.projectId !== authority.projectId
    || !['t3_project_checkout', 't3_thread_start', 'orchestrator_capabilities'].includes(name)) {
    throw new T3CodeMcpError('t3_project_access_required', 'An approved Nessie project is required.', true)
  }
  const cli = deps.cli ?? process.env.T3_CLI_PATH ?? 't3'
  const run = deps.run ?? runT3Cli
  const read = deps.read ?? withT3Read
  const start = name === 't3_thread_start' ? scopedStart.safeParse(args).data : undefined
  if (name === 't3_thread_start' && (!start || args.branch !== undefined)) {
    throw new T3CodeMcpError('invalid_arguments', 'A local T3 project, launch key and message are required.', true)
  }
  const base = start?.worktree ?? args.baseRef ?? authority.baseRef
  if (base !== authority.baseRef) {
    throw new T3CodeMcpError('t3_base_not_approved', 'Use the approved repository base.', true)
  }
  let preflight = true
  try {
    return await read(cli, run, async (call, keepRead) => {
      if (name === 'orchestrator_capabilities') return call('orchestrator_capabilities', {})
      const available = deps.toolAvailable ?? toolOnPath
      const git = await available('git')
      if (git !== 'available') {
        throw new T3CodeMcpError('t3_' + git + '_dependency', 'The Computer could not confirm Git.', true)
      }
      if (!start && args.t3ProjectId === undefined) return t3CheckoutProjects(base, call, authority)
      const project = start?.project ?? nonEmptyString(args.t3ProjectId, 200, 't3ProjectId')
      const checkout = await t3CheckoutObservation(project, base, call, authority)
      if (!start) return checkout
      if (checkout.repositoryCheckout !== 'base_resolves' || !checkout.baseCommit) {
        throw new T3CodeMcpError('t3_' + checkout.repositoryCheckout, 'Check the approved repository and base on this Computer.', true)
      }
      const modelOptions = start.options ?? {}
      const explicit = start.effort !== undefined || Object.keys(modelOptions).length > 0
      if (explicit && (!start.provider || !start.model)) {
        throw new T3CodeMcpError('invalid_arguments', 'Model options require a provider and model.', true)
      }
      const selected = explicit ? resolveT3Options(await call('orchestrator_capabilities', {}),
        start.provider!, start.model!, modelOptions, start.effort) : {}
      if (!selected) throw new T3CodeMcpError('invalid_model_option', 'The provider or model did not advertise those options.', true)
      const required = await Promise.all([...new Set(start.requires)].filter(name => name !== 'git').map(async name =>
        ({ name, availability: await available(name) })))
      const missing = required.find(tool => tool.availability !== 'available')
      if (missing) throw new T3CodeMcpError('t3_' + missing.availability + '_dependency',
        `The Computer could not confirm the required executable ${missing.name}.`, true)
      preflight = false
      const configured = { provider: start.provider ?? 'unknown', model: start.model ?? 'unknown', options: selected }
      const key = receiptHash([authority.teamId, start.requestKey])
      const intent = receiptHash([authority.teamId, authority.projectId, authority.host, authority.repository, base,
        start.project, start.title ?? null, start.message, configured.provider, configured.model,
        Object.entries(selected).sort(), [...new Set(start.requires)].sort()])
      const title = t3StartTitle(start.title, start.message)
      const receipt = await launchT3Once({ key, intent, projectId: project, title, call,
        directory: deps.receiptDirectory,
        observe: receipt => t3LaunchObservation(receipt, call), keepRead,
        reconcileOnly: authority.reconcileOnly,
        launch: async branch => {
          const raw = await run(cli, ['thread', 'start', '--json', '--worktree', checkout.baseCommit!,
            '--title', title, '--branch', branch,
            ...(start.provider ? ['--provider', start.provider] : []), ...(start.model ? ['--model', start.model] : []),
            ...Object.entries(selected).flatMap(([key, value]) => ['--option', key + '=' + String(value)]),
            '--', project, start.message])
          return raw
        } })
      return { threadId: receipt.threadId, runId: receipt.runId ?? null,
        branch: receipt.branch, baseRef: base, configured, observed: receipt.runId ? {
          executedModel: receipt.executedModel ?? 'unknown', effort: receipt.executedEffort ?? 'unknown',
        } : unknownT3Observation }
    })
  } catch (error) {
    if (error instanceof T3CodeMcpError && (preflight && error.beforeSpawn || !preflight)) throw error
    if (error instanceof T3ReceiptError) throw new T3CodeMcpError(error.code, error.message,
      error.code === 't3_launch_key_conflict')
    throw new T3CodeMcpError(preflight ? 't3_catalog_unavailable' : 't3_launch_unconfirmed',
      preflight ? 'T3 Code could not verify live launch capabilities.' : 'Retry with the original launch key.', preflight)
  }
}

const readOnlyToolNames = new Set(['t3_list_sessions', 't3_thread_list', 't3_thread_show'])
const stdioTools = [...tools.filter(tool => readOnlyToolNames.has(tool.name)), ...scopedTools]

export const serveT3CodeMcp = async (): Promise<void> => {
  const transport = new StdioServerTransport()
  const stopping = new AbortController()
  const server = new Server({ name: 'nessie-t3-code', version: STANDALONE_T3_BRIDGE_VERSION },
    { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: stdioTools }))
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    try {
      const name = request.params.name
      const args = (request.params.arguments ?? {}) as Record<string, unknown>
      if (readOnlyToolNames.has(name)) {
        const signal = AbortSignal.any([extra.signal, stopping.signal])
        return textResult(await callT3CodeMcpTool({ name, args, signal }))
      }
      const result = await callScopedT3Tool(name, args,
        request.params._meta?.[STANDALONE_T3_AUTHORITY_META])
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    } catch (error) {
      const code = error instanceof T3CodeMcpError ? error.code : 't3_unavailable'
      const message = error instanceof Error ? error.message : 'T3 Code is unavailable.'
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code, message,
        ...(error instanceof T3CodeMcpError && error.beforeSpawn ? { startPhase: 'refused_before_spawn' } : {}),
      }) }] }
    }
  })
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
