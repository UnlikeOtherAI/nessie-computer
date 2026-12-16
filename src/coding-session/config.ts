import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize } from 'node:path'

import {
  canonicalExecutorJson,
  EXECUTOR_CODING_AGENT_EFFORTS,
  EXECUTOR_CODING_AGENT_MODELS_MAXIMUM,
  executorWorkspaceFolderNameIsLegal,
  type ExecutorCodingEffort,
} from '@nessie/executor-protocol'

import { STRUCTURED_CODING_AGENT_NAMES, type CodingAgentName, type StructuredCodingAgentName } from './types.js'

/**
 * The owner's host-local coding-sessions configuration: which coding agents
 * may run, where, and with what standing permissions.
 *
 * Every field is power, so the shape is closed: an unknown key is refused
 * rather than ignored, and the digest below covers the normalised form with
 * its defaults filled in. A newer build whose defaults differ therefore
 * produces a different digest, and the bridge refuses to start hosts until a
 * person has reviewed what that change means. The one exception is an agent's
 * `models` and `efforts`, which arrived after files were reviewed: absent,
 * they stay absent, so those files keep their digests (`DEFAULT_CODING_EFFORTS`).
 */

/**
 * A `--permission-mode` value is only shaped here. Which modes exist is the
 * installed CLI's to say — 2.1.280 lists acceptEdits, auto, bypassPermissions,
 * manual, dontAsk and plan, and a newer one may list more — so the host's
 * self-check reads the choices from its `--help` before every start.
 */
const PERMISSION_MODE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/u

/** The daemon passes the reviewed digest here; a mismatch stops every host start. */
export const CODING_SESSIONS_CONFIG_DIGEST_ENV = 'NESSIE_CODING_SESSIONS_CONFIG_DIGEST'

export type CodingEffort = ExecutorCodingEffort

export type CodingAgentConfig = {
  command: string[]
  args: string[]
  permissionMode?: string
  allowedTools: string[]
  disallowedTools: string[]
  /** The model a session runs when its start names none. */
  model?: string
  /** Further models a session's start may choose, beside `model`. */
  models?: string[]
  /** The owner explicitly permits provider-advertised choices when no list is set. */
  discoverModels?: true
  /** Owner-listed, already signed-in CLI homes, in fallback order. Paths never enter the tool schema. */
  accountProfiles?: string[]
  /** The thinking efforts a session's start may choose; `DEFAULT_CODING_EFFORTS` when unset. */
  efforts?: CodingEffort[]
}

/** What one session's agent runs with: the reviewed configuration, and the model and effort its start chose. */
export type CodingAgentLaunch = CodingAgentConfig & { effort?: CodingEffort }

/**
 * The efforts a start may choose when the configuration names none. Kept out
 * of the normalised form, unlike every other default: a file written before
 * efforts existed keeps the digest its owner reviewed (and every DeepTest grant
 * pinned to it), and the facts state these levels, for a person to review,
 * whenever the configuration is next applied.
 */
export const DEFAULT_CODING_EFFORTS: readonly CodingEffort[] = ['low', 'medium', 'high']

/**
 * The values older builds signed when the file omitted them. `maxTurnMinutes`
 * is retired and never applied; it stays here only so a stored file that
 * omits it keeps the digest its owner reviewed.
 */
export const LEGACY_CODING_SESSION_LIMITS = { maxLiveSessionsPerOwner: 3, maxTurnMinutes: 45 } as const

export type CodingSessionsConfig = {
  ticketQuestions?: true
  existingSessions?: true
  roots: { name: string; path: string; isolationId?: string }[]
  /**
   * `terminal` appears only in a file an older build wrote, when a terminal
   * ran one configured program. It is read so that file keeps its reviewed
   * digest, is never used, and the daemon removes it when it starts
   * (`local-session-bridge.ts`).
   */
  agents: Partial<Record<CodingAgentName, CodingAgentConfig>>
  agentEnv: { inheritUserSession: boolean; pass: string[]; set: Record<string, string> }
  maxLiveSessionsPerOwner: number | null
  idleMinutes: number
  /**
   * Retired settings. A turn is never interrupted for its length, and Claude
   * Code is never given a spending cap. They are read, and kept in the
   * normalised form, only so that a file that names them keeps its reviewed
   * digest (and every grant pinned to it); nothing applies them.
   */
  maxTurnMinutes: number | null
  maxBudgetUsd?: number
  /**
   * Whether the daemon closes every session when it shuts down. Off by
   * default: a session is meant to outlive a daemon restart, and the daemon
   * still closes them all whenever it loses its connection or is fenced.
   */
  closeOnDaemonShutdown: boolean
}

