import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import type { ExecutorDevTelemetry } from '@nessie/executor-protocol'
import { ownedFile, readT3Runtime, t3DataDir } from './t3-connect-discovery.js'
import { verifyT3LocalSource } from './t3-local-source.js'
import { readT3SessionDatabase } from './t3-session-reader.js'

const tools = ['git', 't3', 'node', 'pnpm', 'npm', 'bun', 'python3', 'docker', 'gh', 'fj', 'adb', 'xcodebuild']
const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.com'] : ['']

// Fixed tool names and absolute directories from the running Computer's PATH.
// Paths, environment variables and command output never enter the heartbeat.
async function toolOnPath(name: string): Promise<'available' | 'missing' | 'unknown'> {
  if (!process.env.PATH) return 'unknown'
  const directories = process.env.PATH.split(delimiter).filter(isAbsolute)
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

async function activeT3Sessions(): Promise<number | null> {
  try {
    const directory = t3DataDir()
    const runtime = await readT3Runtime(directory)
    const database = join(directory, 'statev2.sqlite')
    if (!runtime || !await ownedFile(database) || !await verifyT3LocalSource(directory, runtime)) return null
    const result = await readT3SessionDatabase(database, true)
    const current = await readT3Runtime(directory)
    if (!result || result === 'busy' || current?.pid !== runtime.pid || current.port !== runtime.port) return null
    return result.activeT3Sessions ?? null
  } catch { return null }
}

export async function readDevHostTelemetry(): Promise<ExecutorDevTelemetry> {
  const capturedAt = new Date().toISOString()
  const [count, availability] = await Promise.all([activeT3Sessions(),
    Promise.all(tools.map(async name => [name, await toolOnPath(name)] as const))])
  return { capturedAt, activeT3Sessions: count, toolchain: Object.fromEntries(availability) }
}
