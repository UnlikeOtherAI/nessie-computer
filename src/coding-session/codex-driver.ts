import { SessionEffectRefused, type SessionEffectAuthority } from './session-effect-authority.js'
import { CodingModelIdSchema } from '@nessie/executor-protocol'

import {
  agentFailureReason,
  AgentStartError,
  AgentProcessStopUnproved,
  startAgentProcess,
  type AgentDriver,
  type AgentDriverContext,
  type AgentProcess,
} from './agent-process.js'
import { CodexAppConnection, CodexRequestFailed, type CodexServerRequest } from './codex-app-connection.js'
import { codexAppServerArguments, codexPolicy, createCodexTurnState, type CodexSignals } from './codex-adapter.js'
import { planCodexRequest } from './codex-requests.js'
import { CODING_EVENT_LIMITS } from './projection.js'
import type { FileChange } from './request-drafts.js'
import { AGENT_SESSION_ID_PATTERN } from './types.js'
import { runCommand } from './agent-env.js'
import { codexCodingPrincipal } from './profile-identity.js'

/** Told to Codex beside its own instructions: who drives, and how to ask for a secret. */
export const CODEX_DEVELOPER_INSTRUCTIONS = [
  'A Nessie agent drives this session on behalf of the machine\'s owner, who is not at this terminal.',
  'The owner answers approvals and questions from Nessie, sometimes after a while, and may decline them.',
  'When you need a secret such as an API key or a token, call the request_secret tool, which saves it to a file',
  'you name; never ask for one in chat.',
].join(' ')

const CLOSE_GRACE_MS = 2_000
/** How long a secret request may wait on its owner before Codex gives up on the tool call. */
const SECRET_TOOL_TIMEOUT_SEC = 24 * 60 * 60

const delay = (ms: number): Promise<void> => new Promise((settle) => { setTimeout(settle, ms).unref() })

const record = (value: unknown): value is Record<string, unknown> => (
  !!value && typeof value === 'object' && !Array.isArray(value)
)

const TURN_SIGN_IN_REQUIRED = Symbol('turn sign-in required')
type TurnEnd = NonNullable<CodexSignals['turnEnded']>
type TurnStart = { acknowledgedId?: string; earlyEnd?: TurnEnd }

/** Git author and committer identities are local, reviewed workspace metadata. */
const redactGitIdentities = async (context: AgentDriverContext): Promise<void> => {
  const identities = await Promise.all(['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT'].map(name =>
    runCommand('git', ['var', name], { cwd: context.folder, env: context.env, timeoutMs: 1_000, maxBytes: 8_192 })))
  for (const identity of identities) {
    if (identity.code !== 0) continue
    const fields = /^([^<\r\n]+) <([^<>\r\n]+)> \d+ [+-]\d{4}$/u.exec(identity.stdout.trim())
    if (fields) context.projector.redact([fields[1]?.trim(), fields[2]])
  }
}

/**
 * One `codex app-server` per live host, holding the session's thread: the
 * first message starts it (`thread/start`), and a later process resumes it
 * (`thread/resume`). Each message is a `turn/start`; one sent while a turn
 * runs waits for that turn to end and starts its own next turn with its original
 * authority. Interrupt is `turn/interrupt`; Codex's own requests wait
 * for the owner (`codex-requests.ts`). Ending the process ends nothing the
 * thread remembers, so a session idle long enough loses only its process.
 */
