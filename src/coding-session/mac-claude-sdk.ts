import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'

import {
  query, type Options, type SDKStartupFailureReason, type SDKUserMessage, type SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk/core'

import {
  agentFailureReason, AgentStartError, startAgentProcess, type AgentDriverContext, type AgentProcess,
} from './agent-process.js'
import { CLAUDE_APPENDED_SYSTEM_PROMPT, claudeInitializationFailure } from './claude-adapter.js'
import type { CodingAgentLaunch } from './config.js'
import { SessionEffectRefused, type SessionEffectAuthority } from './session-effect-authority.js'

const permissionModes = new Set<string>(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'])

/** Custom wrappers and CLI arguments keep the existing driver. */
export const supportsMacClaudeSdk = (agent: CodingAgentLaunch): boolean => (
  process.platform === 'darwin' && agent.command.length === 1 && agent.args.length === 0
  && (agent.permissionMode === undefined || permissionModes.has(agent.permissionMode))
)

type PendingPrompt = {
  text: string
  effect?: SessionEffectAuthority
  resolve: () => void
  reject: (error: unknown) => void
}

const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline })
  return { promise, resolve, reject }
}

const startupRefusal = (reason: SDKStartupFailureReason | undefined): AgentStartError | undefined => {
  if (reason === 'cwd_unavailable') return new AgentStartError('folder_unreachable', reason)
  if (reason === 'gateway_signin_required') return new AgentStartError('agent_not_logged_in', reason)
  return undefined
}

