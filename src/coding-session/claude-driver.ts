import type { SessionEffectAuthority } from './session-effect-authority.js'
import { randomUUID } from 'node:crypto'

import {
  agentFailureReason,
  AgentStartError,
  AgentProcessStopUnproved,
  startAgentProcess,
  type AgentDriver,
  type AgentDriverContext,
  type AgentProcess,
} from './agent-process.js'
import {
  claudeArguments,
  claudeControlLine,
  claudeUnsupportedLine,
  claudeUserLine,
  createClaudeStreamState,
  type ClaudeSignals,
  type ClaudeStreamState,
} from './claude-adapter.js'
import { CLAUDE_NO_OWNER_MESSAGE, planClaudeRequest } from './claude-requests.js'
import { startMacClaudeSdk, supportsMacClaudeSdk } from './mac-claude-sdk.js'
import { SessionEffectRefused } from './session-effect-authority.js'
import { AGENT_SESSION_ID_PATTERN, type CodingSessionResult } from './types.js'

/**
 * One long-lived Claude Code process per live host.
 *
 * Ready is the `initialize` control response. A follow-up is a stdin user
 * line, which folds into a running turn at its next tool boundary; interrupt
 * is a control request; close is `end_session`, end of stdin, and the tree
 * kill five seconds later, with the descendants read before anything was
 * signalled so a tool that outlives Claude is still found.
 *
 * The CLI enforces `--max-budget-usd` against its per-process running total
 * (`total_cost_usd` accumulates across turns), so with a budget configured a
 * message that would start a new turn in a process that has already spent
 * something is sent to a fresh process resuming the same session: every turn
 * starts with the whole budget. A process with background tasks still running
 * is kept instead, because a restart would end them.
 */
const READY_TIMEOUT_MS = 60_000
const CLOSE_GRACE_MS = 5_000

const delay = (ms: number): Promise<void> => new Promise((settle) => { setTimeout(settle, ms).unref() })

