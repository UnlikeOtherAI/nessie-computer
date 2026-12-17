import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { t3RemoteMatches } from '@nessie/executor-protocol/t3-repository-identity'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { z } from 'zod'
import { readT3Runtime, t3DataDir } from './t3-connect-discovery.js'
import { verifyT3LocalSource } from './t3-local-source.js'

const id = z.string().min(1).max(200)
const wireId = z.string().min(1).max(8192)
const value = z.union([wireId, z.boolean()])
export const requestedT3Options = z.record(id.regex(/^[A-Za-z][\w.-]*$/u), value)
  .refine(options => Object.keys(options).length <= 32)
const option = z.object({ id: wireId, values: z.array(value).max(1024) })
const model = z.object({ id: wireId, options: z.array(option.nullable().catch(null)).max(256).optional() })
const provider = z.object({ providerInstanceId: wireId, constraints: z.array(z.string()).max(128),
  models: z.array(model.nullable().catch(null)).max(4096) })
const catalog = z.object({ providers: z.array(provider.nullable().catch(null)).max(512) })

const effortIds = new Set(['effort', 'reasoning_effort', 'reasoningEffort', 'thought_level', 'reasoning'])

export function resolveT3Options(raw: unknown, instanceId: string, modelId: string,
  requested: Record<string, string | boolean>, effort?: string) {
  const parsed = catalog.safeParse(raw)
  if (!parsed.success) return null
  const [instance, duplicate] = parsed.data.providers.filter(item => item?.providerInstanceId === instanceId)
  if (!instance || duplicate || instance.constraints.some(text => text !== 'No V2 provider adapter is registered.')) {
    return null
  }
  const [advertised, duplicateModel] = instance.models.filter(item => item?.id === modelId)
  if (!advertised || duplicateModel) return null
  const options = { ...requested }
  if (effort !== undefined) {
    const [entry, other] = advertised.options?.filter(item => item && effortIds.has(item.id)) ?? []
    if (!entry || other || Object.hasOwn(options, entry.id)) return null
    options[entry.id] = effort
  }
  for (const [key, selected] of Object.entries(options)) {
    const [entry, other] = advertised.options?.filter(item => item?.id === key) ?? []
    // The CLI encodes the literal strings "true" and "false" as booleans.
    if (!entry || other || !entry.values.includes(selected) || selected === 'true' || selected === 'false'
      || (typeof selected === 'string' && (selected !== selected.trim() || selected.includes('\0')))) return null
  }
  return options
}

export type RunCli = (cli: string, args: string[]) => Promise<unknown>
export type ReadTool = (name: 'orchestrator_capabilities' | 't3_project_read' | 't3_project_list'
  | 't3_thread_read' | 't3_thread_list',
  args: Record<string, unknown>) => Promise<unknown>
export type WithT3Read = <T>(cli: string, run: RunCli,
  read: (call: ReadTool, keepRead?: (work: Promise<unknown>) => void) => Promise<T>) => Promise<T>
const sessionSchema = z.object({
  token: z.string().min(1).max(4096), sessionId: id, subject: z.literal('mcp-client'),
  method: z.literal('bearer-access-token'), scopes: z.array(z.enum(['orchestration:read', 'orchestration:operate'])),
})

export async function withT3Loopback<T>(cli: string, run: RunCli, operate: boolean,
  action: (client: Client, keepRead: (work: Promise<unknown>) => void) => Promise<T>): Promise<T> {
  const directory = t3DataDir()
  const runtime = await readT3Runtime(directory)
  if (!runtime || !await verifyT3LocalSource(directory, runtime)) throw new Error('T3 catalogue is unavailable.')
  const scopes = operate ? ['orchestration:read', 'orchestration:operate'] : ['orchestration:read']
  // This short-lived bearer session stays in the verified owner's loopback connection.
  const issued = sessionSchema.parse(await run(cli, ['auth', 'session', 'issue',
    '--subject', 'mcp-client', ...scopes.flatMap(scope => ['--scope', scope]), '--ttl', '2m',
    '--label', 'Nessie Computer T3 session access', '--json']))
  const { token, sessionId } = issued
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', runtime.origin), {
    requestInit: { redirect: 'error', headers: { Authorization: 'Bearer ' + token } },
  })
  const client = new Client({ name: 'nessie-computer-t3', version: '1.0.0' })
  let pending: Promise<unknown> | undefined
  try {
    if (issued.scopes.length !== scopes.length || !issued.scopes.every(scope => scopes.includes(scope))) {
      throw new Error('T3 Code issued a different scope.')
    }
    await client.connect(transport, { timeout: 5000 })
    return await action(client, work => { pending = work })
  } finally {
    void Promise.resolve(pending).catch(() => undefined).then(() => {
      void client.close().catch(() => undefined)
      void run(cli, ['auth', 'session', 'revoke', '--', sessionId]).catch(() => undefined)
    })
  }
}

