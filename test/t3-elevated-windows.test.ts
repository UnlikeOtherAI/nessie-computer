import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { readT3Runtime, windowsMetricsPortScript } from '../src/t3-connect-discovery.js'
import { windowsOlderThan, windowsOwnedPaths, windowsOwnsPorts } from '../src/t3-local-source.js'

const startedAt = '2026-12-12T01:52:19.937Z'
const hiddenSince = Date.parse(startedAt)
const temporary = async (t: TestContext) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 't3-elevated-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('a process that refuses a signal is reported as hidden only on Windows and with a credible start time', async t => {
  const directory = await temporary(t)
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  t.after(() => Object.defineProperty(process, 'platform', platform))
  let code = 'EPERM'
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error(code), { code }) })
  const read = async (os: NodeJS.Platform, fields: Record<string, unknown>) => {
    await writeFile(join(directory, 'server-runtime.json'),
      JSON.stringify({ version: 1, pid: 42, port: 3773, origin: 'http://127.0.0.1:3773', ...fields }))
    Object.defineProperty(process, 'platform', { ...platform, value: os })
    return readT3Runtime(directory)
  }
  assert.deepEqual(await read('win32', { startedAt }),
    { pid: 42, port: 3773, origin: 'http://127.0.0.1:3773', hiddenSince })
  for (const fields of [{}, { startedAt: 'yesterday' }, { startedAt: hiddenSince },
    { startedAt: new Date(Date.now() + 60_000).toISOString() }]) {
    await assert.rejects(read('win32', fields), { code: 'EPERM' })
  }
  await assert.rejects(read('darwin', { startedAt }), { code: 'EPERM' })
  await assert.rejects(read('linux', { startedAt }), { code: 'EPERM' })
  code = 'ESRCH'
  await assert.rejects(read('win32', { startedAt }), { code: 'ESRCH' })
})

test('both Windows checks prove a hidden process and leave visible ones alone', async () => {
  const directory = 'C:\\Users\\a\\.t3\\userdata'
  const ports = async (hidden?: number) => {
    let script = ''
    await windowsOwnsPorts({ pid: 42, port: 3773, ...(hidden === undefined ? {} : { hiddenSince: hidden }) },
      [directory], false, async (_program, args) => { script = args.at(-1)!; return '42' })
    return script
  }
  for (const script of [await ports(hiddenSince), windowsMetricsPortScript({ pid: 42, hiddenSince }, directory)]) {
    assert.ok(script.includes('GetAccessRules') && script.includes(windowsOlderThan(hiddenSince)))
  }
  // Without the file's time there is no proof, so a refused owner lookup ends the check.
  const visible = await ports()
  assert.match(visible, /ReturnValue -eq 2\) \{ exit \}/u)
  assert.ok(!visible.includes('GetAccessRules'))
  assert.ok(!windowsMetricsPortScript({ pid: 42 }, directory).includes('GetAccessRules'))
  // A readable owner is still compared; the file's time never overrides another person's process.
  assert.match(await ports(hiddenSince), /elseif \(\$process\.Sid -ne \$owner\) \{ exit \}/u)
})

const powershell = async (lines: string[]) => {
  const script = ["$ErrorActionPreference = 'Stop'", ...lines, "'passed'"].join('\n')
  return (await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, encoding: 'utf8' })).stdout.trim()
}

test('Windows stops when someone else may change the runtime file or its folder',
  { skip: process.platform !== 'win32' && 'needs Windows' }, async t => {
    const directory = await temporary(t)
    const file = join(directory, 'server-runtime.json')
    await writeFile(file, '{}')
    const icacls = (...args: string[]) => promisify(execFile)('icacls.exe', args, { windowsHide: true })
    const check = () => powershell(windowsOwnedPaths([directory, file], true))
    await icacls(directory, '/inheritance:r', '/grant:r', `${userInfo().username}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F',
      '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-11:(OI)(CI)RX')
    assert.equal(await check(), 'passed')
    await icacls(file, '/grant', '*S-1-5-11:(M)')
    assert.equal(await check(), '')
    await icacls(file, '/reset')
    assert.equal(await check(), 'passed')
    for (const right of ['(WD)', '(DC)', '(WDAC)', '(WO)', '(GW)']) {
      await icacls(directory, '/grant', `*S-1-5-11:${right}`)
      assert.equal(await check(), '', right)
      assert.equal(await powershell(windowsOwnedPaths([directory, file], false)), 'passed')
      await icacls(directory, '/remove:g', '*S-1-5-11')
      assert.equal(await check(), 'passed')
    }
  })

test('Windows accepts only a process created before the runtime file was written',
  { skip: process.platform !== 'win32' && 'needs Windows' }, async () => {
    const find = `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${process.pid}" -Property CreationDate`
    const created = Number(await powershell([find,
      "([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds(); exit"]))
    assert.equal(await powershell([find, windowsOlderThan(created)]), 'passed')
    assert.equal(await powershell([find, windowsOlderThan(created - 1)]), '')
    await assert.rejects(powershell(['$p = $null', windowsOlderThan(Date.now())]))
  })
