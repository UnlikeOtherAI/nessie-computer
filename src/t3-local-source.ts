import { execFile } from 'node:child_process'
import { lstat, readFile, readdir, readlink, realpath } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'

type Runtime = { pid: number; port: number }
const database = 'statev2.sqlite'
// The official Windows and macOS bundles use the product name. Linux ships t3code.
const desktopPrograms = ['T3 Code', 'T3 Code (Beta)', 'T3 Code (Nightly)']
const cliPrograms = ['t3', 't3code', 't3-code', 'node', 'bun']
const windowsPrograms = [...cliPrograms, ...desktopPrograms]
const macHelpers = [' Helper', ' Helper (GPU)', ' Helper (Plugin)', ' Helper (Renderer)']
export function isT3ServerProgram(name: string, platform: NodeJS.Platform) {
  const macPrograms = desktopPrograms.flatMap(program => [program, ...macHelpers.map(suffix => program + suffix)])
  const allowed = platform === 'win32' ? windowsPrograms
    : [...cliPrograms, 'nodejs', ...(platform === 'darwin' ? macPrograms : [])]
  return allowed.some(program => program.toLowerCase() === name.toLowerCase())
}
const files = ['server-runtime.json', 'environment-id', database, database + '-wal', database + '-shm']
const run = async (program: string, args: string[]) => (await promisify(execFile)(program, args, {
  windowsHide: true, timeout: 4000, maxBuffer: 128 * 1024, encoding: 'utf8',
})).stdout.trim()

const ownedPaths = async (directory: string) => {
  const canonical = await realpath(directory)
  if (process.platform === 'win32' ? canonical.toLowerCase() !== resolve(directory).toLowerCase()
    : canonical !== resolve(directory)) return undefined
  const directoryInfo = await lstat(directory)
  if (!directoryInfo.isDirectory() || (process.getuid
    && (directoryInfo.uid !== process.getuid() || (directoryInfo.mode & 0o022) !== 0))) return undefined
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
    if (!info.isFile() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0))) {
      return undefined
    }
    paths.push(path)
  }
  return paths
}

const windowsOwnsPorts = async ({ pid, port }: Runtime, paths: string[]) => {
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const literals = paths.map(path => "'" + path.replaceAll("'", "''") + "'").join(',')
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()',
    '$owner = $identity.User.Value',
    '$isAdmin = [System.Security.Principal.WindowsPrincipal]::new($identity).IsInRole(544)',
    'if ((Get-Process -Id ' + pid + ').ProcessName -notin '
      + windowsPrograms.map(name => "'" + name + "'").join(',') + ') { exit }',
    '$p = Get-CimInstance Win32_Process -Filter "ProcessId = ' + pid + '"',
    "if ((Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid).Sid -ne $owner) { exit }",
    'foreach ($path in @(' + literals + ')) {',
    '  $acl = if ([IO.Directory]::Exists($path)) { [IO.Directory]::GetAccessControl($path) }',
    '    else { [IO.File]::GetAccessControl($path) }',
    '  $fileOwner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value',
    '  if ($fileOwner -eq $owner) { continue }',
    "  if ($fileOwner -eq 'S-1-5-32-544' -and ($isAdmin -or (Split-Path $path -Leaf) -eq 'server-runtime.json')) { continue }",
    '  exit',
    '}',
    '$netstat = Join-Path $env:SystemRoot "System32\\netstat.exe"',
    '$endpoint = "^(127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::\\]|\\[::ffff:127\\.0\\.0\\.1\\]):' + port + '$"',
    '$listener = & $netstat -ano | Where-Object {',
    '  $columns = $_.Trim() -split "\\s+"',
    '  $columns.Count -eq 5 -and $columns[0] -eq "TCP" -and $columns[1] -match $endpoint'
      + ' -and $columns[2] -match ":0$"',
    '}',
    '$other = $listener | Where-Object { ($_.Trim() -split "\\s+")[-1] -ne "' + pid + '" }',
    'if ($listener -and !$other) { Write-Output yes }',
  ].join('\n')
  return await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script]) === 'yes'
}

const linuxOwnsPorts = async ({ pid, port }: Runtime) => {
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
        && address && ['0100007F', '00000000', '00000000000000000000000000000000',
          '0000000000000000FFFF00000100007F'].includes(address)) return true
    }
  }
  return false
}

/** Match the published port to the current user's server, not any listener. */
export const verifyT3LocalSource = async (directory: string, runtime: Runtime) => {
  const paths = await ownedPaths(directory)
  if (!paths) return false
  if (process.platform === 'win32') return windowsOwnsPorts(runtime, paths)
  if (!process.getuid || (process.platform !== 'linux' && process.platform !== 'darwin')) return false
  if (process.platform === 'linux') {
    const proc = '/proc/' + runtime.pid
    const identity = await lstat(proc)
    // Node can name its main thread MainThread. Use the kernel's executable
    // link, together with the process owner and the same listening socket.
    return identity.uid === process.getuid() && isT3ServerProgram(basename(await readlink(join(proc, 'exe'))), 'linux')
      && linuxOwnsPorts(runtime)
  }
  const processInfo = await run('/bin/ps', ['-p', String(runtime.pid), '-o', 'uid=', '-o', 'comm='])
  const match = /^(\d+)\s+(.+)$/u.exec(processInfo)
  if (!match || Number(match[1]) !== process.getuid()
    || !isT3ServerProgram(basename(match[2]!), 'darwin')) return false
  const sockets = await run('/usr/sbin/lsof',
    ['-nP', '-a', '-p', String(runtime.pid), '-iTCP:' + runtime.port, '-sTCP:LISTEN', '-Fn'])
  return sockets.split('\n').some(line =>
    line === 'n127.0.0.1:' + runtime.port || line === 'n*:' + runtime.port
    || line === 'n[::1]:' + runtime.port || line === 'n[::]:' + runtime.port)
}
