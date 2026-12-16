import { execFile } from 'node:child_process'
import { lstat, readFile, readdir, readlink, realpath } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'

type Runtime = { pid: number; port: number }
const database = 'statev2.sqlite'
const files = ['server-runtime.json', 'environment-id', database, database + '-wal', database + '-shm']
export type VerifyBudget = { until: number; signal: AbortSignal }
const run = async (program: string, args: string[], budget?: VerifyBudget) => {
  const timeout = budget ? budget.until - Date.now() : 4000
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

export const windowsOwnsPorts = async ({ pid, port }: Runtime, paths: string[], bearer: boolean, execute = run) => {
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const literals = paths.map(path => "'" + path.replaceAll("'", "''") + "'").join(',')
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    "if ((Get-Process -Id " + pid + ").ProcessName -notin 't3','t3code','t3-code','node','bun','T3 Code') { exit }",
    '$p = Get-CimInstance Win32_Process -Filter "ProcessId = ' + pid + '"',
    "if ((Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid).Sid -ne $owner) { exit }",
    'foreach ($path in @(' + literals + ')) {',
    '  $acl = if ([IO.Directory]::Exists($path)) { [IO.Directory]::GetAccessControl($path) }',
    '    else { [IO.File]::GetAccessControl($path) }',
    '  $fileOwner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value',
    '  if ($fileOwner -eq $owner) { continue }',
    "  if ((Split-Path $path -Leaf) -eq 'server-runtime.json' -and $fileOwner -eq 'S-1-5-32-544') { continue }",
    '  exit',
    '}',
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
  const processInfo = await execute('/bin/ps', ['-p', String(runtime.pid), '-o', 'uid=', '-o', 'comm='])
  const match = /^(\d+)\s+(.+)$/u.exec(processInfo)
  if (!match || Number(match[1]) !== process.getuid()
    || !/^(?:t3|t3code|t3-code|node|nodejs|bun|T3 Code(?: Helper)?)$/iu.test(basename(match[2]!))) return false
  if (process.platform === 'linux') return linuxOwnsPorts(runtime, bearer)
  const sockets = await execute('/usr/sbin/lsof',
    ['-nP', '-a', '-p', String(runtime.pid), '-iTCP:' + runtime.port, '-sTCP:LISTEN', '-Fn'])
  return sockets.split('\n').some(line =>
    line === 'n127.0.0.1:' + runtime.port || (!bearer && (line === 'n*:' + runtime.port
    || line === 'n[::1]:' + runtime.port || line === 'n[::]:' + runtime.port)))
}
