import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { request } from 'node:https'
import { isIP } from 'node:net'
import { homedir, networkInterfaces } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { connect } from 'node:tls'
import { z } from 'zod'

const login = z.object({
  url: z.string().url(),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  token: z.string().min(1).max(1024),
})
const identity = z.object({ fleet_id: z.string().regex(/^flt_[0-9a-f]{32}$/) })
const pinned = z.object({ port: z.number().int().min(1).max(65535), fingerprint: login.shape.fingerprint })
type Endpoint = z.infer<typeof pinned> & { host: string }
export type LocalController = Endpoint & { fleetId: string }

function loginPath() {
  const { BELLA_CREDENTIALS, APPDATA, XDG_CONFIG_HOME } = process.env
  if (BELLA_CREDENTIALS) return BELLA_CREDENTIALS
  const dir = process.platform === 'win32' ? APPDATA
    : XDG_CONFIG_HOME || (process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support') : join(homedir(), '.config'))
  return dir && join(dir, 'builderella', 'credentials.json')
}

// DNS (including mDNS) can point at a different computer. Only the kernel's
// current interface list supplies destinations, never the login or a LAN scan.
export function localHosts(interfaces = networkInterfaces()) {
  const hosts = new Set(['127.0.0.1', '::1'])
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      const { address } = entry
      if (!isIP(address) || address === '0.0.0.0' || address === '::' || address.startsWith('::ffff:')) continue
      if (entry.family === 'IPv6' && entry.scopeid && !address.includes('%')) {
        hosts.add(address + '%' + (process.platform === 'win32' ? entry.scopeid : name))
      } else hosts.add(address)
    }
  }
  return hosts
}

export async function findController(hosts: Set<string>, hostname: string, probe: (host: string) => Promise<string>) {
  const preferred = hostname.replace(/^\[|\]$/g, '')
  const candidates = [...hosts]
  if (hosts.has(preferred)) candidates.unshift(...candidates.splice(candidates.indexOf(preferred), 1))
  // Try the usual listener alone. Bound concurrency on machines with many
  // virtual adapters. A stalled or unrelated listener cannot hide a valid one.
  for (let count = 1; candidates.length; count = 4) {
    const match = await Promise.any(candidates.splice(0, count).map(async host =>
      ({ host, fleetId: await probe(host) }))).catch(() => undefined)
    if (match) return match
  }
  throw new Error('Local controller unavailable')
}

export async function discoverBuilderella(): Promise<LocalController> {
  const path = loginPath()
  if (!path || !isAbsolute(path)) throw new Error('No local login')
  const file = await stat(path)
  if (!file.isFile() || file.size > 8192 || process.getuid &&
    (file.uid !== process.getuid() || (file.mode & 0o077) !== 0)) throw new Error('Invalid local login')
  const { url, fingerprint, token } = login.parse(JSON.parse(await readFile(path, 'utf8')))
  const address = new URL(url)
  if (address.protocol !== 'https:') throw new Error('Expected pinned HTTPS')
  const endpoint = pinned.parse({ port: Number(address.port || 443), fingerprint })
  const controller = await findController(localHosts(), address.hostname, async host => {
    const result = await localRequest({ ...endpoint, host }, 'GET', '/whoami', token)
    if (result.status !== 200) throw new Error('Local controller unavailable')
    return identity.parse(JSON.parse(result.text)).fleet_id
  })
  return { ...endpoint, ...controller }
}

// Builderella pins the leaf DER digest, including for self-signed certificates.
// Finish TLS and verify that digest *before* sending even the HTTP headers.
const completeEvents = (text: string) => {
  const end = text.lastIndexOf('\n\n')
  return end < 0 ? '' : text.slice(0, end + 2)
}

export function localRequest(endpoint: Endpoint, method: string, path: string, token: string, body?: string) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    // Recheck every request, including reads after discovery and writes after
    // whoami. Binding the source also fails closed if this address disappears.
    const { host, port } = endpoint
    if (!localHosts().has(host)) throw new Error('Controller address is no longer local')
    const options = { host, localAddress: host, port, rejectUnauthorized: false }
    const socket = connect(options)
    const events = path.startsWith('/events')
    const timer = setTimeout(() => socket.destroy(new Error('Local controller timeout')), 6500)
    socket.once('close', () => clearTimeout(timer))
    socket.once('error', reject)
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate()
      const address = host.split('%')[0]
      if (socket.localAddress?.split('%')[0] !== address || socket.remoteAddress?.split('%')[0] !== address
        || !localHosts().has(host)
        || !cert?.raw || createHash('sha256').update(cert.raw).digest('hex') !== endpoint.fingerprint) {
        socket.destroy(new Error('Wrong local controller'))
        return
      }
      const req = request({
        hostname: host, port, method, path: '/api/v1' + path,
        createConnection: () => socket,
        headers: { authorization: 'Bearer ' + token, accept: events ? 'text/event-stream' : 'application/json',
          ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}) },
      }, res => {
        const status = res.statusCode ?? 502
        let text = ''
        // Send complete SSE records only. The next read resumes by sequence.
        const finish = () => {
          clearTimeout(batch)
          resolve({ status, text: events && status === 200 ? completeEvents(text) : text })
          res.destroy()
        }
        const batch = events && status === 200 ? setTimeout(finish, 2500) : undefined
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          text += chunk
          if (events && text.length >= 96_000 && text.includes('\n\n')) finish()
          else if (text.length > 8_388_608) res.destroy(new Error('Response too large'))
        })
        res.once('end', finish)
        res.once('error', reject)
        res.once('close', () => clearTimeout(batch))
      })
      req.on('error', reject)
      req.end(body)
    })
  })
}