export const createClaudeDriver = (context: AgentDriverContext): AgentDriver => {
  let agent: AgentProcess | undefined
  let verifiedAgent: AgentProcess | undefined
  let agentExit: Promise<void> | undefined
  let stream: ClaudeStreamState | undefined
  let sdk: ReturnType<typeof startMacClaudeSdk> | undefined
  let starting: Promise<AgentProcess> | undefined
  let interruptRequested = false
  let interruptReason: string | undefined
  let ending = false
  let stopDebt: AgentProcessStopUnproved | undefined
  let providerFailure: string | undefined
  const replyFailed = (): void => {
    context.update({ status: 'interrupted', reason: 'provider_reply_unknown' })
    void stop().catch(() => context.log('Provider cleanup failed; retaining the process identity.'))
  }

  const beginTurn = (): void => {
    const state = context.state()
    if (state.status === 'working') return
    context.update({ status: 'working', reason: undefined, turn: state.turn + 1, turnStartedAt: new Date().toISOString() })
  }

  const finishTurn = (result: CodingSessionResult): void => {
    const state = context.state()
    context.update({
      status: interruptRequested ? 'interrupted' : 'waiting_for_input',
      reason: interruptRequested ? interruptReason : result.isError ? providerFailure : undefined,
      lastResult: { ...result, ...(state.resolvedModel ? { resolvedModel: state.resolvedModel } : {}) },
      permissionDenials: [...state.permissionDenials, ...result.permissionDenials].slice(-20),
      ...(result.costUsd === undefined ? {} : { totalCostUsd: (state.totalCostUsd ?? 0) + result.costUsd }),
      turnStartedAt: undefined,
    })
    interruptRequested = false
    interruptReason = undefined
    providerFailure = undefined
  }

  const handle = async (
    signals: ClaudeSignals, ready: { resolve: () => void; reject: (error: Error) => void },
  ): Promise<void> => {
    for (const event of signals.events) context.emit(event)
    if (signals.providerFailure) providerFailure = signals.providerFailure
    if (signals.resolvedModel !== undefined && context.state().resolvedModel !== signals.resolvedModel) {
      context.update({ resolvedModel: signals.resolvedModel })
    }
    if (signals.ready) ready.resolve()
    if (signals.initializeFailed) ready.reject(new AgentStartError(signals.initializeFailed))
    // It becomes `--resume <id>` for every later process, so only an id of the documented shape is kept.
    const sessionId = signals.agentSessionId
    if (sessionId && !context.state().agentSessionStarted && AGENT_SESSION_ID_PATTERN.test(sessionId)) {
      context.update({ agentSessionId: sessionId, agentSessionStarted: true })
    }
    if (signals.active) beginTurn()
    if (signals.unsupportedControlRequest) {
      await agent?.writeProtocol(claudeUnsupportedLine(signals.unsupportedControlRequest))
    }
    if (signals.prompt) await ask(signals.prompt)
    if (signals.cancelledControlRequest) {
      const id = asked.get(signals.cancelledControlRequest)
      if (id) await context.requests.withdraw(id, 'cancelled', 'provider_cancelled')
    }
    if (signals.test) context.update({ lastTest: signals.test })
    if (signals.backgroundTasks !== undefined) context.update({ backgroundTasks: signals.backgroundTasks })
    if (signals.turnFinished) finishTurn(signals.turnFinished)
  }

  /** Claude's control request id → the owner's request id, while the prompt waits. */
  const asked = new Map<string, string>()

  /** A permission prompt or question: the owner's to answer, unless it is the session's own secret tool. */
  const ask = async (prompt: NonNullable<ClaudeSignals['prompt']>): Promise<void> => {
    const asker = agent
    const plan = planClaudeRequest(prompt, context.projector, context.folder, context.roots)
    if (plan.kind === 'allow') {
      await asker?.writeProtocol(plan.line)
      return
    }
    const opened = context.requests.open(plan.draft, {
      verifyTicketPrincipal: async requestId => {
        if (!asker || asker !== verifiedAgent || !await context.verifyProfileOrganization?.()
          || agent !== asker || !asker.alive() || asked.get(prompt.requestId) !== requestId) {
          throw new AgentStartError('agent_connection_unverified')
        }
      },
      answer: async (answer, effect) => {
        asked.delete(prompt.requestId)
        const reply = plan.answer(answer)
        // A cancel stops the turn: Claude interrupts itself, and the turn ends as interrupted.
        if (reply.stopsTurn) interruptRequested = true
        if (!asker?.alive()) throw new AgentStartError('agent_exited')
        await asker.write(reply.line, effect)
      },
      withdraw: async (_status, reason) => {
        asked.delete(prompt.requestId)
        if (asker?.alive() && reason !== 'provider_cancelled') await asker.writeProtocol(plan.withdraw(reason))
      },
    })
    // A prompt the protocol cannot carry is turned down rather than left waiting on nobody.
    if (opened && prompt.toolName === 'AskUserQuestion' && Array.isArray(prompt.input.questions)
      && prompt.input.questions.length === opened.questions?.length
      && prompt.input.questions.every((q, i) => q && typeof q.question === 'string' && q.question.trim()
        && Array.isArray(q.options) && q.options.length === opened.questions?.[i]?.options.length
        && q.options.every((o: { label?: unknown } | null, j: number) =>
          o?.label === opened.questions?.[i]?.options[j]?.label))) {
      context.noteQuestion?.(opened.id, prompt.requestId)
    }
    if (opened) asked.set(prompt.requestId, opened.id)
    else if (!context.requests.ownerReachable()) {
      // Nessie has not shown it can ask the owner: denied as every prompt was before it could.
      await asker?.writeProtocol(plan.answer({ requestId: '', decision: 'decline', feedback: CLAUDE_NO_OWNER_MESSAGE }).line)
    } else {
      context.log('a permission prompt could not be shown to the owner')
      await asker?.writeProtocol(plan.withdraw('unreadable_request'))
    }
  }

  const start = async (effect?: SessionEffectAuthority): Promise<AgentProcess> => {
    const state = context.state()
    const sessionId = state.agentSessionId ?? randomUUID()
    const resume = state.agentSessionId !== undefined && state.agentSessionStarted === true
    if (state.agentSessionId === undefined) context.update({ agentSessionId: sessionId })
    if (!await context.stillOwner()) throw new AgentStartError('host_superseded')
    const useSdk = supportsMacClaudeSdk(context.agent)
    const current = useSdk ? createClaudeStreamState(context.projector)
      : createClaudeStreamState(context.projector, context.profileIdentity, context.observeProfileIdentity)
    stream = current
    let startupComplete = false
    let resolveReady = (): void => undefined
    let rejectReady = (_error: Error): void => undefined
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    void ready.catch(() => undefined)
    const readyHooks = {
      resolve: () => { if (!useSdk) resolveReady() },
      reject: (error: Error) => { if (!useSdk) rejectReady(error) },
    }
    const onLine = (line: string): void => {
      const signals = current.accept(line)
      if (context.profileIdentity !== undefined && !startupComplete && !signals.ready && !signals.initializeFailed) {
        if (signals.providerFailure) providerFailure = signals.providerFailure
        return
      }
      void handle(signals, readyHooks).catch(replyFailed)
    }
    providerFailure = undefined
    const currentSdk = useSdk ? startMacClaudeSdk(context, sessionId, resume, onLine, effect) : undefined
    sdk = currentSdk
    const spawned = await (currentSdk?.process ?? startAgentProcess(context, [
      context.agent.command[0]!,
      ...claudeArguments(context.agent, {
        sessionId, resume, ...(context.maxBudgetUsd === undefined ? {} : { maxBudgetUsd: context.maxBudgetUsd }),
        ...(context.secretServer ? { mcpServer: context.secretServer } : {}),
      }),
    ], onLine, effect))
      .catch(error => {
        currentSdk?.close()
        if (error instanceof AgentProcessStopUnproved) {
          stopDebt = error
          if (error.identity) context.update({ agentIdentity: error.identity })
        }
        throw error
      })
    agent = spawned
    context.update({ agentIdentity: spawned.identity })
    agentExit = spawned.exited.then(async ({ code }) => {
      if (agent === spawned) agent = undefined
      const reason = providerFailure ?? agentFailureReason(spawned.stderrTail())
      if (!currentSdk) rejectReady(new AgentStartError(reason))
      else if (startupComplete) {
        currentSdk.close()
        if (sdk === currentSdk) sdk = undefined
      }
      // Nothing is left to answer what this process asked.
      for (const id of asked.values()) await context.requests.withdraw(id, 'expired', 'provider_exited')
      asked.clear()
      // An agent we are stopping, or one whose session is already closed, exited as asked.
      if (!startupComplete || ending || context.state().status === 'closed') return
      context.log(`claude exited with code ${code}`)
      const busy = current.busy()
      context.update({ agentIdentity: undefined,
        backgroundTasks: undefined })
      if (busy || context.state().status === 'working' || context.state().status === 'starting') {
        context.emit({ kind: 'system', subtype: 'agent_exited', reason })
        context.update({ status: 'interrupted', reason, turnStartedAt: undefined })
      }
    })
    void agentExit.catch(replyFailed)
    const timer = setTimeout(() => rejectReady(new AgentStartError('agent_start_timeout')), READY_TIMEOUT_MS)
    try {
      if (!currentSdk) {
        await effect?.consume()
        effect?.assertLive()
        await spawned.write(claudeControlLine('initialize'), effect)
        await ready
      } else {
        await Promise.race([ready, currentSdk.ready])
      }
      startupComplete = true
      verifiedAgent = context.profileIdentity ? spawned : undefined
    } catch (error) {
      const failure = error instanceof AgentStartError || error instanceof SessionEffectRefused ? error
        : new AgentStartError(providerFailure ?? agentFailureReason(spawned.stderrTail()))
      try {
        await stop()
      } catch (cleanup: unknown) {
        stopDebt = cleanup instanceof AgentProcessStopUnproved ? cleanup
          : new AgentProcessStopUnproved(spawned.identity)
        context.log('Provider cleanup failed; retaining the process identity.')
      } finally {
        currentSdk?.close()
        if (sdk === currentSdk) sdk = undefined
      }
      throw failure
    } finally {
      clearTimeout(timer)
    }
    return spawned
  }

  const ensureAgent = async (effect?: SessionEffectAuthority): Promise<AgentProcess> => {
    if (stopDebt) throw stopDebt
    if (starting) return starting
    if (agent?.alive()) return agent
    starting = (async () => {
      if (agent || context.state().agentIdentity) await stop(effect)
      return start(effect)
    })().finally(() => { starting = undefined })
    return starting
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
        try {
          if (effect) await current.write(claudeControlLine('end_session'), effect)
          await current.endInput(effect)
          await Promise.race([current.exited, delay(CLOSE_GRACE_MS)])
        } catch { context.log('Graceful provider shutdown was not acknowledged; stopping the recorded tree.') }
      }
      await effect?.consume()
      effect?.assertLive()
      await context.control.killTree(identity, snapshot, effect)
      if (current?.alive()) throw new AgentProcessStopUnproved(identity)
      // The observer must finish before a new process or stop reason owns this state.
      await onExit
      sdk?.close()
      sdk = undefined
      stopDebt = undefined
      agent = undefined
      // An interrupt the ended process never answered belongs to it, not to the next turn.
      interruptRequested = false
      interruptReason = undefined
      // Its background tasks went with it.
      context.update({ agentIdentity: undefined, backgroundTasks: undefined })
    } finally { ending = false }
  }

  return {
    send: async (text, uuid, effect) => {
      if (context.maxBudgetUsd !== undefined && agent?.alive() && stream && !stream.busy()
        && stream.processCostUsd() > 0 && stream.backgroundTasks() === 0) {
        context.log('starting a fresh claude process so the next turn has its whole budget')
        await stop(effect)
      }
      const running = await ensureAgent(effect)
      await effect?.consume()
      effect?.assertLive()
      stream?.noteSent(uuid)
      beginTurn()
      if (sdk) await sdk.send(text, uuid, effect)
      else await running.write(claudeUserLine(uuid, text), effect)
    },
    interrupt: async (reason, effect) => {
      if (!agent?.alive() || !stream?.busy()) return
      interruptRequested = true
      interruptReason = reason
      await effect?.consume()
      effect?.assertLive()
      await agent.write(claudeControlLine('interrupt'), effect)
    },
    close: async (reason, effect) => {
      await stop(effect)
      context.update({ status: 'closed', reason, turnStartedAt: undefined })
    },
    endIdle: stop,
    running: () => agent !== undefined || starting !== undefined || stopDebt !== undefined
      || context.state().agentIdentity !== undefined,
    busy: () => starting !== undefined || agent?.alive() === true && stream?.busy() === true,
  }
}