export const createCodexDriver = (context: AgentDriverContext): AgentDriver => {
  const policy = codexPolicy(context.agent.args)
  const turn = createCodexTurnState(context.projector)
  let agent: AgentProcess | undefined
  let agentExit: Promise<void> | undefined
  let rpc: CodexAppConnection | undefined
  let threadId: string | undefined
  let starting: Promise<void> | undefined
  let turnActive = false
  let turnBeginning = false
  let turnId: string | undefined
  let turnStart: TurnStart | undefined
  let threadModel: string | undefined
  let turnModel: string | undefined
  const providerModel = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(value)
    ? value : undefined
  let threadProvider: unknown
  let interrupt: { reason?: string; sent: boolean; effect?: SessionEffectAuthority } | undefined
  let closing = false
  let ending = false
  let stopDebt: AgentProcessStopUnproved | undefined
  const replyFailed = (): void => {
    context.update({ status: 'interrupted', reason: 'provider_reply_unknown' })
    void stop().catch(() => context.log('Provider cleanup failed; retaining the process identity.'))
  }
  const queue: { text: string; uuid: string; effect?: SessionEffectAuthority }[] = []
  const fileChanges = new Map<string, FileChange[]>()
  /** Codex's request id â†’ the owner's request id, while it waits. */
  const asked = new Map<string | number, string>()

  const checkPrincipal = (identity: unknown): string | undefined => {
    const principal = codexCodingPrincipal(identity)
    if (context.profileIdentity) {
      if (!principal) throw new AgentStartError('agent_connection_unverified')
      if (principal !== context.profileIdentity) throw new AgentStartError('agent_connection_changed')
    }
    return principal
  }

  const readIdentity = (connection: CodexAppConnection, effect?: SessionEffectAuthority) =>
    connection.request('account/read', { refreshToken: false }, effect, context.profileIdentity ? 3_000 : 1_000)
      .catch((error: unknown) => {
        if (error instanceof CodexRequestFailed) return undefined
        throw error
      })

  const sendInterrupt = async (): Promise<void> => {
    if (!interrupt || interrupt.sent || !rpc || !threadId || !turnId) return
    const pending = interrupt
    await pending.effect?.consume()
    pending.effect?.assertLive()
    if (interrupt !== pending || !rpc || !threadId || !turnId) return
    interrupt.sent = true
    await rpc.request('turn/interrupt', { threadId, turnId }, pending.effect)
  }

  const withdrawAsked = async (status: 'cancelled' | 'expired', reason: string): Promise<void> => {
    for (const id of [...asked.values()]) await context.requests.withdraw(id, status, reason)
    asked.clear()
  }

  const finishTurn = async (ended: TurnEnd): Promise<void> => {
    turnStart = undefined
    const { status, signInRequired, ...result } = ended
    const model = context.state().resolvedModel
    const lastResult = { ...result, ...(model ? { resolvedModel: model } : {}) }
    // Whatever Codex still asked belongs to the turn that just ended.
    await withdrawAsked('expired', 'turn_ended')
    turnActive = false
    turnId = undefined
    context.emit({ kind: 'result', ...lastResult })
    const interrupted = status === 'interrupted' || interrupt !== undefined
    context.update({
      status: closing ? 'closed' : interrupted ? 'interrupted' : 'waiting_for_input',
      reason: interrupted ? interrupt?.reason : signInRequired ? 'agent_not_logged_in' : undefined,
      lastResult, turnStartedAt: undefined,
    })
    interrupt = undefined
    if (closing || queue.length === 0) return
    void drainQueue()
  }

  const drainQueue = async (): Promise<void> => {
    while (!closing && !turnActive && !turnBeginning && queue.length) {
      const next = queue.shift()!
      context.update({ queued: queue.length })
      try { await runTurn(next.text, next.uuid, next.effect) }
      catch (error) {
        const reason = error instanceof SessionEffectRefused ? 'session_authority_unavailable'
          : error instanceof AgentStartError ? error.reason : 'agent_exited'
        context.update({ status: 'interrupted', reason })
        // The bridge's immutable request intent remains available for reconciliation.
      }
    }
  }

  const serve = async (request: CodexServerRequest): Promise<void> => {
    const connection = rpc
    if (!connection) return
    const plan = planCodexRequest(request, {
      projector: context.projector, folder: context.isolated ? '/work' : context.folder, roots: context.roots,
      fileChanges: (itemId) => fileChanges.get(itemId) ?? [],
    })
    if (plan.kind === 'reply') { await connection.respond(request.id, plan.result); return }
    if (plan.kind === 'unsupported') return connection.respondError(request.id, 'This client does not serve that request.')
    const opened = context.requests.open(plan.draft, {
      verifyTicketPrincipal: async (requestId, effect) => {
        if (!context.profileIdentity || threadProvider !== 'openai' || rpc !== connection) {
          throw new AgentStartError('agent_connection_unverified')
        }
        checkPrincipal(await readIdentity(connection, effect))
        if (rpc !== connection || asked.get(request.id) !== requestId || !agent?.alive() || !turnActive
          || request.params.threadId !== threadId || request.params.turnId !== turnId) {
          throw new AgentStartError('agent_connection_unverified')
        }
      },
      answer: async (answer, effect) => {
        effect?.assertLive()
        asked.delete(request.id)
        const reply = plan.answer(answer)
        await connection.respond(request.id, reply.result, effect)
        // Feedback with a decline reaches the running turn, so the agent can change course.
        if (reply.feedback && threadId && turnId) {
          await connection.request('turn/steer', { threadId, expectedTurnId: turnId,
            input: [{ type: 'text', text: reply.feedback, text_elements: [] }] }, effect)
        }
        if (reply.stopsTurn) {
          interrupt ??= { sent: false, effect }
          void sendInterrupt().catch(() => context.log('Original interrupt intent requires reconciliation.'))
        }
      },
      withdraw: async (_status, reason) => {
        asked.delete(request.id)
        if (reason !== 'provider_cancelled' && agent?.alive()) await connection.respond(request.id, plan.withdraw())
      },
    })
    // A request the protocol cannot carry is turned down rather than left waiting on nobody.
    if (opened && request.method === 'item/tool/requestUserInput' && turnActive && turnId && threadId
      && request.params.turnId === turnId && request.params.threadId === threadId
      && Array.isArray(request.params.questions) && request.params.questions.length === opened.questions?.length
      && request.params.questions.every((q, i) => record(q) && typeof q.question === 'string' && q.question.trim()
        && (q.options == null || Array.isArray(q.options) && q.options.length === opened.questions?.[i]?.options.length
          && q.options.every((o, j) => record(o) && o.label === opened.questions?.[i]?.options[j]?.label))
        && typeof q.id === 'string' && q.id.length <= 160
        && q.id.length > 0 && (q.isSecret === undefined || q.isSecret === false))) {
      context.noteQuestion?.(opened.id, request.id)
    }
    if (opened) asked.set(request.id, opened.id)
    else if (!context.requests.ownerReachable()) {
      // Nessie has not shown it can ask the owner: declined, and the turn goes on, as under `exec`.
      await connection.respond(request.id, plan.answer({ requestId: '', decision: 'decline' }).result)
    } else {
      context.log('a Codex request could not be shown to the owner')
      await connection.respond(request.id, plan.withdraw())
    }
  }

  const accept = async (line: string): Promise<void> => {
    const { notification, request } = rpc?.accept(line) ?? {}
    if (request) await serve(request)
    if (!notification) return
    const { method, params } = notification
    if (typeof params.threadId === 'string' && params.threadId !== threadId) return
    const nativeTurn = record(params.turn) ? params.turn.id : params.turnId
    const expectedTurn = turnId ?? turnStart?.acknowledgedId
    if (expectedTurn && typeof nativeTurn === 'string' && nativeTurn !== expectedTurn) return
    if ((method === 'turn/started' || method === 'turn/completed')
      && (!turnStart || params.threadId !== threadId || typeof nativeTurn !== 'string')) return
    if (method === 'turn/completed' && nativeTurn !== expectedTurn) return
    if (method === 'model/rerouted' && turnActive) {
      const model = CodingModelIdSchema.safeParse(params.toModel).data
      const sameThread = params.threadId === threadId
      turnModel = sameThread && turnId && params.turnId === turnId ? providerModel(model) : undefined
      if (model && sameThread && (!turnId || params.turnId === turnId)) context.update({ resolvedModel: model })
    }
    // The last agentMessage becomes the result text. Accept it only on the same thread and turn.
    if (method === 'item/completed' && record(params.item) && params.item.type === 'agentMessage'
      && (!expectedTurn || params.threadId !== threadId || params.turnId !== expectedTurn)) return
    const item = notification.params.item
    const started = notification.method === 'item/started' && record(item) && item.type === 'fileChange'
    if (started && typeof item.id === 'string') {
      const changes = Array.isArray(item.changes) ? item.changes : []
      // Every change, even past what a request can list, so a request knows when it could not show them all.
      fileChanges.set(item.id, changes.filter(record).map((change) => ({
        path: typeof change.path === 'string' ? change.path : '',
        change: record(change.kind) && (change.kind.type === 'add' || change.kind.type === 'delete') ? change.kind.type
          : record(change.kind) && typeof change.kind.move_path === 'string' ? 'move' : 'update',
        ...(typeof change.diff === 'string' ? { diff: change.diff } : {}),
      })))
      if (fileChanges.size > 64) fileChanges.delete(fileChanges.keys().next().value!)
    }
    const signals = turn.accept(notification)
    for (const event of signals.events) context.emit(event)
    if (signals.test) context.update({ lastTest: signals.test })
    if (signals.turnId && turnActive) {
      turnId = signals.turnId
      void sendInterrupt().catch(() => context.log('Original interrupt intent requires reconciliation.'))
    }
    if (signals.resolvedRequest !== undefined) {
      const id = asked.get(signals.resolvedRequest)
      if (id) await context.requests.withdraw(id, 'cancelled', 'provider_cancelled')
    }
    if (signals.turnEnded && turnActive && turnStart) {
      const confirmed = signals.turnEnded.status === 'completed' && params.threadId === threadId
        && turnId && record(params.turn) && params.turn.id === turnId
      const ended = { ...signals.turnEnded, ...(confirmed && turnModel ? { providerModel: turnModel } : {}) }
      // Several stdout lines can run before the turn/start promise resumes. Publish the
      // result only after that request confirms the input on this very turn.
      if (turnStart.acknowledgedId) await finishTurn(ended)
      else turnStart.earlyEnd ??= ended
    }
  }

  const exited = async (spawned: AgentProcess): Promise<void> => {
    if (agent === spawned) {
      agent = undefined
      rpc?.failAll()
      rpc = undefined
    }
    await withdrawAsked('expired', 'provider_exited')
    if (ending || closing || context.state().status === 'closed') return
    context.update({ agentIdentity: undefined })
    if (turnActive || turnBeginning) {
      turnActive = false
      turnId = undefined
      const reason = interrupt?.reason ?? agentFailureReason(spawned.stderrTail())
      interrupt = undefined
      context.emit({ kind: 'system', subtype: 'agent_exited', reason })
      context.update({ status: 'interrupted', reason, turnStartedAt: undefined })
    }
  }

  const start = async (effect?: SessionEffectAuthority): Promise<void> => {
    if ('unsupported' in policy) throw new AgentStartError('agent_args_unsupported')
    if (!await context.stillOwner()) throw new AgentStartError('host_superseded')
    const spawned = await startAgentProcess(context, [
      context.agent.command[0]!, ...codexAppServerArguments(context.agent),
    ], (line) => { void accept(line).catch(replyFailed) }, effect)
      .catch(error => {
        if (error instanceof AgentProcessStopUnproved) {
          stopDebt = error
          if (error.identity) context.update({ agentIdentity: error.identity })
        }
        throw error
      })
    agent = spawned
    rpc = new CodexAppConnection((line, authority) => spawned.write(line, authority), 60_000,
      line => spawned.writeProtocol(line))
    context.update({ agentIdentity: spawned.identity })
    agentExit = spawned.exited.then(() => exited(spawned))
    void agentExit.catch(replyFailed)
    const connection = rpc
    try {
      await effect?.consume()
      effect?.assertLive()
      await connection.request('initialize', {
        clientInfo: { name: 'nessie_executor', version: '1.0.0' }, capabilities: { experimentalApi: true },
      }, effect)
      await effect?.consume()
      effect?.assertLive()
      await connection.notify('initialized', undefined, effect)
      const identity = await readIdentity(connection, effect)
      const principal = checkPrincipal(identity)
      // Account metadata can be absent for a working login. Only a provider
      // refusal during a real operation establishes a sign-in failure.
      if (record(identity) && record(identity.account) && identity.account.type === 'chatgpt') {
        context.projector.redact([identity.account.email, identity.account.workspaceName])
      }
      if (!context.isolated) await redactGitIdentities(context).catch(() => undefined)
      const secret = context.secretServer
      const params = {
        cwd: context.isolated ? '/work' : context.folder, sandbox: policy.sandbox, approvalPolicy: policy.approvalPolicy,
        ...(policy.approvalsReviewer ? { approvalsReviewer: policy.approvalsReviewer } : {}),
        ...(context.agent.model === undefined ? {} : { model: context.agent.model }),
        developerInstructions: CODEX_DEVELOPER_INSTRUCTIONS,
        // Dotted keys add the session's server beside the owner's own, as `-c` would.
        ...(secret ? { config: {
          [`mcp_servers.${secret.name}.command`]: secret.command,
          [`mcp_servers.${secret.name}.args`]: secret.args,
          [`mcp_servers.${secret.name}.tool_timeout_sec`]: SECRET_TOOL_TIMEOUT_SEC,
        } } : {}),
      }
      const state = context.state()
      const resume = state.agentSessionStarted === true ? state.agentSessionId : undefined
      await effect?.consume()
      effect?.assertLive()
      const answer = await connection.request(resume ? 'thread/resume' : 'thread/start', {
        ...(resume ? { threadId: resume } : {}), ...params,
      }, effect)
      const thread = record(answer) && record(answer.thread) ? answer.thread : {}
      threadProvider = record(answer) ? answer.modelProvider ?? thread.modelProvider : undefined
      if (context.profileIdentity && threadProvider !== 'openai') {
        throw new AgentStartError(threadProvider ? 'agent_connection_changed' : 'agent_connection_unverified')
      }
      if (principal && threadProvider === 'openai') context.observeProfileIdentity?.(principal)
      // It is resumed by id in every later process, so only an id of the documented shape is kept.
      if (typeof thread.id !== 'string' || !AGENT_SESSION_ID_PATTERN.test(thread.id)) {
        throw new AgentStartError('agent_session_id_invalid')
      }
      threadId = thread.id
      threadModel = CodingModelIdSchema.safeParse(record(answer) ? answer.model : undefined).data
      context.update({ providerFailure: undefined, resolvedModel: threadModel })
      if (!state.agentSessionStarted) context.update({ agentSessionId: thread.id, agentSessionStarted: true })
    } catch (error) {
      await stop()
      if (error instanceof AgentStartError || error instanceof SessionEffectRefused) throw error
      const providerReason = error instanceof CodexRequestFailed
        ? context.projector.line(error.providerReason, CODING_EVENT_LIMITS.system) : ''
      if (providerReason) {
        context.update({ providerFailure: providerReason })
        context.emit({ kind: 'system', subtype: 'error', message: providerReason })
      }
      if (error instanceof CodexRequestFailed && error.signInRequired) throw new AgentStartError('agent_not_logged_in')
      throw new AgentStartError(resumeFailed(error) ? 'agent_resume_failed' : agentFailureReason(spawned.stderrTail()))
    }
  }

  const resumeFailed = (error: unknown): boolean => (
    !!error && typeof error === 'object' && (error as { method?: unknown }).method === 'thread/resume'
  )

  const ensureStarted = async (effect?: SessionEffectAuthority): Promise<void> => {
    if (stopDebt) throw stopDebt
    if (agent?.alive() && rpc && threadId) return
    if (agent || context.state().agentIdentity) await stop(effect)
    starting ??= start(effect).finally(() => { starting = undefined })
    await starting
  }

  const runTurn = async (text: string, uuid: string, effect?: SessionEffectAuthority): Promise<void> => {
    turnBeginning = true
    try {
      await effect?.consume()
      await ensureStarted(effect)
      await effect?.consume()
      effect?.assertLive()
      if (closing || !rpc || !threadId) return
      // Re-read the account on this thread's actual app-server, including when a queued turn drains.
      // Account identity never depends on quota availability.
      if (context.profileIdentity) {
        checkPrincipal(await readIdentity(rpc, effect))
        if (threadProvider !== 'openai') throw new AgentStartError('agent_connection_unverified')
        effect?.assertLive()
      }
      const state = context.state()
      context.emit({ kind: 'user', text: context.projector.text(text, CODING_EVENT_LIMITS.user),
        transcript: [] })
      context.update({ status: 'working', reason: undefined, turn: state.turn + 1, resolvedModel: threadModel,
        turnStartedAt: new Date().toISOString() })
      turn.begin()
      turnModel = providerModel(threadModel)
      turnActive = true
      const input: TurnStart = {}
      turnStart = input
      // The session's chosen effort rides every turn: the app server applies it to this turn and the
      // ones after, and a resumed thread in a new process gets it again with its next turn.
      const answer = await rpc.request('turn/start', {
        threadId, input: [{ type: 'text', text, text_elements: [] }],
        ...(context.agent.effort === undefined ? {} : { effort: context.agent.effort }),
      }, effect).catch(async error => {
        if (error instanceof SessionEffectRefused) throw error
        if (turnActive && error instanceof CodexRequestFailed && error.providerReason) {
          await finishTurn({ status: 'failed', text: context.projector.text(error.providerReason, CODING_EVENT_LIMITS.result),
            isError: true, subtype: 'error', permissionDenials: [], signInRequired: error.signInRequired })
        }
        if (error instanceof CodexRequestFailed && error.signInRequired) return TURN_SIGN_IN_REQUIRED
        return undefined
      })
      if (!answer || answer === TURN_SIGN_IN_REQUIRED) {
        if (turnActive) await finishTurn({ status: 'failed', text: '', isError: true, subtype: 'error',
          permissionDenials: [], signInRequired: answer === TURN_SIGN_IN_REQUIRED })
        return
      }
      if (turnStart !== input || !turnActive) return
      const id = record(answer) && record(answer.turn) ? answer.turn.id : undefined
      if (typeof id !== 'string' || !id || (turnId && turnId !== id)) {
        await stop()
        turnStart = undefined
        turnId = undefined
        turnActive = false
        context.update({ status: 'interrupted', reason: 'provider_reply_unknown', turnStartedAt: undefined })
        return
      }
      // The reply confirms an input. Only turn/started admits an interrupt.
      input.acknowledgedId = id
      context.emit({ kind: 'transcript', transcript: [{ kind: 'message', role: 'user', inputId: uuid,
        text: context.projector.transcript(text) }] })
      if (input.earlyEnd) await finishTurn(input.earlyEnd)
    } catch (error) {
      if (error instanceof SessionEffectRefused && turnActive) {
        await stop() // Contain an uncertain transport write; never replay its original intent.
        turnActive = false
        context.update({ status: 'interrupted', reason: 'session_authority_unavailable' })
      }
      throw error
    } finally {
      turnBeginning = false
      if (!turnActive && queue.length && !closing) void drainQueue()
    }
  }

  const stop = async (effect?: SessionEffectAuthority): Promise<void> => {
    const current = agent
    const onExit = agentExit
    const identity = current?.identity ?? context.state().agentIdentity
    if (!identity) { if (stopDebt) throw stopDebt; return }
    ending = true
    try {
      const snapshot = await context.control.descendants(identity)
      await effect?.consume()
      effect?.assertLive()
      if (current?.alive()) {
        // The app-server leaves when its input ends; anything it leaves behind is stopped below.
        try {
          await current.endInput(effect)
          await Promise.race([current.exited, delay(CLOSE_GRACE_MS)])
        } catch { context.log('Graceful provider shutdown was not acknowledged; stopping the recorded tree.') }
      }
      await effect?.consume()
      effect?.assertLive()
      await context.control.killTree(identity, snapshot, effect)
      if (current?.alive()) throw new AgentProcessStopUnproved(identity)
      // Join this process's observer before another turn can replace its state.
      await onExit
      stopDebt = undefined
      if (agent === current) {
        agent = undefined
        rpc?.failAll()
        rpc = undefined
      }
      threadId = undefined
      context.update({ agentIdentity: undefined })
    } finally {
      ending = false
    }
  }

  return {
    send: async (text, uuid, effect) => {
      if (turnActive || turnBeginning || starting) {
        queue.push({ text, uuid, effect })
        context.update({ queued: queue.length })
        return
      }
      await runTurn(text, uuid, effect)
    },
    interrupt: async (reason, effect) => {
      if (!turnActive && !turnBeginning) return
      interrupt ??= { ...(reason ? { reason } : {}), sent: false, effect }
      await sendInterrupt()
    },
    close: async (reason, effect) => {
      closing = true
      await stop(effect)
      queue.length = 0
      if (turnActive) {
        turnActive = false
        context.emit({ kind: 'result', text: '', isError: true, subtype: 'interrupted', permissionDenials: [] })
      }
      context.update({ status: 'closed', reason, queued: 0, turnStartedAt: undefined })
    },
    // The thread outlives its process, so ending the agent ends only the process.
    endIdle: async () => {
      const wasTurn = turnActive
      await stop()
      if (wasTurn) {
        turnActive = false
        turnId = undefined
        await withdrawAsked('expired', 'provider_exited')
      }
    },
    running: () => agent !== undefined || starting !== undefined || stopDebt !== undefined
      || context.state().agentIdentity !== undefined,
    busy: () => turnActive || turnBeginning || starting !== undefined || queue.length > 0,
  }
}
