import { execFile } from 'node:child_process'
import { lstat, readFile, readdir, readlink, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

/** `hiddenSince` is when T3 wrote its runtime file, set only when Windows hides the process from this one. */
export type T3Runtime = { pid: number; port: number; hiddenSince?: number }
type Runtime = T3Runtime
const database = 'statev2.sqlite'
// The official Windows and macOS bundles use the product name. Linux ships t3code.
const desktopPrograms = ['T3 Code', 'T3 Code (Beta)', 'T3 Code (Nightly)']
const cliPrograms = ['t3', 't3code', 't3-code', 'node', 'bun']
const windowsPrograms = [...cliPrograms, ...desktopPrograms]
/**
 * PowerShell that stops unless `$p` is this person's T3 server and the paths are theirs.
 * The folder that holds T3's files comes first.
 *
 * Windows hides the owner of an elevated process from an ordinary one, even when
 * one person runs both, and answers the same for another person's process. A
 * hidden server is accepted only where nobody else may change its files, their
 * folder or its parent, and only if it was created before T3 wrote its runtime
 * file. It has then held its id ever since, so it is the process that wrote it.
 */
export const windowsOwnServer = ({ pid, hiddenSince }: Pick<T3Runtime, 'pid' | 'hiddenSince'>, paths: string[]) => [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  '$owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  'if ((Get-Process -Id ' + pid + ').ProcessName -notin '
    + windowsPrograms.map(name => "'" + name + "'").join(',') + ') { exit }',
  '$p = Get-CimInstance Win32_Process -Filter "ProcessId = ' + pid + '"',
  '$process = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid',
  // 2 is access denied.
  'if ($process.ReturnValue -eq 2) { ' + (hiddenSince === undefined ? 'exit'
    : 'if (([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() -gt ' + hiddenSince + ') { exit }') + ' }',
  'elseif ($process.Sid -ne $owner) { exit }',
  ...(hiddenSince === undefined ? windowsOwnPaths(paths, false)
    : windowsOwnPaths([dirname(paths[0]!), ...paths], true)),
]
// An elevated T3 creates its files for the administrators. `exclusive` also stops when anyone else may change a path.
const windowsOwnPaths = (paths: string[], exclusive: boolean) => [
  'foreach ($path in @(' + paths.map(path => "'" + path.replaceAll("'", "''") + "'").join(',') + ')) {',
  '  $acl = if ([IO.Directory]::Exists($path)) { [IO.Directory]::GetAccessControl($path) }',
  '    else { [IO.File]::GetAccessControl($path) }',
  "  if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -notin $owner,'S-1-5-32-544') { exit }",
  ...(exclusive ? [
    '  foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {',
    "    if ($rule.AccessControlType -eq 'Allow' -and $rule.PropagationFlags -notmatch 'InheritOnly' -and",
    "      $rule.IdentityReference.Value -notin $owner,'S-1-5-32-544','S-1-5-18' -and",
    // Any right to write, append, delete, or change attributes, permissions or owner.
    '      ([int]$rule.FileSystemRights -band 0x500D0156)) { exit }',
    '  }',
  ] : []),
  '}',
]
const macHelpers = [' Helper', ' Helper (GPU)', ' Helper (Plugin)', ' Helper (Renderer)']
export function isT3ServerProgram(name: string, platform: NodeJS.Platform) {
  const macPrograms = desktopPrograms.flatMap(program => [program, ...macHelpers.map(suffix => program + suffix)])
  const allowed = platform === 'win32' ? windowsPrograms
    : [...cliPrograms, 'nodejs', ...(platform === 'darwin' ? macPrograms : [])]
  return allowed.some(program => program.toLowerCase() === name.toLowerCase())
}
const files = ['server-runtime.json', 'environment-id', database, database + '-wal', database + '-shm']
export type VerifyBudget = { until: number; signal: AbortSignal }
const run = async (program: string, args: string[], budget?: VerifyBudget) => {
  // Starting PowerShell and its queries takes 3 to 5 seconds on a slower Windows computer.
  const timeout = budget ? budget.until - Date.now() : process.platform === 'win32' ? 10_000 : 4000
  if (timeout <= 0) throw new Error('T3 verification deadline reached')
  return (await promisify(execFile)(program, args, {
    windowsHide: true, timeout, signal: budget?.signal, maxBuffer: 128 * 1024, encoding: 'utf8',
  })).stdout.trim()
}

const ownedPaths = async (directory: string) => {
  const canonical = await realpath(directory)
  if (process.platform === 'win32' ? canonical.toLowerCase() !== resolve(directory).toLowerCase()
    : canonical !== resolve(directory)) return undefined
  const directoryInfo = await lstat(directory)
  if (!directoryInfo.isDirectory() || (process.getuid
    && (directoryInfo.uid !== process.getuid() || (directoryInfo.mode & 0o022) !== 0))) return undefined
  // Ubuntu's default umask leaves T3's environment-id writable by the person's group. Nobody
  // else can reach a file by its only name inside a folder closed to them.
  const closed = (directoryInfo.mode & 0o077) === 0
  const paths = [directory]
  for (const [index, filename] of files.entries()) {
    const path = join(directory, filename)
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!info) {
      if (index < 3) return undefined
      continue
    }
    if (!info.isFile() || (process.getuid && (info.uid !== process.getuid()
      || ((info.mode & 0o022) !== 0 && !(closed && info.nlink === 1))))) return undefined
    paths.push(path)
  }
  return paths
}

export const windowsOwnsPorts = async (runtime: Runtime, paths: string[], bearer: boolean, execute = run) => {
  const { pid, port } = runtime
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = [
    ...windowsOwnServer(runtime, paths),
    bearer ? '$addresses = @("127.0.0.1")' : '$addresses = @("127.0.0.1","0.0.0.0","::","::ffff:127.0.0.1")',
    'Get-NetTCPConnection -State Listen -LocalPort ' + port
      + ' | Where-Object { $_.LocalAddress -in $addresses } | ForEach-Object { $_.OwningProcess }',
  ].join('\n')
  const output = await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', script])
  const owners = output.trim().split(/\s+/u)
  return owners.includes(String(pid)) && (!bearer || owners.every(owner => owner === String(pid)))
}

const linuxOwnsPorts = async ({ pid, port }: Runtime, bearer: boolean) => {
  const proc = '/proc/' + pid
  const descriptors = join(proc, 'fd')
  const sockets = new Set(await Promise.all((await readdir(descriptors)).map(fd =>
    readlink(join(descriptors, fd)).catch(() => ''))))
  for (const table of ['tcp', 'tcp6']) {
    const rows = (await readFile(join(proc, 'net', table), 'utf8').catch(() => '')).split('\n')
    for (const row of rows.slice(1)) {
      const fields = row.trim().split(/\s+/u)
      const [address, portHex] = (fields[1] ?? '').split(':')
      if (fields[3] === '0A' && Number.parseInt(portHex ?? '', 16) === port && sockets.has('socket:[' + fields[9] + ']')
        && address && (!bearer || address === '0100007F') && ['0100007F', '00000000', '00000000000000000000000000000000',
          '0000000000000000FFFF00000100007F'].includes(address)) return true
    }
  }
  return false
}

/** Match the published port to the current user's server, not any listener. */
export const verifyT3LocalSource = async (directory: string, runtime: Runtime, bearer = false,
  budget?: VerifyBudget) => {
  const paths = await ownedPaths(directory)
  if (!paths) return false
  const execute = (program: string, args: string[]) => run(program, args, budget)
  if (process.platform === 'win32') return windowsOwnsPorts(runtime, paths, bearer, execute)
  if (!process.getuid || (process.platform !== 'linux' && process.platform !== 'darwin')) return false
  if (process.platform === 'linux') {
    const proc = '/proc/' + runtime.pid
    const identity = await lstat(proc)
    // Node can name its main thread MainThread. Use the kernel's executable
    // link, together with the process owner and the same listening socket.
    return identity.uid === process.getuid() && isT3ServerProgram(basename(await readlink(join(proc, 'exe'))), 'linux')
      && linuxOwnsPorts(runtime, bearer)
  }
  const processInfo = await execute('/bin/ps', ['-p', String(runtime.pid), '-o', 'uid=', '-o', 'comm='])
  const match = /^(\d+)\s+(.+)$/u.exec(processInfo)
  if (!match || Number(match[1]) !== process.getuid()
    || !isT3ServerProgram(basename(match[2]!), 'darwin')) return false
  const sockets = await execute('/usr/sbin/lsof',
    ['-nP', '-a', '-p', String(runtime.pid), '-iTCP:' + runtime.port, '-sTCP:LISTEN', '-Fn'])
  return sockets.split('\n').some(line =>
    line === 'n127.0.0.1:' + runtime.port || (!bearer && (line === 'n*:' + runtime.port
    || line === 'n[::1]:' + runtime.port || line === 'n[::]:' + runtime.port)))
}
