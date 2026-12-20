import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { request } from 'node:https'
import { homedir } from 'node:os'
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
type Endpoint = z.infer<typeof pinned>
export type LocalController = Endpoint & { fleetId: string }

function loginPath() {
  const { BELLA_CREDENTIALS, APPDATA, XDG_CONFIG_HOME } = process.env
  if (BELLA_CREDENTIALS) return BELLA_CREDENTIALS
  const dir = process.platform === 'win32' ? APPDATA
    : XDG_CONFIG_HOME || (process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support') : join(homedir(), '.config'))
  return dir && join(dir, 'builderella', 'credentials.json')
}

// The login's hostname is never resolved or contacted. Even a CLI signed in
// to another LAN controller cannot turn that machine into a relay.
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
  const result = await localRequest(endpoint, 'GET', '/whoami', token)
  if (result.status !== 200) throw new Error('Local controller unavailable')
  return { ...endpoint, fleetId: identity.parse(JSON.parse(result.text)).fleet_id }
}

// Builderella pins the leaf DER digest, including for self-signed certificates.
// Finish TLS and verify that digest *before* sending even the HTTP headers.
const completeEvents = (text: string) => {
  const end = text.lastIndexOf('\n\n')
  return end < 0 ? '' : text.slice(0, end + 2)
}

export function localRequest(endpoint: Endpoint, method: string, path: string, token: string, body?: string) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port: endpoint.port, rejectUnauthorized: false })
    const events = path.startsWith('/events')
    const timer = setTimeout(() => socket.destroy(new Error('Local controller timeout')), 6500)
    socket.once('close', () => clearTimeout(timer))
    socket.once('error', reject)
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate()
      if (!cert?.raw || createHash('sha256').update(cert.raw).digest('hex') !== endpoint.fingerprint) {
        socket.destroy(new Error('Wrong local controller'))
        return
      }
      const req = request({
        hostname: '127.0.0.1', port: endpoint.port, method, path: '/api/v1' + path,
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
