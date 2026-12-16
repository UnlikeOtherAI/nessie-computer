import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { ExecutorStandaloneT3AuthoritySchema, STANDALONE_T3_AUTHORITY_META,
  STANDALONE_T3_BRIDGE_VERSION } from '@nessie/executor-protocol'
import { z } from 'zod'
import { readLocalT3Sessions } from './t3-local-sessions.js'
import { requestedT3Options, resolveT3Options, t3CheckoutObservation, t3CheckoutProjects, t3LaunchObservation,
  unknownT3Observation, withT3Read, type WithT3Read } from './t3-code-catalog.js'
import { launchT3Once, receiptHash, T3ReceiptError } from './t3-code-receipts.js'
import { toolOnPath } from './dev-host-telemetry.js'

const execFileAsync = promisify(execFile)
const MAX_OUTPUT_BYTES = 256 * 1024
const CLI_TIMEOUT_MS = 60_000
const projectScopeFields = { projectId: { type: 'string', format: 'uuid', description: 'Approved Nessie project.' },
  repository: { type: 'string', description: 'Verified repository in the Nessie project, if it has several.' } }

export const EXECUTOR_T3_CODE_MCP_SERVER_NAME = 't3-code'

const tools = [
  {
    name: 't3_list_sessions',
    description: 'List active, working, snoozed, and settled T3 Code sessions on this computer with project, status, model, and PR metadata.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        section: { type: 'string', enum: ['all', 'pinned', 'active', 'working', 'snoozed', 'settled'] },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
  },
  {
    name: 't3_thread_list',
    description: 'List threads for a project on this computer’s T3 Code server.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        project: { type: 'string', minLength: 1, maxLength: 500, description: 'Project ID or path inside the project.' },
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
        threadId: { type: 'string', minLength: 1, maxLength: 512 },
        messages: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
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
        baseRef: { type: 'string', minLength: 1, maxLength: 200 } } },
  },
  {
    name: 't3_thread_start',
    description: 'Start a new T3 Code thread in a project with an initial message.',
    inputSchema: {
      type: 'object' as const,
      additionalProperties: false,
      required: ['projectId', 'project', 'message', 'requestKey'],
      properties: {
        ...projectScopeFields,
        project: { type: 'string', minLength: 1, maxLength: 200, description: 'Local T3 project ID.' },
        requestKey: { type: 'string', format: 'uuid', description: 'Keep this key for retries of the same launch.' },
        message: { type: 'string', minLength: 1, maxLength: 32_000 },
        title: { type: 'string', minLength: 1, maxLength: 200 },
        provider: { type: 'string', minLength: 1, maxLength: 80 },
        model: { type: 'string', minLength: 1, maxLength: 120 },
        effort: { type: 'string', minLength: 1, maxLength: 64, description: 'An advertised reasoning effort for the chosen model.' },
        options: { type: 'object', maxProperties: 32,
          additionalProperties: { type: ['string', 'boolean'] },
          description: 'Exact option IDs and values advertised for the chosen model.' },
        worktree: { type: 'string', minLength: 1, maxLength: 200 },
        requires: { type: 'array', maxItems: 32, items: { type: 'string', pattern: '^[a-z][a-z0-9.-]{0,39}$' },
          description: 'Required tool names checked on the Computer before launch.' },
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

export class T3CodeMcpError extends Error {
  override readonly name = 'T3CodeMcpError'
  constructor(readonly code: string, message?: string, readonly beforeSpawn = false) {
    super(message ?? code)
  }
}

const nonEmptyString = (value: unknown, max: number, field: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new T3CodeMcpError('invalid_arguments', `Invalid ${field}.`, true)
  }
  return value
}

/**
 * Resolve a direct native executable for the T3 CLI without ever invoking a shell.
 * On Windows, T3 installs a `.cmd` shim (e.g. `"C:\...\t3.exe" %*`); parse the
 * referenced `.exe` directly and fail closed if the shim cannot be resolved.
 */
export const resolveDirectT3Executable = (
  cliPath: string,
  platform: NodeJS.Platform = process.platform,
): string => {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/iu.test(cliPath)) return cliPath
  let content: string
  try {
    if (statSync(cliPath).size > 4096) {
      throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Refusing to run oversized Windows command shim.')
    }
    content = readFileSync(cliPath, 'utf8')
  } catch (error) {
    if (error instanceof T3CodeMcpError) throw error
    throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Unable to read Windows T3 CLI shim.')
  }
  const lines = content
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !/^@echo\s+off$/iu.test(line))
  if (lines.length !== 1) {
    throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Refusing to run multi-statement Windows command shim.')
  }
  const match = /^"([^"\r\n]+\.exe)"\s+%\*$/iu.exec(lines[0]!) ?? /^([^\s"\r\n]+\.exe)\s+%\*$/iu.exec(lines[0]!)
  const target = match?.[1]?.trim()
  if (!target || target.includes('%') || !isAbsolute(target)) {
    throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Refusing to run unresolved Windows command shim.')
  }
  const resolved = resolve(target)
  if (!/\.exe$/iu.test(resolved) || !existsSync(resolved)) {
    throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Resolved T3 executable does not exist.')
  }
  return resolved
}

