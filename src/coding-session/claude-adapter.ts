import { CodingModelIdSchema } from '@nessie/executor-protocol'
import type { CodingAgentLaunch } from './config.js'
import { claudeCodingPrincipal } from './profile-identity.js'
import { CODING_EVENT_LIMITS, exitCodeFromToolResult, looksLikeTestCommand, type Projector } from './projection.js'
import { claudeFileDiff, claudePromptOf, type ClaudePrompt } from './claude-requests.js'
import { AGENT_SESSION_ID_PATTERN, type CodingEventBody, type CodingSessionResult } from './types.js'
import { createTranscriptStream } from './transcript-stream.js'
import type { TranscriptDraft } from './transcript-log.js'

/**
 * Claude Code's `-p` stream-json protocol, as verified against 2.1.280
 * (the probe transcripts are summarised in docs/executor-protocol/host-coding-sessions.md).
 *
 * This module is pure: it builds the argv, encodes what we write to stdin and
 * folds each stdout line into projected events plus the few signals the driver
 * acts on. The process itself belongs to `claude-driver.ts`.
 */

/** Appended to Claude's system prompt: who is driving and what a turn should end with. */
export const CLAUDE_APPENDED_SYSTEM_PROMPT = [
  'A Nessie agent is driving this session on behalf of the machine\'s owner.',
  'There is no person at this terminal: the owner answers questions and permission prompts from Nessie,',
  'sometimes after a while, and may decline them.',
  'When you need a secret such as an API key or a token, ask for it with the request_secret tool,',
  'which saves it to a file you name; never ask for one in chat.',
  'Work in your own git worktree rather than on the checked-out branch, and commit and push as your instructions say.',
  'End each turn with a short summary of what you did and what you need.',
].join(' ')

const INITIALIZE_ID = 'nessie-initialize'
const INTERRUPT_ID = 'nessie-interrupt'
const END_ID = 'nessie-end-session'

/**
 * The option the Agent SDK passes to have permission prompts sent over stdio.
 * Claude Code's `--help` does not list it (`--permission-prompts host`, which
 * it does list, names it), so the capability check requires the latter.
 */
export const CLAUDE_PROMPT_TOOL_ARGUMENTS = ['--permission-prompt-tool', 'stdio'] as const

export const claudeArguments = (
  agent: CodingAgentLaunch,
  input: {
    sessionId: string; resume: boolean; maxBudgetUsd?: number
    mcpServer?: { name: string; command: string; args: string[] }
  },
): string[] => [
  ...agent.command.slice(1),
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages',
  input.resume ? '--resume' : '--session-id', input.sessionId,
  // Verified on 2.1.319: a prompt arrives as a `can_use_tool` control request,
  // which the host turns into a request for the owner (`claude-requests.ts`).
  '--permission-prompts', 'host', ...CLAUDE_PROMPT_TOOL_ARGUMENTS,
  ...(agent.permissionMode === undefined ? [] : ['--permission-mode', agent.permissionMode]),
  ...(agent.allowedTools.length === 0 ? [] : ['--allowedTools', ...agent.allowedTools]),
  ...(agent.disallowedTools.length === 0 ? [] : ['--disallowedTools', ...agent.disallowedTools]),
  ...(agent.model === undefined ? [] : ['--model', agent.model]),
  // The session's own choice from the owner's list; the capability check then requires the flag.
  ...(agent.effort === undefined ? [] : ['--effort', agent.effort]),
  ...(input.maxBudgetUsd === undefined ? [] : ['--max-budget-usd', String(input.maxBudgetUsd)]),
  ...agent.args,
  // Variadic, so it goes right before another option: the session's `request_secret` server, beside the owner's own.
  ...(input.mcpServer === undefined ? [] : ['--mcp-config', JSON.stringify({ mcpServers: {
    [input.mcpServer.name]: { type: 'stdio', command: input.mcpServer.command, args: input.mcpServer.args },
  } })]),
  '--append-system-prompt', CLAUDE_APPENDED_SYSTEM_PROMPT,
]

const line = (value: unknown): string => `${JSON.stringify(value)}\n`

export const claudeUserLine = (uuid: string, text: string): string => line({
  type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null, session_id: '',
})

