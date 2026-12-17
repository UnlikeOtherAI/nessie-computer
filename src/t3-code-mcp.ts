import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { readLocalT3Sessions } from './t3-local-sessions.js'

const execFileAsync = promisify(execFile)
const MAX_OUTPUT_BYTES = 256 * 1024
const CLI_TIMEOUT_MS = 60_000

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

export class T3CodeMcpError extends Error {
  override readonly name = 'T3CodeMcpError'
  constructor(readonly code: string, message?: string) {
    super(message ?? code)
  }
}

const nonEmptyString = (value: unknown, max: number, field: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new T3CodeMcpError('invalid_arguments', `Invalid ${field}.`)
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
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 400) : 'T3 CLI failed.'
    throw new T3CodeMcpError('t3_cli_failed', detail)
  }
}

export const callT3CodeMcpTool = async (input: {
  name: string
  args: Record<string, unknown>
  cliPath?: string
  readSessions?: typeof readLocalT3Sessions
  runCli?: (cliPath: string, args: string[]) => Promise<unknown>
}): Promise<unknown> => {
  const cli = input.cliPath ?? process.env.T3_CLI_PATH ?? 't3'
  const run = input.runCli ?? runT3Cli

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
    if (input.args.provider !== undefined) args.push('--provider', nonEmptyString(input.args.provider, 80, 'provider'))
    if (input.args.model !== undefined) args.push('--model', nonEmptyString(input.args.model, 120, 'model'))
    if (input.args.worktree !== undefined) args.push('--worktree', nonEmptyString(input.args.worktree, 200, 'worktree'))
    if (input.args.branch !== undefined) args.push('--branch', nonEmptyString(input.args.branch, 200, 'branch'))
    args.push('--', project, message)
    return run(cli, args)
  }

  if (input.name === 't3_thread_send') {
    const threadId = nonEmptyString(input.args.threadId, 512, 'threadId')
    const message = nonEmptyString(input.args.message, 32_000, 'message')
    return run(cli, ['thread', 'send', '--json', '--', threadId, message])
  }

  throw new T3CodeMcpError('unsupported_tool', `Unknown tool: ${input.name}`)
}

export const serveT3CodeMcp = async (): Promise<void> => {
  const server = new Server({ name: 'nessie-t3-code', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const result = await callT3CodeMcpTool({
        name: request.params.name,
        args: (request.params.arguments ?? {}) as Record<string, unknown>,
      })
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    } catch (error) {
      const code = error instanceof T3CodeMcpError ? error.code : 't3_unavailable'
      const message = error instanceof Error ? error.message : 'T3 Code is unavailable.'
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code, message }) }] }
    }
  })
  await server.connect(new StdioServerTransport())
}