const runT3Cli = async (cliPath: string, args: string[]): Promise<unknown> => {
  const program = resolveDirectT3Executable(cliPath)
  try {
    const { stdout } = await execFileAsync(program, args, {
      shell: false,
      windowsHide: true,
      timeout: CLI_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT_BYTES,
      encoding: 'utf8',
    })
    const trimmed = stdout.trim()
    if (!trimmed) return { ok: true }
    try {
      return JSON.parse(trimmed) as unknown
    } catch {
      return { text: trimmed }
    }
  } catch {
    throw new T3CodeMcpError('t3_cli_failed', 'T3 CLI rejected the request or did not answer.')
  }
}

export const callT3CodeMcpTool = async (input: {
  name: string
  args: Record<string, unknown>
  cliPath?: string
  readSessions?: typeof readLocalT3Sessions
  withRead?: WithT3Read
  runCli?: (cliPath: string, args: string[]) => Promise<unknown>
}): Promise<unknown> => {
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

  if (input.name === 't3_list_sessions') {
    const section = input.args.section === undefined ? 'all' : nonEmptyString(input.args.section, 32, 'section')
    const limit = input.args.limit === undefined ? 50 : Number(input.args.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new T3CodeMcpError('invalid_arguments', 'Invalid limit.')
    }
    const sample = await (input.readSessions ?? readLocalT3Sessions)()
    if (!sample) throw new T3CodeMcpError('t3_server_not_running', 'No running local T3 Code server was detected.')
    if (sample === 'busy') throw new T3CodeMcpError('t3_database_busy', 'T3 Code database is busy; retry shortly.')
    const rows = section === 'all'
      ? sample.rows
      : sample.rows.filter(row => (row.section ?? (row.running ? 'working' : 'active')) === section)
    return { environmentId: sample.environmentId, total: rows.length, rows: rows.slice(0, limit) }
  }

  if (input.name === 't3_thread_list') {
    const args = ['thread', 'list', '--json']
    if (input.args.project !== undefined) {
      args.push('--project', nonEmptyString(input.args.project, 500, 'project'))
    }
    return run(cli, args)
  }

  if (input.name === 't3_thread_show') {
    const threadId = nonEmptyString(input.args.threadId, 512, 'threadId')
    const args = ['thread', 'show', '--json']
    if (input.args.messages !== undefined) {
      const count = Number(input.args.messages)
      if (!Number.isInteger(count) || count < 1 || count > 100) {
        throw new T3CodeMcpError('invalid_arguments', 'Invalid messages count.')
      }
      args.push('--messages', String(count))
    }
    args.push('--', threadId)
    return run(cli, args)
  }

  if (input.name === 't3_thread_start') {
    const project = nonEmptyString(input.args.project, 500, 'project')
    const message = nonEmptyString(input.args.message, 32_000, 'message')
    const args = ['thread', 'start', '--json']
    if (input.args.title !== undefined) args.push('--title', nonEmptyString(input.args.title, 200, 'title'))
    const provider = input.args.provider === undefined ? undefined : nonEmptyString(input.args.provider, 80, 'provider')
    const model = input.args.model === undefined ? undefined : nonEmptyString(input.args.model, 120, 'model')
    if (provider) args.push('--provider', provider)
    if (model) args.push('--model', model)
    if (input.args.worktree !== undefined) args.push('--worktree', nonEmptyString(input.args.worktree, 200, 'worktree'))
    if (input.args.branch !== undefined) args.push('--branch', nonEmptyString(input.args.branch, 200, 'branch'))
    const effort = input.args.effort === undefined ? undefined : nonEmptyString(input.args.effort, 64, 'effort')
    const options = requestedT3Options.safeParse(input.args.options === undefined ? {} : input.args.options)
    if (!options.success) throw new T3CodeMcpError('invalid_arguments', 'Invalid model options.')
    const hasExplicitOptions = effort !== undefined || Object.keys(options.data).length > 0
    if (hasExplicitOptions && (!provider || !model)) {
      throw new T3CodeMcpError('invalid_arguments', 'Model options require an explicit provider and model.')
    }
    const launch = (selected: Record<string, string | boolean>) => run(cli, [...args,
      ...Object.entries(selected).flatMap(([key, value]) => ['--option', key + '=' + String(value)]),
      '--', project, message])
    if (!hasExplicitOptions) {
      const result = await launch({})
      const observed = result && typeof result === 'object' && 'runId' in result && typeof result.runId === 'string'
        ? await read(cli, run, call => t3LaunchObservation(result, call)).catch(() => unknownT3Observation)
        : unknownT3Observation
      return { ...(result && typeof result === 'object' ? result : {}),
        configured: { provider: provider ?? 'unknown', model: model ?? 'unknown', options: 'unknown' },
        observed }
    }
    let readingCatalogue = true
    try {
      return await read(cli, run, async call => {
        const selected = resolveT3Options(await call('orchestrator_capabilities', {}), provider!, model!, options.data, effort)
        if (!selected) throw new T3CodeMcpError('invalid_model_option', 'The provider or model did not advertise those options.')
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
    const threadId = nonEmptyString(input.args.threadId, 512, 'threadId')
    const message = nonEmptyString(input.args.message, 32_000, 'message')
    return run(cli, ['thread', 'send', '--json', '--', threadId, message])
  }

  throw new T3CodeMcpError('unsupported_tool', `Unknown tool: ${input.name}`)
}

const scopedStart = z.object({
  project: z.string().min(1).max(200), message: z.string().trim().min(1).max(32000),
  requestKey: z.string().uuid().transform(key => key.toLowerCase()),
  title: z.string().trim().min(1).max(200).optional(),
  provider: z.string().min(1).max(80).optional(), model: z.string().min(1).max(120).optional(),
  effort: z.string().min(1).max(64).optional(), options: requestedT3Options.optional(),
  worktree: z.string().min(1).max(200).optional(),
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
    return await read(cli, run, async call => {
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
      let observation = unknownT3Observation
      const receipt = await launchT3Once({ key, intent, projectId: project, call, directory: deps.receiptDirectory,
        reconcileOnly: authority.reconcileOnly,
        launch: async (branch, marker) => {
          const raw = await run(cli, ['thread', 'start', '--json', '--worktree', checkout.baseCommit!,
            '--title', (start.title ?? 'Nessie development').slice(0, 110) + ' ' + marker, '--branch', branch,
            ...(start.provider ? ['--provider', start.provider] : []), ...(start.model ? ['--model', start.model] : []),
            ...Object.entries(selected).flatMap(([key, value]) => ['--option', key + '=' + String(value)]),
            '--', project, start.message])
          // Observe only a fresh launch. Use evidence that arrives while its durable receipt is written.
          void t3LaunchObservation(raw, call).then(value => { observation = value }, () => undefined)
          return raw
        } })
      return { threadId: receipt.threadId, runId: receipt.runId ?? null,
        branch: receipt.branch, baseRef: base, configured, observed: receipt.runId ? {
          executedModel: receipt.executedModel ?? observation.executedModel,
          effort: receipt.executedEffort ?? observation.effort,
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

export const serveT3CodeMcp = async (): Promise<void> => {
  const server = new Server({ name: 'nessie-t3-code', version: STANDALONE_T3_BRIDGE_VERSION },
    { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.filter(tool =>
    ['t3_project_checkout', 't3_thread_start', 'orchestrator_capabilities'].includes(tool.name)) }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const result = await callScopedT3Tool(request.params.name, request.params.arguments ?? {},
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
  await server.connect(new StdioServerTransport())
}