export type LoadedCodingSessionsConfig = {
  config: CodingSessionsConfig
  configPath: string
  digest: string
  /** Beside the config file, which the executor writes into its own owner-only state. */
  stateDir: string
}

export class CodingSessionConfigError extends Error {
  override readonly name = 'CodingSessionConfigError'
}

const MAX_CONFIG_BYTES = 64 * 1024
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/u

/**
 * Flags an agent's `args` and `command` may not carry, because each one
 * carries power the reviewed facts would not show — bypassing or widening
 * permissions, other directories, other settings or MCP servers — or would
 * break the protocol the bridge speaks. The typed fields (`permissionMode`,
 * `allowedTools`, `disallowedTools`, `model`, `models`, `efforts`) say the
 * same things in a way the review can show. A session's chosen model and
 * effort reach the CLI only from those lists (`--model`, `--effort`, Codex's
 * thread and turn parameters), never as a `-c` override.
 */
const CLAUDE_REFUSED_FLAGS = [
  '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--permission-mode',
  '--permission-prompts', '--permission-prompt-tool', '--allowedTools', '--allowed-tools', '--disallowedTools',
  '--disallowed-tools', '--tools', '--add-dir', '--settings', '--setting-sources', '--mcp-config', '--plugin-dir',
  '--plugin-url', '--agents', '--agent', '--chrome', '--remote-control', '--cloud', '--teleport', '--environment',
  '-p', '--print', '--input-format', '--output-format', '-r', '--resume', '-c', '--continue', '--session-id',
  '--fork-session', '--replay-user-messages', '--bg', '--background', '--append-system-prompt', '--system-prompt',
]

/**
 * Codex's power is the stance its sandbox and approval flags take, which the
 * facts name; a `-c` override, a profile or an added directory changes it
 * behind that name, and `-C`, `resume` and `--json` belong to the bridge.
 */
const CODEX_REFUSED_FLAGS = [
  '-c', '--config', '--enable', '--disable', '-p', '--profile', '--add-dir', '-C', '--cd',
  '--dangerously-bypass-hook-trust', '--ignore-rules', '--json', '-o', '--output-last-message',
]

const usesFlag = (argument: string, flag: string): boolean => (
  argument === flag
  || argument.startsWith(`${flag}=`)
  // A short option takes its value attached too: `-cmodel=o3`, `-C/dir`.
  || (/^-[A-Za-z]$/u.test(flag) && argument.startsWith(flag) && !argument.startsWith('--'))
)

const record = (value: unknown): value is Record<string, unknown> => (
  !!value && typeof value === 'object' && !Array.isArray(value)
)

const refuse = (message: string): never => { throw new CodingSessionConfigError(message) }

export const assertCodingSessionsConfigSize = (bytes: number): void => {
  if (bytes > MAX_CONFIG_BYTES) refuse('The coding-sessions configuration is too large.')
}

const onlyKeys = (value: Record<string, unknown>, allowed: readonly string[], where: string): void => {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key))
  if (unknown.length > 0) refuse(`${where} has unknown keys: ${unknown.slice(0, 5).join(', ')}.`)
}

const stringList = (value: unknown, where: string, maximum: number, maxLength: number): string[] => {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > maximum || value.some((entry) => (
    typeof entry !== 'string' || !entry || entry.length > maxLength || entry.includes('\0')
  ))) {
    return refuse(`${where} must be a list of at most ${maximum} non-empty strings.`)
  }
  return [...value] as string[]
}

const boundedNumber = (
  value: unknown, where: string, fallback: number | undefined, bounds: { min: number; max: number; integer?: true },
): number | undefined => {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= bounds.min || value > bounds.max
    || bounds.integer && !Number.isInteger(value)) {
    return refuse(`${where} must be a number above ${bounds.min} and at most ${bounds.max}.`)
  }
  return value
}