export const claudeControlLine = (subtype: 'initialize' | 'interrupt' | 'end_session'): string => line({
  type: 'control_request',
  request_id: subtype === 'initialize' ? INITIALIZE_ID : subtype === 'interrupt' ? INTERRUPT_ID : END_ID,
  request: { subtype },
})

/** The answer to a control request this host does not serve. */
export const claudeUnsupportedLine = (requestId: string): string => line(
  { type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'unsupported' } },
)

export type ClaudeSignals = {
  resolvedModel?: string
  events: CodingEventBody[]
  ready?: true
  initializeFailed?: ClaudeInitializationFailure
  interruptAcknowledged?: true
  /** How many background tasks run now, whenever that changes. */
  backgroundTasks?: number
  endAcknowledged?: true
  agentSessionId?: string
  providerFailure?: string
  /** The agent is working on a turn, whether or not we asked it to. */
  active?: true
  turnFinished?: CodingSessionResult
  /** A permission prompt or question, for the owner. */
  prompt?: ClaudePrompt
  /** A control request this host does not serve. */
  unsupportedControlRequest?: string
  /** The CLI withdrew a prompt it had sent. */
  cancelledControlRequest?: string
  test?: { command: string; exitCode: number | null }
}

export type ClaudeStreamState = {
  accept: (line: string) => ClaudeSignals
  noteSent: (uuid: string) => void
  busy: () => boolean
  backgroundTasks: () => number
  /** What this process has spent so far: the CLI's own running total. */
  processCostUsd: () => number
}

const record = (value: unknown): value is Record<string, unknown> => (
  !!value && typeof value === 'object' && !Array.isArray(value)
)

type ClaudeInitializationFailure = 'agent_exited' | 'agent_connection_unverified' | 'agent_connection_changed'

export const claudeInitializationFailure = (
  initialization: unknown, projector: Projector, profileIdentity: string | undefined,
  observeProfileIdentity?: (principal: string) => void,
): ClaudeInitializationFailure | undefined => {
  const account = record(initialization) && record(initialization.account) ? initialization.account : {}
  projector.redact([account.email, account.organization])
  const principal = claudeCodingPrincipal(initialization)
  if (profileIdentity !== undefined) {
    if (!principal) return 'agent_connection_unverified'
    if (principal !== profileIdentity) return 'agent_connection_changed'
  }
  if (principal) observeProfileIdentity?.(principal)
  return undefined
}

const DROPPED_TYPES = new Set(['rate_limit_event', 'stream_event', 'keep_alive'])

/** The uuids an interrupt answer says are still queued; its entries are ids or records carrying one. */
const stillQueued = (response: Record<string, unknown>): Set<string> => {
  const answer = record(response.response) ? response.response : {}
  const entries = Array.isArray(answer.still_queued) ? answer.still_queued : []
  return new Set(entries.flatMap((entry: unknown) => {
    if (typeof entry === 'string') return [entry]
    if (!record(entry)) return []
    const uuid = entry.uuid ?? entry.command_uuid
    return typeof uuid === 'string' ? [uuid] : []
  }))
}

/**
 * Turn accounting. Messages and results do not map one to one: two messages
 * written back to back become one turn, a follow-up written during a tool call
 * folds into the running turn, and a finished background task starts a turn
 * nobody asked for. So a turn is finished once a result has arrived and no
 * message of ours is still queued. A command that had *started* when the
 * result arrived was part of that turn, however late its `completed`
 * lifecycle event turns up.
 *
 * Background tasks do not hold a turn open: a dev server or a watcher runs
 * for as long as the agent lives, and a turn waiting on one would never end.
 * Their count is reported instead, and the turn one of them starts when it
 * finishes is reported as its own. An interrupt cancels the messages still
 * waiting to start, except those its answer lists as still queued, so a
 * message the CLI dropped never keeps the session busy.
 */
