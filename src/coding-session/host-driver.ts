import { stat } from 'node:fs/promises'
import { buildAgentEnvironment } from './agent-env.js'
import { AgentStartError, type AgentDriverContext } from './agent-process.js'
import { createClaudeDriver } from './claude-driver.js'
import { createCodexDriver } from './codex-driver.js'
import type { CodingAgentConfig, CodingAgentLaunch } from './config.js'
import { launchChoice } from './session-choice.js'
import { hostCodingProfile } from './host-profile.js'
import { resolveProgramLaunch } from './program-launch.js'
import { SECRET_NAME } from './projection.js'
import { gitStartSnapshot } from './review.js'
import { CodingRootError, findCodingRoot, resolveCodingFolder } from './roots.js'
import { runCodingSelfCheck, runsUnderWindowsService } from './self-check.js'
import { createTerminalDriver } from './terminal-driver.js'
import { codingAgentHelpCache } from './session-files.js'
import { sessionSecretServer } from './session-secret-server.js'
import { openTicketSandbox, ticketIsolation } from './ticket-sandbox.js'
import type { CodingSessionMeta, CodingSessionState } from './types.js'
import type { HostContext } from './host.js'
import type { HeldHostLock } from './session-lock.js'
import type { openHostTranscript } from './host-transcript.js'

/** A terminal runs the command its start recorded, which the command rules permitted, in its own folder. */
const terminalAgentOf = (meta: CodingSessionMeta): CodingAgentConfig | undefined => (
  meta.command?.length ? { command: meta.command, args: [], allowedTools: [], disallowedTools: [] } : undefined
)

const terminalFolderOf = async (meta: CodingSessionMeta): Promise<string> => {
  if (meta.cwd && await stat(meta.cwd).then((info) => info.isDirectory(), () => false)) return meta.cwd
  throw new AgentStartError('cwd_unavailable')
}

export const prepareHostDriver = async (context: HostContext, lock: HeldHostLock,
  state: CodingSessionState, book: AgentDriverContext['requests'], update: AgentDriverContext['update'],
  emit: AgentDriverContext['emit'], transcript: Awaited<ReturnType<typeof openHostTranscript>>) => {
  const { meta, loaded, control, log, paths } = context
  // Reject stale ordinary sessions before accessing their recorded cwd, including terminals.
  const isolation = ticketIsolation(loaded, meta.rootName, meta.path, meta.agent, meta.isolation)
  const terminal = meta.agent === 'terminal'
  // A terminal has no CLI to probe, but meets the supervisor refusal the coding agents' self-check starts with.
  if (terminal && await runsUnderWindowsService()) throw new AgentStartError('unsupported_supervisor')
  // An older build's configured terminal program is never run: a terminal runs what its start recorded.
  const configured = terminal ? terminalAgentOf(meta) : loaded.config.agents[meta.agent]
  if (!configured) throw new AgentStartError(terminal ? 'terminal_command_missing' : 'agent_unavailable')
  const folder = terminal ? await terminalFolderOf(meta)
    : await resolveCodingFolder(findCodingRoot(context.roots, meta.rootName), meta.path)
      .catch((error: unknown) => {
        if (error instanceof CodingRootError) throw new AgentStartError(error.code, error.detail)
        throw error
      })
  const sandbox = isolation && await openTicketSandbox(loaded, folder, isolation)
  let env = sandbox?.env ?? await buildAgentEnvironment({ config: loaded.config.agentEnv })
  const command = sandbox?.command ?? await resolveProgramLaunch(configured.command, env)
  if (command === undefined) throw new AgentStartError('agent_missing')
  const route = sandbox || meta.agent === 'terminal' ? undefined : await hostCodingProfile(meta.agent, configured, command,
    env, folder, meta.profilePin, state.originalProfile, originalProfile => update({ originalProfile }))
  if (route) env = route.env
  if (route?.directory) context.projector.redactSecrets([route.directory])
  // What the host hands the agent as a credential never comes back out in its events.
  context.projector.redactSecrets([
    ...Object.values(loaded.config.agentEnv.set),
    ...(sandbox ? [env.NESSIE_MODEL_KEY, ...(env.NESSIE_KEY ?? '').split('\n')] : []),
    ...Object.entries(env).filter(([name]) => SECRET_NAME.test(name)).map(([, value]) => value),
  ])
  // Once, from the absolute PATH entries only: every probe, the help cache and every agent start run this
  // path, never a program of the same name in the session's folder (`program-path.ts`).
  // The model and effort the start chose, while the reviewed configuration still allows them.
  const choice = terminal ? {} : launchChoice(configured, meta)
  if (choice === undefined) throw new AgentStartError('agent_choice_withdrawn')
  const agent: CodingAgentLaunch = { ...configured, command, ...choice }
  const check = sandbox || terminal || process.platform === 'darwin' ? { ok: true as const } : await runCodingSelfCheck({
    agent: meta.agent, config: agent, cwd: folder, env, helpCacheFile: codingAgentHelpCache(loaded.stateDir),
  })
  if (!check.ok) {
    const named = check.missing?.slice(0, 10).join(', ')
    if (named) log(check.reason === 'agent_help_unreadable' ? `the agent's help did not answer: ${named}` : `the agent's --help does not offer ${named}`)
    throw new AgentStartError(check.reason)
  }
  if (check.unverified) log(`the agent's --help lists no choices this host can read for ${check.unverified.join(', ')}; not checked`)
  if (check.agentVersion) update({ agentVersion: context.projector.line(check.agentVersion, 80) })
  // A review baseline is for the coding agents; a terminal has no review.
  if (!sandbox && !terminal && state.baseCommit === undefined && state.worktreesAtStart === undefined) {
    update(await gitStartSnapshot(folder))
  }
  if (!sandbox) transcript?.identify(folder, env)
  const driverContext = {
    noteQuestion: (requestId: string, native: string | number) => {
      const id = String(native)
      const question = book.get(requestId)
      if (!loaded.config.ticketQuestions || !/^[a-zA-Z0-9_-]{1,128}$/u.test(id)
        || context.projector.line(id, 128) !== id || !question?.questions?.length
        || question.questions.some(q => q.secret || !/^[a-zA-Z0-9_-]{1,160}$/u.test(q.id)
          || context.projector.line(q.id, 160) !== q.id)
        || question.questions.some(q => new Set(q.options.map(o => o.label)).size !== q.options.length)
        || new Set(question.questions.map(q => q.question)).size !== question.questions.length
        || new Set(question.questions.map(q => q.id)).size !== question.questions.length) return
      update({ ticketQuestions: [...(state.ticketQuestions ?? []),
        { requestId, providerRequestId: id, turn: state.turn }].slice(-16) })
    },
    get profileIdentity() { return route?.currentPrincipal },
    observeProfileIdentity: route?.observe,
    verifyProfileOrganization: route?.verifyOrganization,
    requests: book, isolated: !!sandbox, ticketMount: sandbox?.mount,
    secretServer: sandbox ? undefined : sessionSecretServer(paths),
    roots: sandbox ? ['/work'] : context.roots.roots.flatMap((root) => [root.declared, ...(root.canonical ? [root.canonical] : [])]),
    personalAuthority: meta.personalAuthority,
    agent, control, env, folder, paths, projector: context.projector, log, emit, update, state: () => state,
    stillOwner: lock.stillOurs,
  }
  const driver = terminal ? createTerminalDriver(driverContext)
    : meta.agent === 'claude' ? createClaudeDriver(driverContext) : createCodexDriver(driverContext)
  return { driver, verifyOrganization: route?.verifyOrganization }
}