const agentConfig = (name: CodingAgentName, value: unknown): CodingAgentConfig => {
  const where = `codingSessions.agents.${name}`
  if (!record(value)) return refuse(`${where} must be an object.`)
  onlyKeys(value, name === 'claude'
    ? ['command', 'args', 'permissionMode', 'allowedTools', 'disallowedTools',
      'model', 'models', 'efforts', 'discoverModels', 'accountProfiles']
    : name === 'terminal' ? ['command', 'args']
      : ['command', 'args', 'model', 'models', 'efforts', 'discoverModels', 'accountProfiles'], where)
  const command = stringList(value.command, `${where}.command`, 8, 4_096)
  if (command.length === 0) refuse(`${where}.command names the program to run.`)
  // Fixed npm .cmd forwarders resolve to an executable at launch; arbitrary shell scripts do not.
  if (/\.(?:bat|ps1)$/iu.test(command[0]!)) {
    refuse(`${where}.command names a script shim; name the program itself (${name === 'claude' ? 'claude.exe' : 'node and codex.js'}).`)
  }
  const args = stringList(value.args, `${where}.args`, 32, 1_024)
  const refused = name === 'terminal' ? [] : name === 'claude' ? CLAUDE_REFUSED_FLAGS : CODEX_REFUSED_FLAGS
  for (const argument of [...command.slice(1), ...args]) {
    const flag = refused.find((entry) => usesFlag(argument, entry))
    if (flag) {
      refuse(`${where} may not pass ${flag}: say it through the reviewed fields, which the review shows, or not at all.`)
    }
    if (name === 'codex' && (argument === 'resume' || argument === 'exec')) {
      refuse(`${where} may not name the ${argument} subcommand; the bridge runs Codex itself.`)
    }
  }
  const permissionMode = value.permissionMode
  if (permissionMode !== undefined && (typeof permissionMode !== 'string' || !PERMISSION_MODE.test(permissionMode))) {
    refuse(`${where}.permissionMode must be a mode name, such as acceptEdits or plan.`)
  }
  if (value.model !== undefined && (typeof value.model !== 'string' || !MODEL_NAME.test(value.model))) {
    refuse(`${where}.model must be a model name or alias.`)
  }
  if (value.discoverModels !== undefined && typeof value.discoverModels !== 'boolean') {
    refuse(`${where}.discoverModels must be true or false.`)
  }
  const choices = name === 'terminal' ? {} : agentChoiceLists(name, value, where)
  const accountProfiles = value.accountProfiles === undefined ? undefined
    : stringList(value.accountProfiles, `${where}.accountProfiles`, 4, 4_096).map(directory => normalize(directory))
  if (accountProfiles && (!accountProfiles.length || accountProfiles.some(directory => !isAbsolute(directory))
    || new Set(accountProfiles).size !== accountProfiles.length)) {
    refuse(`${where}.accountProfiles must name distinct absolute CLI profile directories.`)
  }
  return {
    command,
    args,
    ...(permissionMode === undefined ? {} : { permissionMode: permissionMode as string }),
    allowedTools: stringList(value.allowedTools, `${where}.allowedTools`, 64, 200),
    disallowedTools: stringList(value.disallowedTools, `${where}.disallowedTools`, 64, 200),
    ...(value.model === undefined ? {} : { model: value.model as string }),
    ...(value.discoverModels === true ? { discoverModels: true } : {}),
    ...(accountProfiles ? { accountProfiles } : {}),
    ...choices,
  }
}

/**
 * `models` and `efforts`, kept exactly as the file states them and absent
 * when it states neither, so a file written before they existed keeps its
 * digest. Each names what a session's start may choose; an empty list allows
 * no choice. An effort must be a level the agent's own CLI takes.
 */