export const startMacClaudeSdk = (
  context: AgentDriverContext, sessionId: string, resume: boolean, onLine: (line: string) => void,
  launchEffect?: SessionEffectAuthority,
) => {
  const { agent, secretServer } = context
  const executable = agent.command[0]!
  const env = { ...context.env, CLAUDE_CODE_ENTRYPOINT: 'nessie-computer' }
  const prompts = new PassThrough({ objectMode: true })
  const stdout = new PassThrough()
  const events = new EventEmitter()
  const pending = new Map<string, PendingPrompt>()
  const processStarted = deferred<AgentProcess>()
  const inputFailed = deferred<never>()
  let closed = false
  let exited = false
  let exitCode: number | null = null
  let initializing = true
  let initialized = false
  let startupFailure: AgentStartError | undefined
  let processReady: Promise<AgentProcess> | undefined
  const abortPrompts = (error: unknown): void => {
    for (const prompt of pending.values()) prompt.reject(error)
    pending.clear()
  }

  // Only the SDK handshake and explicitly queued user messages can reach the guarded input lane.
  // Owner answers and lifecycle controls continue to use their original per-operation authority.
  const forward = async (line: string): Promise<void> => {
    const frame = JSON.parse(line) as {
      type?: string; uuid?: string; message?: { role?: string; content?: unknown };
      request?: { subtype?: string }
    }
    if (closed || !processReady) throw new SessionEffectRefused()
    const running = await processReady
    if (initializing && frame.type === 'control_request' && frame.request?.subtype === 'initialize') {
      initializing = false
      await running.write(line, launchEffect)
      return
    }
    const prompt = frame.type === 'user' && frame.uuid ? pending.get(frame.uuid) : undefined
    const content = frame.message?.content
    if (!initialized || !prompt || frame.message?.role !== 'user' || content !== prompt.text) {
      throw new SessionEffectRefused()
    }
    pending.delete(frame.uuid!)
    try {
      await running.write(line, prompt.effect)
      prompt.resolve()
    } catch (error) {
      prompt.reject(error)
      throw error
    }
  }
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, done) {
      void forward(chunk.toString('utf8')).then(() => done(), (error: Error) => done(error))
    },
  })
  // The SDK installs its own listener. Keep our listener for disposal races.
  stdin.on('error', (error) => {
    inputFailed.reject(error)
    abortPrompts(error)
  })
  void inputFailed.promise.catch(() => undefined)
  events.on('error', abortPrompts)

  const spawn = (options: SpawnOptions) => {
    if (processReady || options.cwd !== context.folder) throw new AgentStartError('agent_launch_failed')
    // The SDK puts JS entrypoints behind its Node executable. Use the installed
    // executable directly in either case, so its own interpreter and login apply.
    const args = options.command === executable ? options.args
      : options.args[0] === executable ? options.args.slice(1) : undefined
    if (!args) throw new AgentStartError('agent_launch_failed')
    processReady = startAgentProcess({ ...context, env }, [executable, ...args], (line) => {
      // The existing request book owns approval and question replies.
      let frame: { type?: string }
      try { frame = JSON.parse(line) as { type?: string } } catch { return }
      // Before initialization, only the SDK interprets result frames. No turn has been sent.
      if (initialized || frame?.type !== 'result') onLine(line)
      if (frame?.type !== 'control_request' && frame?.type !== 'control_cancel_request') stdout.write(`${line}\n`)
    }, launchEffect)
    processStarted.resolve(processReady)
    void processReady.then(
      (running) => running.exited.then(({ code }) => {
        exited = true
        exitCode = code
        abortPrompts(new AgentStartError(agentFailureReason(running.stderrTail())))
        stdout.end(() => setImmediate(() => events.emit('exit', code, null)))
      }),
      (error: unknown) => {
        stdout.end()
        events.emit('error', error)
      },
    )
    return {
      stdin, stdout, get killed() { return exited }, get exitCode() { return exitCode },
      // The guard and the driver's stop operation own process-tree cleanup.
      kill: () => false,
      on: events.on.bind(events), once: events.once.bind(events), off: events.off.bind(events),
    }
  }

  const sdk = query({ prompt: prompts as AsyncIterable<SDKUserMessage>, options: {
    cwd: context.folder, env,
    pathToClaudeCodeExecutable: executable, spawnClaudeCodeProcess: spawn,
    ...(resume ? { resume: sessionId } : { sessionId }),
    permissionPrompts: 'host', permissionPromptToolName: 'stdio',
    ...(agent.permissionMode === undefined ? {} : {
      permissionMode: agent.permissionMode as NonNullable<Options['permissionMode']>,
    }),
    ...(agent.permissionMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
    ...(agent.model ? { model: agent.model } : {}),
    ...(context.maxBudgetUsd === undefined ? {} : { maxBudgetUsd: context.maxBudgetUsd }),
    ...(secretServer ? { mcpServers: { [secretServer.name]: {
      type: 'stdio', command: secretServer.command, args: secretServer.args,
    } } } : {}),
    allowedTools: agent.allowedTools, disallowedTools: agent.disallowedTools,
    settingSources: ['user', 'project', 'local'], includePartialMessages: true,
    systemPrompt: { type: 'preset', preset: 'claude_code', append: CLAUDE_APPENDED_SYSTEM_PROMPT },
    extraArgs: { 'replay-user-messages': null, ...(agent.effort ? { effort: agent.effort } : {}) },
  } })
  const read = (async () => {
    for await (const message of sdk) {
      if (initialized || message.type !== 'result' || !('startup_failure_reason' in message) || !message.is_error) {
        continue
      }
      startupFailure = startupRefusal(message.startup_failure_reason)
      if (startupFailure) inputFailed.reject(startupFailure)
    }
  })().catch((error: unknown) => {
    if (!initialized && error instanceof Error && 'startupFailureReason' in error) {
      const reason = error.startupFailureReason as SDKStartupFailureReason | undefined
      startupFailure ??= startupRefusal(reason)
      if (startupFailure) inputFailed.reject(startupFailure)
    }
    abortPrompts(startupFailure ?? error)
  })
  const initialize = sdk.initializationResult().then((initialization) => {
    if (startupFailure) throw startupFailure
    const failure = claudeInitializationFailure(
      initialization, context.projector, context.profileIdentity, context.observeProfileIdentity,
    )
    if (failure) throw new AgentStartError(failure)
    initialized = true
  }, async (error: unknown) => {
    // An exit can reject initialization before the iterator has drained its last result.
    await read
    throw startupFailure ?? error
  })
  const ready = Promise.race([initialize, inputFailed.promise])
  void ready.catch((error: unknown) => { processStarted.reject(error) })
  return {
    ready,
    process: processStarted.promise,
    send: (text: string, uuid: string, effect?: SessionEffectAuthority): Promise<void> =>
      new Promise((resolve, reject) => {
        if (!initialized || closed || exited || pending.has(uuid)) { reject(new SessionEffectRefused()); return }
        pending.set(uuid, { text, effect, resolve, reject })
        const message: SDKUserMessage = {
          type: 'user', uuid: uuid as NonNullable<SDKUserMessage['uuid']>, session_id: '',
          message: { role: 'user', content: text }, parent_tool_use_id: null,
        }
        prompts.write(message)
      }),
    close: () => {
      if (closed) return
      closed = true
      abortPrompts(new SessionEffectRefused())
      prompts.end()
      sdk.close()
    },
  }
}
