import { execFile } from 'node:child_process'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { get } from 'node:http'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { windowsOwnServer, type T3Runtime } from './t3-local-source.js'

const run = async (program: string, args: string[]) => (await promisify(execFile)(program, args, {
  windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024, encoding: 'utf8',
})).stdout.trim()

export const windowsMetricsPortScript = (
  runtime: Pick<T3Runtime, 'pid' | 'hiddenSince'>, directory: string,
): string => [
  ...windowsOwnServer(runtime, [directory, join(directory, 'server-runtime.json')]),
  `$child = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${runtime.pid} AND Name = 'cloudflared.exe'" -Property ProcessId,CreationDate)`,
  // An older connector belonged to an earlier process with this id.
  'if ($child.Count -ne 1 -or $child[0].CreationDate -lt $p.CreationDate) { exit }',
  '(Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -OwningProcess $child[0].ProcessId).LocalPort',
].join('\n')

// Only inspect the managed connector child of T3's published runtime. Neither
// command lines (which can contain a tunnel token) nor open ports on the LAN
// are discovery inputs.
const metricsPort = async (runtime: T3Runtime, directory: string) => {
  if (process.platform === 'win32') {
    const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const encoded = Buffer.from(windowsMetricsPortScript(runtime, directory), 'utf16le').toString('base64')
    return Number(await run(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]))
  }
  if (process.platform !== 'linux' && process.platform !== 'darwin') return undefined
  const child = await run('/usr/bin/pgrep', ['-P', String(runtime.pid), '-x', 'cloudflared'])
  if (!/^[1-9]\d{0,9}$/u.test(child)) return undefined
  const output = await run(process.platform === 'darwin' ? '/usr/sbin/lsof' : '/usr/bin/lsof',
    ['-nP', '-a', '-p', child, '-iTCP@127.0.0.1', '-sTCP:LISTEN', '-Fn'])
  const ports = [...output.matchAll(/^n127\.0\.0\.1:(\d+)$/gmu)]
  return ports.length === 1 ? Number(ports[0]?.[1]) : undefined
}

// Pin the transport to the connector's IPv4 loopback listener. No proxy,
// redirect following, connection reuse or URL supplied by the runtime file.
const statusJson = (port: number, path: 'ready' | 'config'): Promise<unknown> =>
  new Promise((resolve, reject) => {
    get({ hostname: '127.0.0.1', port, path: '/' + path, agent: false, signal: AbortSignal.timeout(1500) }, res => {
      res.on('error', reject)
      if (res.statusCode !== 200) {
        res.destroy()
        return resolve(undefined)
      }
      const chunks: Buffer[] = []
      let length = 0
      res.on('data', (chunk: Buffer) => {
        length += chunk.length
        if (length > 64 * 1024) {
          res.destroy()
          return resolve(undefined)
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { resolve(undefined) }
      })
    }).on('error', reject)
  })

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const t3ConnectHost = (origin: string, ready: unknown, report: unknown): string | undefined => {
  if (!record(ready) || typeof ready.readyConnections !== 'number' || ready.readyConnections < 1
    || !record(report) || !record(report.config) || !Array.isArray(report.config.ingress)) return undefined
  const rules = report.config.ingress.filter((rule: unknown) =>
    record(rule) && rule.service === origin && rule.hostname)
  const host: unknown = rules.length === 1 && rules[0].hostname
  return typeof host === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.t3coderelay\.com$/u.test(host)
    ? host : undefined
}

export const t3DataDir = () => join(process.env.T3CODE_HOME || join(homedir(), '.t3'), 'userdata')

export const ownedFile = async (file: string, maximum = Infinity) => {
  const info = await lstat(file)
  return info.isFile() && info.size <= maximum && (!process.getuid || info.uid === process.getuid())
}

const insideProfile = async (directory: string) => {
  const path = relative(await realpath(homedir()), await realpath(directory))
  return path !== '' && !path.startsWith('..') && !isAbsolute(path)
}

export const readT3Runtime = async (directory = t3DataDir()) => {
  const file = join(directory, 'server-runtime.json')
  if (!await ownedFile(file, 16 * 1024)) return undefined
  const runtime: unknown = JSON.parse(await readFile(file, 'utf8'))
  if (!record(runtime) || runtime.version !== 1 || typeof runtime.pid !== 'number'
    || !Number.isSafeInteger(runtime.pid) || runtime.pid < 1 || runtime.pid > 0xffffffff
    || typeof runtime.port !== 'number' || !Number.isInteger(runtime.port) || runtime.port < 1 || runtime.port > 65535
    || runtime.origin !== `http://127.0.0.1:${runtime.port}`) return undefined
  const found = { pid: runtime.pid, port: runtime.port, origin: runtime.origin }
  try {
    process.kill(runtime.pid, 0)
    return found
  } catch (error) {
    // Windows refuses to let this process signal an elevated T3, or anyone else's process.
    // windowsOwnServer proves which. It can do so only inside this person's profile:
    // elsewhere someone else may replace a parent folder while the check runs.
    const hiddenSince = typeof runtime.startedAt === 'string' ? Date.parse(runtime.startedAt) : Number.NaN
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM'
      || !Number.isSafeInteger(hiddenSince) || hiddenSince > Date.now()
      || !await insideProfile(directory)) throw error
    return { ...found, hiddenSince }
  }
}

/** T3 Code's server-runtime.json and the two status documents read by ManagedEndpointRuntime. */
export const discoverT3Connect = async (): Promise<string | undefined> => {
  try {
    const directory = t3DataDir()
    const runtime = await readT3Runtime(directory)
    if (!runtime) return undefined
    const port = await metricsPort(runtime, directory)
    if (!port || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
    const ready = await statusJson(port, 'ready')
    return t3ConnectHost(String(runtime.origin), ready, await statusJson(port, 'config'))
  } catch {
    // A stopped or unsupported server has no suggestion. Never log its metadata.
    return undefined
  }
}
