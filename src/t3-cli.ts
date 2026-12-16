import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import { T3CodeMcpError } from './t3-session-model.js'

const execFileAsync = promisify(execFile)
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024
const CLI_TIMEOUT_MS = 60_000

/**
 * Resolve a direct native executable for the T3 CLI without ever invoking a shell.
 * On Windows, T3 installs a `.cmd` shim (e.g. `"C:\...\t3.exe" %*`); parse the
 * referenced `.exe` directly and fail closed if the shim cannot be resolved.
 */
export const resolveDirectT3Executable = (
  cliPath: string,
  platform: NodeJS.Platform = process.platform,
): string => {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/iu.test(cliPath)) return cliPath
  let content: string
  try {
    if (statSync(cliPath).size > 4096) {
      throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Refusing to run oversized Windows command shim.')
    }
    content = readFileSync(cliPath, 'utf8')
  } catch (error) {
    if (error instanceof T3CodeMcpError) throw error
    throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Unable to read Windows T3 CLI shim.')
  }
  const lines = content
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !/^@echo\s+off$/iu.test(line))
  if (lines.length !== 1) {
    throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Refusing to run multi-statement Windows command shim.')
  }
  const match = /^"([^"\r\n]+\.exe)"\s+%\*$/iu.exec(lines[0]!) ?? /^([^\s"\r\n]+\.exe)\s+%\*$/iu.exec(lines[0]!)
  const target = match?.[1]?.trim()
  if (!target || target.includes('%') || !isAbsolute(target)) {
    throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Refusing to run unresolved Windows command shim.')
  }
  const resolved = resolve(target)
  if (!/\.exe$/iu.test(resolved) || !existsSync(resolved)) {
    throw new T3CodeMcpError('t3_cli_unsupported_shim', 'Resolved T3 executable does not exist.')
  }
  return resolved
}

export const runT3Cli = async (cliPath: string, args: string[]): Promise<unknown> => {
  const program = resolveDirectT3Executable(cliPath)
  try {
    const { stdout } = await execFileAsync(program, args, {
      shell: false,
      windowsHide: true,
      timeout: args[1] === 'list' || args[1] === 'show' ? 20_000 : CLI_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT_BYTES,
      encoding: 'utf8',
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