const agentChoiceLists = (
  name: StructuredCodingAgentName, value: Record<string, unknown>, where: string,
): Pick<CodingAgentConfig, 'models' | 'efforts'> => {
  const models = value.models === undefined ? undefined
    : stringList(value.models, `${where}.models`, EXECUTOR_CODING_AGENT_MODELS_MAXIMUM, 100)
  if (models && (models.some((model) => !MODEL_NAME.test(model)) || new Set(models).size !== models.length)) {
    refuse(`${where}.models names distinct model names or aliases.`)
  }
  // The facts state the default and these together (`codingAgentChoices`), so
  // the limit applies to both: a file the facts cannot state is refused here.
  if (models && new Set([...(typeof value.model === 'string' ? [value.model] : []), ...models]).size
    > EXECUTOR_CODING_AGENT_MODELS_MAXIMUM) {
    refuse(`${where}.model and ${where}.models name at most ${EXECUTOR_CODING_AGENT_MODELS_MAXIMUM} models together.`)
  }
  const levels = EXECUTOR_CODING_AGENT_EFFORTS[name]
  const efforts = value.efforts === undefined ? undefined : stringList(value.efforts, `${where}.efforts`, 6, 16)
  if (efforts && (efforts.some((effort) => !levels.includes(effort as CodingEffort))
    || new Set(efforts).size !== efforts.length)) {
    refuse(`${where}.efforts names distinct levels from: ${levels.join(', ')}.`)
  }
  return {
    ...(models === undefined ? {} : { models }),
    ...(efforts === undefined ? {} : { efforts: efforts as CodingEffort[] }),
  }
}

/**
 * What a session's start may choose for an agent: its configured model first,
 * then every further model the owner allowed, and the owner's efforts, or
 * `DEFAULT_CODING_EFFORTS` when the configuration names none. The bridge
 * refuses anything else, and the descriptor's facts state these lists. An
 * owner whose own `args` pass `--model` or `--effort` has fixed it: those come
 * last on the command line and would win, so a start may not choose it.
 */
export const codingAgentChoices = (
  agent: Pick<CodingAgentConfig, 'args' | 'model' | 'models' | 'efforts'>,
): { models: string[]; efforts: CodingEffort[] } => {
  const fixed = (flag: string): boolean => agent.args.some((argument) => usesFlag(argument, flag))
  return {
    models: fixed('--model') ? []
      : [...new Set([...(agent.model === undefined ? [] : [agent.model]), ...(agent.models ?? [])])],
    efforts: fixed('--effort') ? [] : [...(agent.efforts ?? DEFAULT_CODING_EFFORTS)],
  }
}

const agentEnvironment = (value: unknown): CodingSessionsConfig['agentEnv'] => {
  if (value === undefined) return { inheritUserSession: true, pass: [], set: {} }
  if (!record(value)) return refuse('codingSessions.agentEnv must be an object.')
  onlyKeys(value, ['inheritUserSession', 'pass', 'set'], 'codingSessions.agentEnv')
  if (value.inheritUserSession !== undefined && typeof value.inheritUserSession !== 'boolean') {
    refuse('codingSessions.agentEnv.inheritUserSession must be true or false.')
  }
  const pass = stringList(value.pass, 'codingSessions.agentEnv.pass', 64, 128)
  if (pass.some((name) => !ENV_NAME.test(name))) refuse('codingSessions.agentEnv.pass names environment variables.')
  const set: Record<string, string> = {}
  if (value.set !== undefined) {
    if (!record(value.set) || Object.keys(value.set).length > 64) {
      refuse('codingSessions.agentEnv.set maps at most 64 variable names to values.')
    }
    for (const [name, entry] of Object.entries(value.set as Record<string, unknown>)) {
      if (!ENV_NAME.test(name) || typeof entry !== 'string' || entry.length > 4_096 || entry.includes('\0')) {
        refuse('codingSessions.agentEnv.set maps variable names to string values.')
      }
      set[name] = entry as string
    }
  }
  return { inheritUserSession: value.inheritUserSession !== false, pass, set }
}

const rootList = (value: unknown, allowEmpty = false): CodingSessionsConfig['roots'] => {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.length > 16) {
    return refuse('codingSessions.roots names between 1 and 16 folders.')
  }
  const roots = value.map((entry: unknown, index) => {
    if (!record(entry)) return refuse(`codingSessions.roots[${index}] must be an object.`)
    onlyKeys(entry, ['name', 'path', 'isolationId'], `codingSessions.roots[${index}]`)
    if (typeof entry.name !== 'string' || !executorWorkspaceFolderNameIsLegal(entry.name)) {
      refuse(`codingSessions.roots[${index}].name is 1 to 40 lowercase letters, digits and interior hyphens.`)
    }
    if (typeof entry.path !== 'string' || !isAbsolute(entry.path) || entry.path.includes('\0')) {
      refuse(`codingSessions.roots[${index}].path must be an absolute directory.`)
    }
    const isolationId = entry.isolationId
    if (isolationId !== undefined && (typeof isolationId !== 'string'
      || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(isolationId))) {
      return refuse('Invalid coding root isolation ID.')
    }
    return { name: entry.name as string, path: entry.path as string, ...(isolationId ? { isolationId } : {}) }
  })
  if (new Set(roots.map((root) => root.name)).size !== roots.length) refuse('codingSessions.roots names must be unique.')
  return roots
}

