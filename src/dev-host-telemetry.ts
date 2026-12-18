import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import type { ExecutorDevTelemetry } from '@nessie/executor-protocol'
import { ownedFile, readT3Runtime, t3DataDir } from './t3-connect-discovery.js'
import { verifyT3LocalSource } from './t3-local-source.js'
import { readT3SessionDatabase } from './t3-session-reader.js'

const tools = ['git', 't3', 'node', 'pnpm', 'npm', 'bun', 'python3', 'docker', 'gh', 'fj', 'adb', 'xcodebuild', 'dotnet']
const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.com'] : ['']

// Fixed tool names and absolute directories from the running Computer's PATH.
// Paths, environment variables and command output never enter the heartbeat.
export async function toolOnPath(name: string, searchPath = process.env.PATH): Promise<'available' | 'missing' | 'unknown'> {
  if (!searchPath) return 'unknown'
  const directories = searchPath.split(delimiter).filter(isAbsolute)
  let uncertain = directories.length === 0
  for (const dir of directories) {
    for (const extension of extensions) {
      const path = join(dir, name + extension)
      try {
        if (!(await stat(path)).isFile()) continue
        await access(path, constants.X_OK)
        return 'available'
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') uncertain = true
      }
    }
  }
  return uncertain ? 'unknown' : 'missing'
}

async function activeT3Sessions(signal?: AbortSignal): Promise<Pick<ExecutorDevTelemetry, 'activeT3Sessions' | 'activeT3ThreadIds'>> {
  const unknown = { activeT3Sessions: null }
  try {
    const directory = t3DataDir()
    const runtime = await readT3Runtime(directory)
    const database = join(directory, 'statev2.sqlite')
    const budget = signal && { until: Date.now() + 10_000, signal }
    if (!runtime || !await ownedFile(database)
      || !await verifyT3LocalSource(directory, runtime, false, budget)) return unknown
    const result = await readT3SessionDatabase(database, true)
    const current = await readT3Runtime(directory)
    if (!result || result === 'busy' || current?.pid !== runtime.pid || current.port !== runtime.port) return unknown
    return { activeT3Sessions: result.activeT3Sessions ?? null,
      ...(result.activeT3ThreadIds ? { activeT3ThreadIds: result.activeT3ThreadIds } : {}) }
  } catch { return unknown }
}

export async function readDevHostTelemetry(signal?: AbortSignal): Promise<ExecutorDevTelemetry> {
  const capturedAt = new Date().toISOString()
  const [sessions, availability] = await Promise.all([activeT3Sessions(signal),
    Promise.all(tools.map(async name => [name, await toolOnPath(name)] as const))])
  return { capturedAt, ...sessions, toolchain: Object.fromEntries(availability) }
}