export const createClaudeStreamState = (
  projector: Projector, profileIdentity?: string, observeProfileIdentity?: (principal: string) => void,
): ClaudeStreamState => {
  const stream = createTranscriptStream(projector)
  const fileEdits = new Map<string, TranscriptDraft>()
  let messageId: string | undefined
  const commands = new Map<string, 'sent' | 'queued' | 'started'>()
  const toolNames = new Map<string, string>()
  const testCommands = new Map<string, string>()
  let backgroundTasks = 0
  let active = false
  let pendingResult: CodingSessionResult | undefined
  let turnFailure: string | undefined
  let processCostUsd = 0
  let lastInit = ''

  const finish = (signals: ClaudeSignals): void => {
    if (!pendingResult || commands.size > 0) return
    signals.turnFinished = pendingResult
    pendingResult = undefined
    turnFailure = undefined
    active = false
    toolNames.clear()
    testCommands.clear()
    fileEdits.clear()
    stream.clear()
  }

  const acceptSystem = (event: Record<string, unknown>, signals: ClaudeSignals): void => {
    if (event.subtype === 'init') {
      if (typeof event.session_id === 'string') signals.agentSessionId = event.session_id
      const reported = CodingModelIdSchema.safeParse(event.model).data
      if (reported) signals.resolvedModel = reported
      const model = projector.line(event.model, 100)
      const permissionMode = projector.line(event.permissionMode, 40)
      if (`${model}|${permissionMode}` !== lastInit) {
        lastInit = `${model}|${permissionMode}`
        signals.events.push({ kind: 'system', subtype: 'init', ...(model ? { model } : {}), ...(permissionMode ? { permissionMode } : {}) })
      }
      signals.active = true
      active = true
      return
    }
    if (event.subtype === 'permission_denied') {
      signals.events.push({ kind: 'system', subtype: 'permission_denied', tool: projector.line(event.tool_name, 80) })
      return
    }
    if (event.subtype === 'task_notification') {
      signals.events.push({ kind: 'system', subtype: 'task', message: projector.line(event.summary, CODING_EVENT_LIMITS.tool) })
      return
    }
    if (event.subtype === 'background_tasks_changed' && Array.isArray(event.tasks)) {
      backgroundTasks = event.tasks.length
      signals.backgroundTasks = backgroundTasks
    }
    // status, thinking_tokens, task_started, task_updated and the rest carry
    // nothing the supervisor reads, and some carry host paths.
  }

  const acceptAssistant = (event: Record<string, unknown>, signals: ClaudeSignals): void => {
    if (event.error === 'authentication_failed' || event.error === 'oauth_org_not_allowed'
      || event.error === 'cloud_credential_error') turnFailure = 'agent_not_logged_in'
    if (event.error === 'rate_limit') turnFailure = 'agent_quota_exhausted'
    if (turnFailure) signals.providerFailure = turnFailure
    const reported = record(event.message) && CodingModelIdSchema.safeParse(event.message.model).data
    if (reported) signals.resolvedModel = reported
    const message = record(event.message) ? event.message : {}
    const content = Array.isArray(message.content) ? message.content : []
    for (const [index, block] of content.entries()) {
      if (!record(block)) continue
      const key = `${String(message.id)}:${index}`
      if (block.type === 'text') {
        const text = projector.text(block.text, CODING_EVENT_LIMITS.assistant)
        if (text) signals.events.push({ kind: 'assistant', text,
          transcript: [stream.finish(key,
            { kind: 'message', role: 'assistant', text: projector.transcript(block.text) })] })
      } else if (block.type === 'thinking') {
        signals.events.push({ kind: 'transcript', transcript: [stream.finish(key,
          { kind: 'thinking', text: projector.transcript(block.thinking) })] })
      } else if (block.type === 'tool_use' && typeof block.name === 'string') {
        const name = projector.line(block.name, 80)
        if (typeof block.id === 'string') toolNames.set(block.id, name)
        const summary = projector.toolInput(block.name, block.input)
        const input = record(block.input) ? block.input : undefined
        const diff = input && ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'].includes(block.name)
          ? claudeFileDiff(input, projector.transcript) : undefined
        if (diff !== undefined && input && typeof block.id === 'string') {
          fileEdits.set(block.id, { kind: 'file_change', text: projector.transcript(diff),
            name: projector.transcript(input.file_path ?? input.notebook_path).slice(0, 160) })
        }
        signals.events.push({ kind: 'tool', name, summary, transcript: [{ kind: 'tool_call', name,
          text: projector.transcript(block.input) }] })
        const command = record(block.input) ? block.input.command : undefined
        if (typeof block.id === 'string' && typeof command === 'string' && looksLikeTestCommand(command)) {
          testCommands.set(block.id, summary)
        }
      }
    }
    signals.active = true
    active = true
  }

  const acceptUser = (event: Record<string, unknown>, signals: ClaudeSignals): void => {
    const message = record(event.message) ? event.message : {}
    if (event.isReplay === true) {
      // The echo proves the CLI took the message into a turn, lifecycle event or not.
      const uuid = typeof event.uuid === 'string' && commands.has(event.uuid) ? event.uuid : undefined
      if (uuid) commands.set(uuid, 'started')
      const content = message.content
      const text = typeof content === 'string' ? content : Array.isArray(content)
        ? content.map((block: unknown) => (record(block) && typeof block.text === 'string' ? block.text : '')).join('\n')
        : ''
      const input = uuid && AGENT_SESSION_ID_PATTERN.test(uuid) ? { inputId: uuid } : {}
      signals.events.push({ kind: 'user', text: projector.text(text, CODING_EVENT_LIMITS.user),
        ...input,
        transcript: [{ kind: 'message', role: 'user', text: projector.transcript(text), ...input }] })
      return
    }
    if (!Array.isArray(message.content)) return
    for (const block of message.content) {
      if (!record(block) || block.type !== 'tool_result') continue
      const id = typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
      const isError = block.is_error === true
      const name = toolNames.get(id)
      const edit = fileEdits.get(id)
      fileEdits.delete(id)
      signals.events.push({
        kind: 'tool_result',
        ...(name ? { name } : {}),
        summary: projector.toolResult(block.content, isError),
        transcript: [{ kind: 'tool_result', name, text: projector.transcript(block.content), isError },
          ...(!isError && edit ? [edit] : [])],
        ...(isError ? { isError: true as const } : {}),
      })
      const command = testCommands.get(id)
      if (command !== undefined) signals.test = { command, exitCode: exitCodeFromToolResult(block.content, isError) }
    }
  }

  const acceptDelta = (event: Record<string, unknown>, signals: ClaudeSignals): void => {
    const inner = event.event
    if (!record(inner)) return
    if (inner.type === 'message_start' && record(inner.message) && typeof inner.message.id === 'string') {
      messageId = inner.message.id
    } else if (messageId && inner.type === 'content_block_delta'
      && typeof inner.index === 'number' && record(inner.delta)) {
      const key = `${messageId}:${inner.index}`
      const thinking = inner.delta.type === 'thinking_delta'
      const delta = thinking ? inner.delta.thinking : inner.delta.type === 'text_delta' ? inner.delta.text : undefined
      if (typeof delta === 'string') signals.events.push({
        kind: 'transcript', transcript: stream.delta(key, delta, thinking ? 'thinking' : 'message'),
      })
    }
  }

  const acceptResult = (event: Record<string, unknown>, signals: ClaudeSignals): void => {
    if (event.startup_failure_reason === 'cwd_unavailable') signals.providerFailure = 'folder_unreachable'
    if (event.startup_failure_reason === 'gateway_signin_required') signals.providerFailure = 'agent_not_logged_in'
    const total = typeof event.total_cost_usd === 'number' ? event.total_cost_usd : undefined
    const costUsd = total === undefined ? undefined : Math.max(0, Math.round((total - processCostUsd) * 1e6) / 1e6)
    if (total !== undefined) processCostUsd = total
    const origin = record(event.origin) && typeof event.origin.kind === 'string' ? projector.line(event.origin.kind, 40) : undefined
    const errors = event.is_error === true && Array.isArray(event.errors)
      ? event.errors.filter((value): value is string => typeof value === 'string').slice(0, 5).join('\n') : undefined
    const models = record(event.modelUsage) ? Object.entries(event.modelUsage).filter(([, usage]) =>
      record(usage) && typeof usage.outputTokens === 'number' && usage.outputTokens > 0).map(([model]) => model) : []
    const confirmed = event.subtype === 'success' && event.is_error === false && models.length === 1
      && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(models[0]!)
    const result: CodingSessionResult = {
      text: projector.text(errors, CODING_EVENT_LIMITS.result)
        || projector.text(event.result, CODING_EVENT_LIMITS.result),
      isError: event.is_error === true,
      subtype: projector.line(event.subtype, 60) || 'unknown',
      ...(confirmed ? { providerModel: models[0] } : {}),
      ...(typeof event.num_turns === 'number' ? { turns: event.num_turns } : {}),
      ...(costUsd === undefined ? {} : { costUsd }),
      ...(typeof event.duration_ms === 'number' ? { durationMs: event.duration_ms } : {}),
      permissionDenials: projector.denials(event.permission_denials),
      ...(origin ? { origin } : {}),
    }
    signals.events.push({ kind: 'result', ...result })
    const answered = Array.isArray(event.user_message_uuids) ? event.user_message_uuids : [event.user_message_uuid]
    for (const uuid of answered) if (typeof uuid === 'string') commands.delete(uuid)
    if (result.isError && turnFailure === 'agent_not_logged_in') commands.clear()
    for (const [uuid, state] of commands) if (state === 'started') commands.delete(uuid)
    pendingResult = result
    finish(signals)
  }

  return {
    noteSent: (uuid) => {
      commands.set(uuid, 'sent')
      active = true
    },
    busy: () => active || commands.size > 0 || pendingResult !== undefined,
    backgroundTasks: () => backgroundTasks,
    processCostUsd: () => processCostUsd,
    accept: (text) => {
      const signals: ClaudeSignals = { events: [] }
      let event: unknown
      try {
        event = JSON.parse(text)
      } catch {
        return signals
      }
      if (!record(event) || typeof event.type !== 'string') return signals
      switch (event.type) {
        case 'control_response': {
          const response = record(event.response) ? event.response : {}
          if (response.request_id === INITIALIZE_ID) {
            const failure = response.subtype === 'success'
              ? claudeInitializationFailure(response.response, projector, profileIdentity, observeProfileIdentity)
              : profileIdentity === undefined ? 'agent_exited' : 'agent_connection_unverified'
            if (failure) signals.initializeFailed = failure
            else signals.ready = true
          }
          if (response.request_id === INTERRUPT_ID) {
            signals.interruptAcknowledged = true
            const kept = stillQueued(response)
            let cancelled = 0
            for (const [uuid, state] of commands) {
              if (state === 'started' || kept.has(uuid)) continue
              commands.delete(uuid)
              cancelled += 1
            }
            if (cancelled > 0) {
              signals.events.push({ kind: 'system', subtype: 'cancelled', message: `${cancelled} message(s) had not started and were cancelled by the interrupt.` })
            }
            finish(signals)
          }
          if (response.request_id === END_ID) signals.endAcknowledged = true
          break
        }
        case 'control_request': {
          if (typeof event.request_id !== 'string') break
          const prompt = claudePromptOf(event)
          if (prompt) {
            signals.prompt = prompt
            signals.events.push({ kind: 'system', subtype: 'permission_request', tool: projector.line(prompt.toolName, 80) })
          } else signals.unsupportedControlRequest = event.request_id
          break
        }
        case 'control_cancel_request':
          if (typeof event.request_id === 'string') signals.cancelledControlRequest = event.request_id
          break
        case 'system':
          acceptSystem(event, signals)
          break
        case 'command_lifecycle': {
          const uuid = typeof event.command_uuid === 'string' ? event.command_uuid : undefined
          if (!uuid || !commands.has(uuid)) break
          if (event.state === 'completed') commands.delete(uuid)
          else if (event.state === 'queued' && commands.get(uuid) !== 'started') commands.set(uuid, 'queued')
          else if (event.state === 'started') {
            commands.set(uuid, 'started')
            signals.active = true
            active = true
          }
          finish(signals)
          break
        }
        case 'assistant':
          acceptAssistant(event, signals)
          break
        case 'stream_event':
          acceptDelta(event, signals)
          break
        case 'user':
          acceptUser(event, signals)
          break
        case 'result':
          acceptResult(event, signals)
          break
        default:
          if (!DROPPED_TYPES.has(event.type)) {
            signals.events.push({ kind: 'system', subtype: 'unrecognized', message: projector.line(event.type, 80) })
          }
      }
      return signals
    },
  }
}