/** The agents a session may start: the configured Claude Code and Codex, and the built-in terminal. */
export const hasIsolatedRoots = (config: Pick<CodingSessionsConfig, 'roots'>) =>
  config.roots.some(root => root.isolationId !== undefined)

export const offeredCodingAgents = (config: CodingSessionsConfig): CodingAgentName[] => hasIsolatedRoots(config)
  ? ['codex'] : [
  ...STRUCTURED_CODING_AGENT_NAMES.filter((name) => config.agents[name] !== undefined), 'terminal',
]

/**
 * Validates the file's shape and fills every default, so the digest covers
 * what actually runs. Stored files from older builds can contain a terminal
 * program and omit values that were included numerically in the signed digest.
 * New reviews persist `maxLiveSessionsPerOwner` and the retired
 * `maxTurnMinutes`, with null meaning no value, so a reloaded file keeps its
 * digest. `maxTurnMinutes` and `maxBudgetUsd` are read and never applied.
 */
export const normalizeCodingSessionsConfig = (
  input: unknown, options: { storedFile?: boolean } = {},
): CodingSessionsConfig => {
  if (!record(input)) return refuse('The coding-sessions configuration must be a JSON object.')
  onlyKeys(input, ['codingSessions'], 'The configuration')
  const value = input.codingSessions
  if (!record(value)) return refuse('The configuration needs a codingSessions object.')
  onlyKeys(value, [
    'roots', 'agents', 'agentEnv', 'maxLiveSessionsPerOwner', 'idleMinutes', 'maxTurnMinutes', 'maxBudgetUsd',
    'closeOnDaemonShutdown', 'existingSessions', 'ticketQuestions',
  ], 'codingSessions')
  if (value.ticketQuestions !== undefined && typeof value.ticketQuestions !== 'boolean') refuse('ticketQuestions must be true or false.')
  if (value.existingSessions !== undefined && value.existingSessions !== true) refuse('existingSessions must be true.')
  if (value.closeOnDaemonShutdown !== undefined && typeof value.closeOnDaemonShutdown !== 'boolean') {
    refuse('codingSessions.closeOnDaemonShutdown must be true or false.')
  }
  if (!record(value.agents)) return refuse('codingSessions.agents must be an object; {} offers only terminal sessions.')
  if (value.agents.terminal !== undefined && !options.storedFile) {
    refuse('codingSessions.agents.terminal is built in: a terminal session starts the program the agent names, '
      + 'when this computer\'s command rules permit it. Remove it.')
  }
  const names: readonly CodingAgentName[] = options.storedFile
    ? [...STRUCTURED_CODING_AGENT_NAMES, 'terminal'] : STRUCTURED_CODING_AGENT_NAMES
  onlyKeys(value.agents, names, 'codingSessions.agents')
  const agents: CodingSessionsConfig['agents'] = {}
  for (const name of names) {
    if (value.agents[name] !== undefined) agents[name] = agentConfig(name, value.agents[name])
  }
  const structured = STRUCTURED_CODING_AGENT_NAMES.some((name) => agents[name] !== undefined)
  const roots = rootList(value.roots, value.existingSessions === true || !structured)
  if (hasIsolatedRoots({ roots }) && (roots.some(root => !root.isolationId)
    || new Set(roots.map(root => root.isolationId)).size !== roots.length
    || agents.terminal || agents.claude || !agents.codex || agents.codex.accountProfiles
    || agents.codex.discoverModels || value.existingSessions)) return refuse('Invalid coding root isolation policy.')
  const maxBudgetUsd = boundedNumber(value.maxBudgetUsd, 'codingSessions.maxBudgetUsd', undefined, { min: 0, max: 1_000 })
  return {
    // Claude Code and Codex work in a named root; a terminal starts in any folder.
    roots,
    ...(value.ticketQuestions === true ? { ticketQuestions: true as const } : {}),
    ...(value.existingSessions === true ? { existingSessions: true as const } : {}),
    agents,
    agentEnv: agentEnvironment(value.agentEnv),
    maxLiveSessionsPerOwner: value.maxLiveSessionsPerOwner === null ? null : boundedNumber(
      value.maxLiveSessionsPerOwner, 'codingSessions.maxLiveSessionsPerOwner',
      options.storedFile ? LEGACY_CODING_SESSION_LIMITS.maxLiveSessionsPerOwner : undefined,
      { min: 0, max: 20, integer: true },
    ) ?? null,
    idleMinutes: boundedNumber(value.idleMinutes, 'codingSessions.idleMinutes', 30, { min: 0, max: 1_440 })!,
    maxTurnMinutes: value.maxTurnMinutes === null ? null : boundedNumber(
      value.maxTurnMinutes, 'codingSessions.maxTurnMinutes',
      options.storedFile ? LEGACY_CODING_SESSION_LIMITS.maxTurnMinutes : undefined, { min: 0, max: 1_440 },
    ) ?? null,
    ...(maxBudgetUsd === undefined ? {} : { maxBudgetUsd }),
    closeOnDaemonShutdown: value.closeOnDaemonShutdown === true,
  }
}

