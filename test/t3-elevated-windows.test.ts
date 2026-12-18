import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { readT3Runtime, windowsMetricsPortScript } from '../src/t3-connect-discovery.js'
import { windowsOwnServer, windowsOwnsPorts } from '../src/t3-local-source.js'

const startedAt = '2026-12-12T01:52:19.937Z'
const hiddenSince = Date.parse(startedAt)
const temporary = async (t: TestContext) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 't3-elevated-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('a process that refuses a signal is hidden only on Windows, in the profile and with a credible start time', async t => {
  const profile = await temporary(t)
  const outside = await temporary(t)
  const directory = join(profile, '.t3', 'userdata')
  await mkdir(directory, { recursive: true })
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const variable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const home = process.env[variable]
  process.env[variable] = profile
  t.after(() => {
    Object.defineProperty(process, 'platform', platform)
    if (home === undefined) delete process.env[variable]
    else process.env[variable] = home
  })
  let code = 'EPERM'
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error(code), { code }) })
  const read = async (os: NodeJS.Platform, fields: Record<string, unknown>, folder = directory) => {
    await writeFile(join(folder, 'server-runtime.json'),
      JSON.stringify({ version: 1, pid: 42, port: 3773, origin: 'http://127.0.0.1:3773', ...fields }))
    Object.defineProperty(process, 'platform', { ...platform, value: os })
    return readT3Runtime(folder)
  }
  assert.deepEqual(await read('win32', { startedAt }),
    { pid: 42, port: 3773, origin: 'http://127.0.0.1:3773', hiddenSince })
  for (const fields of [{}, { startedAt: 'yesterday' }, { startedAt: hiddenSince },
    { startedAt: new Date(Date.now() + 60_000).toISOString() }]) {
    await assert.rejects(read('win32', fields), { code: 'EPERM' })
  }
  await assert.rejects(read('win32', { startedAt }, outside), { code: 'EPERM' })
  await assert.rejects(read('darwin', { startedAt }), { code: 'EPERM' })
  await assert.rejects(read('linux', { startedAt }), { code: 'EPERM' })
  code = 'ESRCH'
  await assert.rejects(read('win32', { startedAt }), { code: 'ESRCH' })
})

test('the session list and the tunnel address run the same ownership check', async () => {
  const directory = 'C:\\Users\\a\\.t3\\userdata'
  const paths = [directory, join(directory, 'server-runtime.json')]
  for (const runtime of [{ pid: 42, port: 3773 }, { pid: 42, port: 3773, hiddenSince }]) {
    let script = ''
    await windowsOwnsPorts(runtime, paths, false, async (_program, args) => { script = args.at(-1)!; return '42' })
    const check = windowsOwnServer(runtime, paths).join('\n')
    assert.ok(script.startsWith(check) && windowsMetricsPortScript(runtime, directory).startsWith(check))
  }
})

const powershell = async (lines: string[]) => {
  const script = [...lines, "'passed'"].join('\n')
  return (await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, encoding: 'utf8' })).stdout.trim()
}

const windowsOnly = { skip: process.platform !== 'win32' && 'needs Windows' }
// Windows gives this answer for an elevated process and for another person's.
const refuse = (lines: string[]) => lines.map(line =>
  line.startsWith('$process = ') ? '$process = [pscustomobject]@{ ReturnValue = 2; Sid = $null }' : line)

const icacls = (...args: string[]) => promisify(execFile)('icacls.exe', args, { windowsHide: true })
// The temporary folder itself can grant other accounts access, so T3's folder gets a private parent.
const privateFolder = async (t: TestContext) => {
  const parent = await temporary(t)
  const directory = join(parent, 'userdata')
  await mkdir(directory)
  await icacls(parent, '/inheritance:r', '/grant:r', `${userInfo().username}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F',
    '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-11:(OI)(CI)RX')
  return { parent, directory }
}

test('Windows accepts this process and refuses one it cannot identify', windowsOnly, async t => {
  const { directory } = await privateFolder(t)
  const runtime = { pid: process.pid }
  const created = Number(await powershell([
    `([DateTimeOffset](Get-CimInstance Win32_Process -Filter "ProcessId = ${process.pid}").CreationDate)`
    + '.ToUnixTimeMilliseconds(); exit']))
  const check = (hidden?: number) =>
    windowsOwnServer(hidden === undefined ? runtime : { ...runtime, hiddenSince: hidden }, [directory])
  assert.equal(await powershell(check()), 'passed')
  assert.equal(await powershell(refuse(check())), '')
  assert.equal(await powershell(refuse(check(created))), 'passed')
  assert.equal(await powershell(refuse(check(created - 1))), '')
  const stopped = check().map(line => line.replace(/^\$p = .+$/u, '$p = $null'))
  await assert.rejects(powershell(stopped))
  await assert.rejects(powershell(refuse(check(created)).map(line => line.replace(/^\$p = .+$/u, '$p = $null'))))
})

test('Windows refuses a hidden server when someone else may change its files or folders', windowsOnly, async t => {
  const { parent, directory } = await privateFolder(t)
  const file = join(directory, 'server-runtime.json')
  await writeFile(file, '{}')
  const runtime = { pid: process.pid, hiddenSince: Date.now() }
  const hidden = () => powershell(refuse(windowsOwnServer(runtime, [directory, file])))
  assert.equal(await hidden(), 'passed')
  for (const path of [parent, directory, file]) {
    for (const right of path === directory ? ['(WD)', '(DC)', '(DE)', '(WDAC)', '(WO)', '(GW)'] : ['(M)']) {
      await icacls(path, '/grant', `*S-1-5-11:${right}`)
      assert.equal(await hidden(), '', `${path} ${right}`)
      // A server that Windows identifies needs its owner only.
      assert.equal(await powershell(windowsOwnServer({ pid: process.pid }, [directory, file])), 'passed')
      await icacls(path, '/remove:g', '*S-1-5-11')
    }
    assert.equal(await hidden(), 'passed')
  }
})
