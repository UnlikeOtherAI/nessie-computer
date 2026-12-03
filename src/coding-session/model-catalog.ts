import { homedir } from 'node:os'
import {
  CodingModelIdSchema, ExecutorCodingModelSchema, ExecutorCodingEffortSchema,
  type ExecutorCodingModel, type ExecutorCodingModelCatalog, type ExecutorCodingProviderCatalog,
} from '@nessie/executor-protocol'
import { probeClaudeAccount } from '../provider-process/claude-account.js'
import { CodexRpc } from '../provider-process/codex-rpc.js'
import { buildAgentEnvironment, runCommand } from './agent-env.js'
import { codingAgentChoices, type CodingAgentConfig, type LoadedCodingSessionsConfig } from './config.js'
import { resolveProgramLaunch } from './program-launch.js'
import { STRUCTURED_CODING_AGENT_NAMES, type StructuredCodingAgentName } from './types.js'

type Agent = StructuredCodingAgentName
type Row = Record<string, unknown>
const record = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value)
const safeId = (value: unknown) => CodingModelIdSchema.safeParse(value).data
const effortLevel = (value: unknown) => ExecutorCodingEffortSchema.safeParse(value).data
const UNKNOWN = { status: 'unknown' } as const
const MAX_MODELS = 128

// Catalog copy is displayed as provider data. Drop paths, account names and control characters.
const label = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f@\\]|(?:^|\s)\/[\w.]/u.test(value)) return undefined
  return value.trim().slice(0, 300) || undefined
}

export const codingModelPolicy = (configured: CodingAgentConfig) => {
  const allowed = codingAgentChoices(configured)
  const modelFlag = configured.args.map(value => value === '--model' || value.startsWith('--model=')).lastIndexOf(true)
  const defaultModel = modelFlag === -1 ? configured.model : configured.args[modelFlag] === '--model'
    ? safeId(configured.args[modelFlag + 1]) : safeId(configured.args[modelFlag]?.slice('--model='.length))
  return {
    models: configured.discoverModels && configured.models === undefined && modelFlag === -1
      ? undefined : allowed.models,
    efforts: allowed.efforts,
    defaultModel,
  }
}

const projectModel = (agent: Agent, row: Row, configured: CodingAgentConfig): ExecutorCodingModel | undefined => {
  const codex = agent === 'codex'
  const id = safeId(codex ? row.model : row.value)
  if (!id || row.hidden === true) return undefined
  const resolvedModel = safeId(row.resolvedModel)
  const policy = codingModelPolicy(configured)
  const isDefault = policy.defaultModel === undefined ? codex ? row.isDefault === true : id === 'default'
    : id === policy.defaultModel || resolvedModel === policy.defaultModel
  const selectable = policy.models === undefined || policy.models.includes(id)
  const sourceEfforts = codex ? row.supportedReasoningEfforts : row.supportedEffortLevels
  const effortOptions = Array.isArray(sourceEfforts) ? sourceEfforts : row.supportsEffort === false ? [] : undefined
  const efforts = effortOptions && [...new Map(effortOptions.flatMap(raw => {
    const level = effortLevel(record(raw) ? raw.reasoningEffort : raw)
    if (!level) return []
    return [[level, { level, selectable: policy.efforts.includes(level),
      description: label(record(raw) ? raw.description : undefined) }] as const]
  })).values()]
  const modalities = Array.isArray(row.inputModalities)
    ? [...new Set(row.inputModalities.filter(value => value === 'text' || value === 'image'))] : undefined
  const speedTiers = Array.isArray(row.serviceTiers) ? row.serviceTiers.filter(record).slice(0, 8).flatMap(tier => {
    const name = label(tier.name)
    return name ? [{ name, description: label(tier.description) }] : []
  }) : undefined
  return ExecutorCodingModelSchema.parse({ id, resolvedModel, displayName: label(row.displayName) ?? id,
    description: label(row.description), isDefault, selectable, efforts,
    defaultEffort: effortLevel(row.defaultReasoningEffort), modalities, speedTiers,
    adaptiveThinking: typeof row.supportsAdaptiveThinking === 'boolean' ? row.supportsAdaptiveThinking : undefined,
    fastMode: typeof row.supportsFastMode === 'boolean' ? row.supportsFastMode : undefined })
}

export const projectCodingModels = (
  agent: Agent, entries: unknown, configured: CodingAgentConfig,
): ExecutorCodingProviderCatalog => {
  if (!Array.isArray(entries) || entries.length > MAX_MODELS || !entries.every(record)) return UNKNOWN
  const models = entries.flatMap(row => {
    const value = projectModel(agent, row, configured)
    const resolved = agent === 'claude' ? safeId(row.resolvedModel) : undefined
    const canonical = resolved && codingModelPolicy(configured).models?.includes(resolved)
      ? projectModel(agent, { ...row, value: resolved }, configured) : undefined
    return [value, canonical].filter((entry): entry is ExecutorCodingModel => entry !== undefined)
  })
  const distinct = [...new Map(models.map(model => [model.id, model])).values()]
  return distinct.length <= MAX_MODELS ? { status: 'listed', models: distinct } : UNKNOWN
}