/** The canonical text a reviewed descriptor's `configDigest` is computed over. */
export const canonicalCodingSessionsConfig = (config: CodingSessionsConfig): string => canonicalExecutorJson(config)

/**
 * Convert runtime defaults back to the closed, provider-specific configuration
 * input — without an older build's terminal program, which is not input any more.
 */
export const codingSessionsConfigInput = (config: CodingSessionsConfig): unknown => ({
  ...config,
  agents: Object.fromEntries(Object.entries(config.agents).filter(([name]) => name !== 'terminal').map(([name, agent]) => [name, {
    command: agent.command,
    args: agent.args,
    ...(name === 'claude' ? {
      permissionMode: agent.permissionMode,
      allowedTools: agent.allowedTools,
      disallowedTools: agent.disallowedTools,
    } : {}),
    ...(agent.model !== undefined ? { model: agent.model } : {}),
    ...(agent.models !== undefined ? { models: agent.models } : {}),
    ...(agent.discoverModels === true ? { discoverModels: true } : {}),
    ...(agent.accountProfiles ? { accountProfiles: agent.accountProfiles } : {}),
    ...(agent.efforts !== undefined ? { efforts: agent.efforts } : {}),
  }])),
})

export const codingSessionsConfigDigest = (config: CodingSessionsConfig): string => (
  `sha256:${createHash('sha256').update(canonicalCodingSessionsConfig(config)).digest('hex')}`
)

/**
 * True when no reviewed digest was passed (a hand-run bridge), or when it
 * matches. Editing the file therefore changes nothing a daemon runs until a
 * person reviews the new digest.
 */
export const codingSessionsDigestMatches = (
  loaded: Pick<LoadedCodingSessionsConfig, 'digest'>,
  environment: NodeJS.ProcessEnv = process.env,
): boolean => {
  const reviewed = environment[CODING_SESSIONS_CONFIG_DIGEST_ENV]
  return reviewed === undefined || reviewed === '' || reviewed === loaded.digest
}

export const loadCodingSessionsConfig = async (configPath: string): Promise<LoadedCodingSessionsConfig> => {
  if (!isAbsolute(configPath)) refuse('The coding-sessions --config path must be absolute.')
  const info = await lstat(configPath).catch(() => undefined)
  if (!info?.isFile() || info.isSymbolicLink()) refuse('The coding-sessions --config path must be an ordinary file.')
  assertCodingSessionsConfigSize(info!.size)
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(configPath, 'utf8'))
  } catch {
    return refuse('The coding-sessions configuration is not valid JSON.')
  }
  const config = normalizeCodingSessionsConfig(parsed, { storedFile: true })
  return {
    config,
    configPath,
    digest: codingSessionsConfigDigest(config),
    stateDir: join(dirname(configPath), 'coding-sessions'),
  }
}
