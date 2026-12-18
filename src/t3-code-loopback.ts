import { request } from 'node:http'
import { z } from 'zod'
import type { readT3Runtime } from './t3-connect-discovery.js'

const timeout = 5_000
const descriptor = z.object({ environmentId: z.string().uuid(),
  capabilities: z.object({ threadGroups: z.boolean().optional() }).optional() })

type Runtime = NonNullable<Awaited<ReturnType<typeof readT3Runtime>>>
export class LocalT3HttpError extends Error {
  constructor(readonly status: number) { super('T3 HTTP request refused') }
}

// A numeric IPv4 loopback address and fixed resources only. node:http never follows redirects.
export function localT3Json(runtime: Runtime, path: '/.well-known/t3/environment' | '/api/auth/websocket-ticket/rpc', token?: string) {
  return new Promise<unknown>((accept, reject) => {
    const call = request({ hostname: '127.0.0.1', port: runtime.port, path, agent: false,
      method: token ? 'POST' : 'GET', headers: token ? { authorization: 'Bearer ' + token } : {},
      signal: AbortSignal.timeout(timeout) }, response => {
      if (response.statusCode !== 200) {
        response.destroy()
        reject(new LocalT3HttpError(response.statusCode ?? 0))
        return
      }
      const chunks: Buffer[] = []
      let bytes = 0
      response.on('data', (part: Buffer) => {
        bytes += part.length
        if (bytes > 64 * 1024) response.destroy(new Error('T3 response exceeds its bound'))
        else chunks.push(part)
      })
      response.on('error', reject)
      response.on('end', () => {
        try { accept(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (error) { reject(error) }
      })
    })
    call.on('error', reject)
    call.end()
  })
}

export const readT3Descriptor = async (runtime: Runtime) =>
  descriptor.parse(await localT3Json(runtime, '/.well-known/t3/environment'))
