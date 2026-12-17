import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { T3CodeMcpError } from './t3-session-model.js'

const execFileAsync = promisify(execFile)
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024
const CLI_TIMEOUT_MS = 60_000

export type DirectT3Launch = {
  program: string
  prefixArgs: string[]
  env?: Record<string, string>
}

const isSafeValue = (value: string) => value.length > 0 && !/["%\0\r\n]/u.test(value)

const verifyAsarScriptPath = (scriptPath: string): boolean => {
  const match = /^(.+?\.asar)[\\/](.+)$/iu.exec(scriptPath)
  if (!match) return false
  const asarArchive = resolve(match[1]!)
  const inner = match[2]!
  if (!existsSync(asarArchive)) return false
  try {
    if (!statSync(asarArchive).isFile()) return false
  } catch {
    return false
  }
  const segments = inner.split(/[\\/]/u)
  return segments.length > 0 && segments.every(segment => segment.length > 0 && segment !== '.' && segment !== '..')
}

const locateBareWindowsCli = (
  cliPath: string,
  env: NodeJS.ProcessEnv,
): string => {
  if (/[\\/]/u.test(cliPath) || cliPath.includes(':')) return cliPath
  const hasExt = /\.[a-z0-9]+$/iu.test(cliPath)
  const names = hasExt ? [cliPath] : [`${cliPath}.exe`, `${cliPath}.cmd`, `${cliPath}.bat`]
  const pathEntries = (env.PATH ?? env.Path ?? '')
    .split(';')
    .map(entry => entry.trim().replace(/^"+|"+$/gu, ''))
    .filter(entry => entry.length > 0 && isAbsolute(entry))
  for (const dir of pathEntries) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  if (cliPath.toLowerCase() === 't3') {
    const home = env.USERPROFILE?.trim() || homedir()
    for (const candidate of [join(home, '.local', 'bin', 't3.cmd'), join(home, '.t3', 'bin', 't3.cmd')]) {
      if (existsSync(candidate)) return candidate
    }
  }
  return cliPath
}

const parseDesktopLauncherShim = (
  rawLines: string[],
  env: NodeJS.ProcessEnv,
): DirectT3Launch | null => {
  const shimEnv: Record<string, string> = {}
  let guardedExe: string | undefined
  let launch: { program: string; script: string } | undefined

  for (const line of rawLines) {
    if (/^@echo\s+off$/iu.test(line)) continue
    if (/^rem(?:\s.*)?$/iu.test(line)) continue
    if (/^setlocal(?:\s+[a-z0-9\s]+)?$/iu.test(line)) continue
    if (/^:run$/iu.test(line)) continue
    if (/^set\s+"t3_exit=%ERRORLEVEL%"$/iu.test(line)) continue
    if (/^exit\s+\/b\s+(?:127|%t3_exit%)$/iu.test(line)) continue
    if (/^echo\s+[^%&|<>^\r\n]+\s+1>&2$/iu.test(line)) continue

    const setMatch =
      /^set\s+"(T3CODE_CLI_PATH|T3CODE_HOME|ELECTRON_RUN_AS_NODE|T3CODE_DESKTOP_CLI_LAUNCHER)=([^"%\r\n]+)"$/iu
        .exec(line)
    if (setMatch) {
      const key = setMatch[1]!.toUpperCase()
      const value = setMatch[2]!.trim()
      if (!isSafeValue(value)) return null
      if ((key === 'ELECTRON_RUN_AS_NODE' || key === 'T3CODE_DESKTOP_CLI_LAUNCHER') && value !== '1') return null
      shimEnv[key] = value
      continue
    }

    const homeDefaultMatch = /^if\s+not\s+defined\s+T3CODE_HOME\s+set\s+"T3CODE_HOME=([^"%\r\n]+)"$/iu.exec(line)
    if (homeDefaultMatch) {
      const value = homeDefaultMatch[1]!.trim()
      if (!isSafeValue(value)) return null
      if (!env.T3CODE_HOME) shimEnv.T3CODE_HOME = value
      continue
    }

    const existMatch = /^if\s+exist\s+"([^"%\r\n]+\.exe)"\s+goto\s+run$/iu.exec(line)
    if (existMatch) {
      const target = existMatch[1]!.trim()
      if (!isAbsolute(target)) return null
      guardedExe = resolve(target)
      continue
    }

    const cmdMatch = /^"([^"%\r\n]+\.exe)"\s+"([^"%\r\n]+\.(?:mjs|cjs|js))"\s+%\*$/iu.exec(line)
    if (cmdMatch && !launch) {
      const exe = cmdMatch[1]!.trim()
      const script = cmdMatch[2]!.trim()
      if (!isAbsolute(exe) || !isAbsolute(script)) return null
      launch = { program: resolve(exe), script }
      continue
    }

    return null
  }

  if (!launch || shimEnv.ELECTRON_RUN_AS_NODE !== '1') return null
  if (guardedExe && guardedExe.toLowerCase() !== launch.program.toLowerCase()) return null
  if (!/\.exe$/iu.test(launch.program) || !existsSync(launch.program)) {
    throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Resolved T3 executable does not exist.')
  }
  const scriptExists = existsSync(resolve(launch.script)) || verifyAsarScriptPath(launch.script)
  if (!scriptExists) {
    throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Resolved T3 desktop script does not exist.')
  }
  return { program: launch.program, prefixArgs: [launch.script], env: shimEnv }
}