export const withT3Read: WithT3Read = (cli, run, read) => withT3Loopback(cli, run, false, (client, keepRead) =>
  read(async (name, args) => {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 5000 })
    if (result.isError) throw new Error('T3 catalogue or run evidence is unavailable.')
    return result.structuredContent
  }, keepRead))

const t3Project = z.object({ id, workspaceRoot: z.string().max(4096).refine(isAbsolute),
  archivedAt: z.string().nullish(), deletedAt: z.string().nullish() })
const t3Projects = z.object({ projects: z.array(t3Project.nullable().catch(null)).max(100),
  nextCursor: z.number().int().nonnegative().nullable() })
const runGit = promisify(execFile)

type Repository = { host: string; repository: string }
async function checkCheckout(project: z.infer<typeof t3Project>, baseRef: string, expected?: Repository) {
  const { id: projectId, workspaceRoot: cwd } = project
  if (project.archivedAt || project.deletedAt) return { projectId, repositoryCheckout: 'unknown' }
  const options = { cwd, timeout: 5000, maxBuffer: 4096, windowsHide: true }
  try {
    const { stdout } = await runGit('git', ['rev-parse', '--is-inside-work-tree'], options)
    if (stdout.trim() !== 'true') return { projectId, repositoryCheckout: 'checkout_required' }
  } catch (error) {
    return { projectId, repositoryCheckout: (error as { code?: unknown }).code === 128 ? 'checkout_required' : 'unknown' }
  }
  if (expected) {
    try {
      const { stdout } = await runGit('git', ['config', '--get', 'remote.origin.url'], options)
      if (!t3RemoteMatches(stdout.trim(), expected.host, expected.repository)) {
        return { projectId, repositoryCheckout: 'repository_mismatch' }
      }
    } catch { return { projectId, repositoryCheckout: 'repository_mismatch' } }
  }
  try {
    const approvedRef = expected ? 'refs/remotes/' + baseRef : baseRef
    const { stdout } = await runGit('git', ['rev-parse', '--verify', '--quiet', '--end-of-options',
      approvedRef + '^{commit}'], options)
    const baseCommit = stdout.trim()
    if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(baseCommit)) return { projectId, repositoryCheckout: 'unknown' }
    return { projectId, repositoryCheckout: 'base_resolves', baseRef, baseCommit }
  } catch (error) {
    return { projectId, baseRef, repositoryCheckout: (error as { code?: unknown }).code === 1
      ? 'base_unavailable' : 'unknown' }
  }
}

export async function t3CheckoutObservation(projectId: string, baseRef: string, call: ReadTool,
  expected?: Repository) {
  const result = t3Project.safeParse(await call('t3_project_read', { projectId }))
  if (!result.success || result.data.id !== projectId) return { projectId, repositoryCheckout: 'unknown' }
  return checkCheckout(result.data, baseRef, expected)
}

export async function t3CheckoutProjects(baseRef: string, call: ReadTool, expected: Repository) {
  const list = t3Projects.parse(await call('t3_project_list', { cursor: 0, limit: 25 }))
  const projects = await Promise.all(list.projects.flatMap(project =>
    project ? [checkCheckout(project, baseRef, expected)] : []))
  const matches = projects.filter(item => ['base_resolves', 'base_unavailable'].includes(item.repositoryCheckout))
  return { projects: matches, projectsTruncated: list.nextCursor !== null, baseRef }
}

export const unknownT3Observation = { executedModel: 'unknown', effort: 'unknown' }
const receipt = z.object({ threadId: id, runId: id.nullish() })
const observedRuns = z.object({ thread: z.object({ threadId: id }), recentRuns: z.array(z.object({
  runId: id, startedAt: z.string().datetime().nullish(), executedModel: id.nullish(),
  executedEffort: id.nullish(),
})).max(50).optional() })

export async function t3LaunchObservation(raw: unknown, call: ReadTool) {
  const launched = receipt.safeParse(raw)
  if (!launched.success || !launched.data.runId) return unknownT3Observation
  const result = observedRuns.safeParse(await call('t3_thread_read', {
    threadId: launched.data.threadId, view: 'activity', runLimit: 1, limit: 1,
  }).catch(() => null))
  if (!result.success || result.data.thread.threadId !== launched.data.threadId) return unknownT3Observation
  const run = result.data.recentRuns?.find(item => item.runId === launched.data.runId && item.startedAt)
  return { executedModel: run?.executedModel ?? 'unknown', effort: run?.executedEffort ?? 'unknown' }
}
