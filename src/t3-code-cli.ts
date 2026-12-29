import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, win32 } from 'node:path'
import { promisify } from 'node:util'

export const EXECUTOR_T3_CODE_MCP_SERVER_NAME = 't3-code'
const exec = promisify(execFile)
const moved = 'echo T3 Code has moved or been removed. Open the app once to update this command. 1>&2'
const marker = "rem Written by T3 Code: runs the desktop app's bundled t3 CLI."
const desktopEntry = 'resources\\server.asar\\apps\\server\\dist\\bin.mjs'

export class T3CodeMcpError extends Error {
  override readonly name = 'T3CodeMcpError'
  constructor(readonly code: string, message?: string, readonly beforeSpawn = false) {
    super(message ?? code)
  }
}

export function safeT3Reason(value: unknown) {
  if (typeof value !== 'string') return undefined
  const line = value.trim()
  // T3's display text can contain local paths and transport details.
  if (!line || /[\\/<>\p{Cc}\p{Cf}]|[A-Za-z0-9_-]{48,}/u.test(line)) return undefined
  return line.slice(0, 240)
}

type T3CliLaunch = { program: string; prefix: string[]; env?: NodeJS.ProcessEnv }
const unsupported = () => new T3CodeMcpError('t3_cli_unsupported_shim', 'Refusing an unrecognized T3 Code CLI shim.')
const drives = /^[A-Za-z]:\\[^"%\r\n]+$/u

function desktopLaunch(cliPath: string, lines: string[]): T3CliLaunch {
  const [echo, comment, mode, ...tail] = lines
  if (echo !== '@echo off' || comment !== marker || mode !== 'setlocal EnableExtensions DisableDelayedExpansion') {
    throw unsupported()
  }
  const utf8 = tail[0] === 'for /f "tokens=2 delims=:." %%c in (\'chcp\') do set "t3_codepage=%%c"'
  if (utf8 && tail.splice(0, 2)[1] !== 'chcp 65001 >nul') throw unsupported()
  const [launcher, home, electron, desktop, ...body] = tail
  const quoted = (line: string | undefined, prefix: string) =>
    line?.startsWith(prefix) && line.endsWith('"') ? line.slice(prefix.length, -1).replaceAll('%%', '%') : ''
  const launcherPath = quoted(launcher, 'set "T3CODE_CLI_PATH=')
  const homePath = quoted(home, 'if not defined T3CODE_HOME set "T3CODE_HOME=')
  const run = body.find(line => /^"[^"\r\n]+\.exe" "[^"\r\n]+\.mjs" %\*$/iu.test(line))
  const target = run?.match(/^"([^"]+)" "([^"]+)" %\*$/u)
  const program = target?.[1]?.replaceAll('%%', '%') ?? ''
  const entry = target?.[2]?.replaceAll('%%', '%') ?? ''
  const guard = 'if exist "' + target?.[1] + '" goto run'
  const restore = utf8 ? ['chcp %t3_codepage% >nul'] : []
  const expected = [guard, ...restore, moved, 'exit /b 127', ':run', run, 'set "t3_exit=%ERRORLEVEL%"',
    ...restore, 'exit /b %t3_exit%']
  if (body.join('\n') !== expected.join('\n') || !drives.test(launcherPath) || !drives.test(homePath)
    || win32.normalize(cliPath).toLowerCase() !== win32.normalize(launcherPath).toLowerCase()
    || electron !== 'set "ELECTRON_RUN_AS_NODE=1"' || desktop !== 'set "T3CODE_DESKTOP_CLI_LAUNCHER=1"'
    || !drives.test(program) || !/^T3 Code(?: \((?:Beta|Nightly)\))?\.exe$/iu.test(win32.basename(program))
    || win32.join(win32.dirname(program), desktopEntry).toLowerCase() !== win32.normalize(entry).toLowerCase()
    || !existsSync(program)) throw unsupported()
  return { program, prefix: [entry], env: { ...process.env, T3CODE_CLI_PATH: launcherPath,
    T3CODE_HOME: process.env.T3CODE_HOME || homePath, ELECTRON_RUN_AS_NODE: '1', T3CODE_DESKTOP_CLI_LAUNCHER: '1' } }
}

/** Resolve only the published desktop launcher or the existing one-line native shim. */
export function resolveT3CliLaunch(cliPath: string, platform: NodeJS.Platform = process.platform): T3CliLaunch {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/iu.test(cliPath)) return { program: cliPath, prefix: [] }
  let content: string
  try {
    if (statSync(cliPath).size > 4096) throw unsupported()
    content = readFileSync(cliPath, 'utf8')
  } catch { throw unsupported() }
  const lines = content.trim().split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
  if (lines[1] === marker) return desktopLaunch(cliPath, lines)
  const commands = lines.filter(line => !/^@echo\s+off$/iu.test(line))
  const line = commands[0] ?? ''
  const match = /^"([^"\r\n]+\.exe)"\s+%\*$/iu.exec(line) ?? /^([^\s"\r\n]+\.exe)\s+%\*$/iu.exec(line)
  const program = match?.[1]
  if (commands.length !== 1 || !program || program.includes('%') || !isAbsolute(program)
    || !existsSync(program)) throw unsupported()
  return { program, prefix: [] }
}

export const resolveDirectT3Executable = (cliPath: string, platform: NodeJS.Platform = process.platform) =>
  resolveT3CliLaunch(cliPath, platform).program

export async function runT3Launch(
  launch: T3CliLaunch, args: string[], timeout = 60_000, signal?: AbortSignal,
): Promise<unknown> {
  try {
    const { stdout } = await exec(launch.program, [...launch.prefix, ...args], {
      env: launch.env, shell: false, windowsHide: true, timeout, signal, maxBuffer: 256 * 1024, encoding: 'utf8',
    })
    const trimmed = stdout.trim()
    if (!trimmed) return { ok: true }
    try { return JSON.parse(trimmed) as unknown } catch { return { text: trimmed } }
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error ? error.stderr : undefined
    const reason = typeof stderr === 'string' ? stderr.split(/\r?\n/u).map(safeT3Reason).find(Boolean) : undefined
    throw new T3CodeMcpError('t3_cli_failed', reason ?? 'T3 CLI rejected the request or did not answer.')
  }
}

export const runT3Cli = (cliPath: string, args: string[]) => runT3Launch(resolveT3CliLaunch(cliPath), args)