/**
 * Resolve a direct native executable launch for the T3 CLI without ever invoking a shell.
 * On Windows, T3 installs either a single-line `.cmd` shim (`"C:\...\t3.exe" %*`) or the
 * T3 Code desktop launcher shim (`ELECTRON_RUN_AS_NODE=1` + `"T3 Code.exe" "...\bin.mjs" %*`).
 * Parse the referenced `.exe` (and optional desktop script) directly and fail closed otherwise.
 */
export const resolveDirectT3Launch = (
  cliPath: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): DirectT3Launch => {
  if (platform !== 'win32') return { program: cliPath, prefixArgs: [] }
  const candidate = locateBareWindowsCli(cliPath, env)
  if (!/\.(?:cmd|bat)$/iu.test(candidate)) return { program: candidate, prefixArgs: [] }
  let content: string
  try {
    if (statSync(candidate).size > 4096) {
      throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Refusing to run oversized Windows command shim.')
    }
    content = readFileSync(candidate, 'utf8')
  } catch (error) {
    if (error instanceof T3CodeMcpError) throw error
    throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Unable to read Windows T3 CLI shim.')
  }
  const rawLines = content
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line.length > 0)
  const effectiveLines = rawLines.filter(line => !/^@echo\s+off$/iu.test(line))
  if (effectiveLines.length === 1) {
    const match = /^"([^"\r\n]+\.exe)"\s+%\*$/iu.exec(effectiveLines[0]!)
      ?? /^([^\s"\r\n]+\.exe)\s+%\*$/iu.exec(effectiveLines[0]!)
    const target = match?.[1]?.trim()
    if (!target || target.includes('%') || !isAbsolute(target)) {
      throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Refusing to run unresolved Windows command shim.')
    }
    const resolved = resolve(target)
    if (!/\.exe$/iu.test(resolved) || !existsSync(resolved)) {
      throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Resolved T3 executable does not exist.')
    }
    return { program: resolved, prefixArgs: [] }
  }
  const desktop = parseDesktopLauncherShim(rawLines, env)
  if (desktop) return desktop
  throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Refusing to run multi-statement Windows command shim.')
}

export const resolveDirectT3Executable = (
  cliPath: string,
  platform: NodeJS.Platform = process.platform,
): string => resolveDirectT3Launch(cliPath, platform).program

export const runT3Cli = async (cliPath: string, args: string[]): Promise<unknown> => {
  const launch = resolveDirectT3Launch(cliPath)
  try {
    const { stdout } = await execFileAsync(launch.program, [...launch.prefixArgs, ...args], {
      shell: false,
      windowsHide: true,
      timeout: args[1] === 'list' || args[1] === 'show' ? 20_000 : CLI_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT_BYTES,
      encoding: 'utf8',
      ...(launch.env ? { env: { ...process.env, ...launch.env } } : {}),
    })
    const trimmed = stdout.trim()
    if (!trimmed) return { ok: true }
    try {
      return JSON.parse(trimmed) as unknown
    } catch {
      return { text: trimmed }
    }
  } catch {
    // execFile includes arguments and stderr in errors. Neither is safe to return.
    throw new T3CodeMcpError('t3_cli_failed', 'The local T3 Code command failed.')
  }
}