export const readCodexModelPages = async (
  call: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): Promise<unknown[]> => {
  const entries: unknown[] = []
  const cursors = new Set<string>()
  const deadline = Date.now() + 10_000
  let cursor: string | undefined
  do {
    if (Date.now() >= deadline || cursors.size >= MAX_MODELS) throw new Error('Catalog timed out.')
    const page = await call('model/list', { limit: 32, includeHidden: false, ...(cursor ? { cursor } : {}) })
    if (!record(page) || !Array.isArray(page.data)) throw new Error('Catalog response is invalid.')
    entries.push(...page.data)
    if (entries.length > MAX_MODELS) throw new Error('Catalog is too large.')
    if (page.nextCursor == null) return entries
    if (typeof page.nextCursor !== 'string' || !page.nextCursor || cursors.has(page.nextCursor)) {
      throw new Error('Catalog cursor is invalid.')
    }
    cursor = page.nextCursor
    cursors.add(cursor)
  } while (true)
}

const providerCommand = (agent: Agent, command: readonly string[]): boolean => {
  const name = command[0]?.split(/[\\/]/u).at(-1) ?? ''
  if (command.length === 1) {
    return agent === 'claude' ? /^claude(?:\.exe)?$/iu.test(name) : /^codex(?:-[a-z0-9_]+)*?(?:\.exe)?$/iu.test(name)
  }
  return command.length === 2 && /^node(?:\.exe)?$/iu.test(name)
    && (agent === 'codex' ? /[/\\]@openai[/\\]codex[/\\]bin[/\\]codex\.js$/u
      : /[/\\]@anthropic-ai[/\\]claude-code[/\\]cli\.js$/u).test(command[1]!)
}

const readProviderCatalog = async (
  agent: Agent, configured: CodingAgentConfig, env: NodeJS.ProcessEnv,
): Promise<ExecutorCodingProviderCatalog> => {
  const command = await resolveProgramLaunch(configured.command, env)
  if (!command) return { status: 'unavailable', reason: 'not_installed' }
  if (!providerCommand(agent, command)) return { status: 'unknown', reason: 'unsupported_interface' }
  const [program, ...prefix] = command as [string, ...string[]]
  const statusArgs = agent === 'claude' ? ['auth', 'status', '--json'] : ['login', 'status']
  const status = await runCommand(program, [...prefix, ...statusArgs], { cwd: homedir(), env,
    timeoutMs: 4_000, maxBytes: 64 * 1024, captureStderr: true })
  if (status.missing) return { status: 'unavailable', reason: 'not_installed' }
  if (agent === 'claude') {
    const account: unknown = JSON.parse(status.stdout)
    if (!record(account) || typeof account.loggedIn !== 'boolean') return UNKNOWN
    if (!account.loggedIn) return { status: 'unavailable', reason: 'signed_out' }
    const { initialization } = await probeClaudeAccount(program, env, { prefix, usage: false })
    return projectCodingModels(agent, record(initialization) ? initialization.models : undefined, configured)
  }
  if (status.code !== 0) {
    return /^not logged in\b/imu.test(`${status.stdout}\n${status.stderr ?? ''}`.trim())
      ? { status: 'unavailable', reason: 'signed_out' } : UNKNOWN
  }
  const rpc = new CodexRpc(program, env, { prefix, timeoutMs: 3_000 })
  try {
    const entries = await readCodexModelPages((method, params) => rpc.call(method, params))
    return projectCodingModels(agent, entries, configured)
  } finally { rpc.close() }
}

/** Only the reviewed agents' native metadata, no prompts, credentials, repo settings or paid probes. */
export const createCodingModelCatalog = (loaded: LoadedCodingSessionsConfig) => {
  let pending: Promise<ExecutorCodingModelCatalog> | undefined
  let recent: ExecutorCodingModelCatalog | undefined
  return (refresh = false): Promise<ExecutorCodingModelCatalog> => {
    if (pending) return pending
    if (!refresh && recent && Date.now() - Date.parse(recent.checkedAt) < 60_000) return Promise.resolve(recent)
    const checkedAt = new Date().toISOString()
    pending = (async () => {
      const env = await buildAgentEnvironment({ config: loaded.config.agentEnv }).catch(() => undefined)
      const entries = await Promise.all(STRUCTURED_CODING_AGENT_NAMES.flatMap(agent => {
        const configured = loaded.config.agents[agent]
        if (!configured) return []
        const result = env ? readProviderCatalog(agent, configured, env).catch(() => UNKNOWN) : Promise.resolve(UNKNOWN)
        return [result.then(catalog => [agent, catalog] as const)]
      }))
      recent = { configDigest: loaded.digest, checkedAt, providers: Object.fromEntries(entries) }
      return recent
    })().finally(() => { pending = undefined })
    return pending
  }
}
