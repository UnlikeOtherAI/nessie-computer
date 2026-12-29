import { createCipheriv, createDecipheriv, randomBytes, type ECDH } from 'node:crypto'
import { gzip } from 'node:zlib'
import { promisify } from 'node:util'
import type { BuilderellaRequest } from '@nessie/executor-protocol'
import { z } from 'zod'
import { localRequest, type LocalController } from './builderella-local.js'

const http = z.object({
  method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']),
  path: z.string().min(1).max(1024),
  token: z.string().regex(/^[!-~]{1,1024}$/),
  body: z.record(z.unknown()).optional(),
}).strict()

// This is the closed set used by dashboard/src/api/client.ts. No worker,
// upload, submission, arbitrary URL, redirect or personal login forwarding.
export function allowedDashboardPath(method: string, path: string): boolean {
  if (!/^\/[A-Za-z0-9_./%-]+(?:\?[A-Za-z0-9_%&=+.-]+)?$/.test(path)) return false
  const [route, query] = path.split('?')
  if (!route || route.includes('..') || /%2e|%2f|%5c/i.test(route)) return false
  if (method === 'GET') {
    if (query && !/^\/(?:jobs(?:\/job_[0-9a-f]{32}\/logs)?|events|reservations)$/.test(route)) return false
    const readPaths = new RegExp(
      '^\\/(?:whoami|fleet(?:\\/compatibility)?|queue|projects|events'
      + '|reservations(?:\\/rsv_[a-f0-9]{32})?'
      + '|environments(?:\\/env_[a-f0-9]{32})?'
      + '|jobs(?:\\/job_[a-f0-9]{32}(?:\\/(?:logs|artifacts))?)?)$',
    )
    return readPaths.test(route)
  }
  if (query) return false
  if (method === 'PATCH') return /^\/machines\/mch_[a-f0-9]{32}$/.test(route)
  if (method === 'PUT') return /^\/projects\/[A-Za-z0-9_%.-]+$/.test(route)
  if (method === 'DELETE') return /^\/reservations\/rsv_[a-f0-9]{32}$/.test(route)
  return method === 'POST' && /^\/(?:queue\/unpin|enroll\/pairing-codes|tokens|jobs\/job_[0-9a-f]{32}\/(?:cancel|unpin)|environments\/env_[0-9a-f]{32}\/(?:renew|finish)|machines\/mch_[a-f0-9]{32}\/reservations|reservations\/rsv_[a-f0-9]{32}\/renew)$/.test(route)
}

const compress = promisify(gzip)
export async function answerDashboard(
  local: LocalController,
  key: ECDH,
  request: BuilderellaRequest,
  sendLocal: typeof localRequest = localRequest,
) {
  const secret = key.computeSecret(Buffer.from(request.clientKey, 'base64url'))
  const context = [request.id, request.expiresAt, request.fleetId, request.publicKey].join('|')
  const bytes = Buffer.from(request.payload, 'base64url')
  const reader = createDecipheriv('aes-256-gcm', secret, bytes.subarray(0, 12))
  reader.setAAD(Buffer.from('request|' + context))
  reader.setAuthTag(bytes.subarray(-16))
  const clear = Buffer.concat([reader.update(bytes.subarray(12, -16)), reader.final()])
  const send = async (status: number, text: string) => {
    const iv = randomBytes(12)
    const writer = createCipheriv('aes-256-gcm', secret, iv)
    writer.setAAD(Buffer.from('response|' + context))
    const message = await compress(JSON.stringify({ status, text }))
    if (message.length > 390_000) throw new Error('Dashboard reply too large')
    return Buffer.concat([iv, writer.update(message), writer.final(), writer.getAuthTag()]).toString('base64url')
  }
  try {
    const { method, path, token, body } = http.parse(JSON.parse(clear.toString('utf8')))
    if (!allowedDashboardPath(method, path)) return await send(403, '')
    // The dashboard user must authenticate independently, including for reads.
    const who = await sendLocal(local, 'GET', '/whoami', token)
    if (who.status !== 200) return await send(who.status, '')
    if (JSON.parse(who.text).fleet_id !== local.fleetId || request.expiresAt <= Date.now()) return await send(409, '')
    const response = path === '/whoami' ? who
      : await sendLocal(local, method, path, token, body && JSON.stringify(body))
    return await send(response.status, response.text)
  } catch {
    return send(502, '')
  }
}
