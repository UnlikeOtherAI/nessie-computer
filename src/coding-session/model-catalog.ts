import { homedir } from 'node:os'
import {
  CodingModelIdSchema, ExecutorCodingModelSchema, ExecutorCodingEffortSchema,
  type ExecutorCodingModel, type ExecutorCodingModelCatalog, type ExecutorCodingProviderCatalog,
} from '@nessie/executor-protocol'
import { claudeCodingPrincipal, claudeStatusPrincipal, codexProfileObservation, type ProfileObservation } from './profile-identity.js'
import { probeClaudeAccount } from '../provider-process/claude-account.js'
import { CodexRpc } from '../provider-process/codex-rpc.js'
import { claudeSubscription, codexSubscription } from '../provider-process/cli-quota-projection.js'
import { codingProfiles } from './profile-environment.js'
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

export const providerCommand = (agent: Agent, command: readonly string[]): boolean => {
  const name = command[0]?.split(/[\\/]/u).at(-1) ?? ''
  if (command.length === 1) {
    return agent === 'claude' ? /^claude(?:\.exe)?$/iu.test(name) : /^codex(?:-[a-z0-9_]+)*?(?:\.exe)?$/iu.test(name)
  }
  return command.length === 2 && /^node(?:\.exe)?$/iu.test(name)
    && (agent === 'codex' ? /[/\\]@openai[/\\]codex[/\\]bin[/\\]codex\.js$/u
      : /[/\\]@anthropic-ai[/\\]claude-code[/\\]cli\.js$/u).test(command[1]!)
}

export const readProviderCatalog = async (
  agent: Agent, configured: CodingAgentConfig, env: NodeJS.ProcessEnv,
  observe?: (observation: ProfileObservation) => void,
): Promise<ExecutorCodingProviderCatalog> => {
  const checkedAt = new Date().toISOString()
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
    if (configured.accountProfiles && (account.apiProvider !== 'firstParty' || account.authMethod !== 'claude.ai')) {
      return UNKNOWN
    }
    const { initialization, usage } = await probeClaudeAccount(program, env, {
      prefix, usage: !!observe, isolateMcp: true,
    })
    if (observe) {
      const reading = claudeSubscription(initialization, usage, checkedAt,
        typeof account.orgId === 'string' ? account.orgId : undefined)
      // A subscription name alone can cover several allowance tiers.
      const evidence = claudeStatusPrincipal(account)
      const principal = claudeCodingPrincipal(initialization)
      observe({ ...(principal && principal === evidence.principal ? evidence : {}), reading: { ...reading,
        status: record(usage) && usage.rate_limits_available === false ? 'unavailable' : reading.status,
        plan: reading.plan && typeof account.planTier === 'string' && account.planTier
        ? JSON.stringify([reading.plan, account.planTier]) : null } })
    }
    return projectCodingModels(agent, record(initialization) ? initialization.models : undefined, configured)
  }
  if (status.code !== 0) {
    return /^not logged in\b/imu.test(`${status.stdout}\n${status.stderr ?? ''}`.trim())
      ? { status: 'unavailable', reason: 'signed_out' } : UNKNOWN
  }
  const rpc = new CodexRpc(program, env, { prefix, timeoutMs: 3_000 })
  try {
    const entries = await readCodexModelPages((method, params) => rpc.call(method, params))
    if (configured.accountProfiles) {
      const account = await rpc.call('account/read', { refreshToken: false })
      if (!record(account) || !record(account.account) || account.account.type !== 'chatgpt') return UNKNOWN
      if (observe) {
        // Optional quota comes last. Its timeout may close the metadata process.
        const limits = await rpc.call('account/rateLimits/read', null).catch(() => null)
        const reading = codexSubscription(account, limits, checkedAt, { signedIn: true })
        observe(codexProfileObservation(account, limits, reading))
      }
    }
    return projectCodingModels(agent, entries, configured)
  } finally { rpc.close() }
}

/** A start rechecks the exact model/effort pair on the chosen profile. The
 * catalog exposes model choices only, never profile identities or balances. */
const profileCatalog = async (agent: Agent, configured: CodingAgentConfig, env: Record<string, string>) => {
  if (!configured.accountProfiles) return readProviderCatalog(agent, configured, env)
  const profiles = await codingProfiles(agent, configured.accountProfiles, env)
  const catalogs = await Promise.all(profiles.map(profile =>
    readProviderCatalog(agent, configured, profile.env).catch(() => UNKNOWN)))
  const listed = catalogs.filter(catalog => catalog.status === 'listed')
  if (!listed.length) {
    return catalogs.length && catalogs.every(catalog => catalog.status === 'unavailable') ? catalogs[0]! : UNKNOWN
  }
  const rows = new Map<string, ExecutorCodingModel>()
  const defaults = listed.map(catalog => catalog.models.find(row => row.isDefault)?.id)
  for (const catalog of listed) for (const row of catalog.models) {
    const prior = rows.get(row.id)
    const efforts = new Map((prior?.efforts ?? []).map(effort => [effort.level, effort]))
    for (const effort of row.efforts ?? []) {
      if (efforts.get(effort.level)?.selectable !== true) efforts.set(effort.level, effort)
    }
    rows.set(row.id, { ...row, selectable: !!prior?.selectable || row.selectable,
      resolvedModel: prior && prior.resolvedModel !== row.resolvedModel ? undefined : row.resolvedModel,
      isDefault: defaults.every(id => id === row.id), efforts: [...efforts.values()] })
  }
  return rows.size > MAX_MODELS ? UNKNOWN : { status: 'listed' as const, models: [...rows.values()] }
}

const MODEL_CATALOG_CACHE_MS = 15 * 60_000

/** Only the reviewed agents' native metadata, no prompts, credentials, repo settings or paid probes. */
export const createCodingModelCatalog = (loaded: LoadedCodingSessionsConfig) => {
  let pending: Promise<ExecutorCodingModelCatalog> | undefined
  let recent: ExecutorCodingModelCatalog | undefined
  return (refresh = false): Promise<ExecutorCodingModelCatalog> => {
    if (pending) return pending
    if (!refresh && recent && Date.now() - Date.parse(recent.checkedAt) < MODEL_CATALOG_CACHE_MS) {
      return Promise.resolve(recent)
    }
    const checkedAt = new Date().toISOString()
    if (loaded.config.roots.some(root => root.isolationId)) {
      return Promise.resolve({ configDigest: loaded.digest, checkedAt, providers: {} })
    }
    pending = (async () => {
      const env = await buildAgentEnvironment({ config: loaded.config.agentEnv }).catch(() => undefined)
      const entries = await Promise.all(STRUCTURED_CODING_AGENT_NAMES.flatMap(agent => {
        const configured = loaded.config.agents[agent]
        if (!configured) return []
        const result = env ? profileCatalog(agent, configured, env).catch(() => UNKNOWN) : Promise.resolve(UNKNOWN)
        return [result.then(catalog => [agent, catalog] as const)]
      }))
      recent = { configDigest: loaded.digest, checkedAt, providers: Object.fromEntries(entries) }
      return recent
    })().finally(() => { pending = undefined })
    return pending
  }
}
