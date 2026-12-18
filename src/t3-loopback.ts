import { AsyncLocalStorage } from 'node:async_hooks'
import { request } from 'node:http'
import { Readable } from 'node:stream'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'

// StreamableHTTPClientTransport replaces the caller signal with one shared
// across every RPC on that transport. Keep the caller's scope across SDK awaits.
export const rpcSignal = new AsyncLocalStorage<AbortSignal>()
const requests = new WeakMap<AbortSignal, Set<Promise<void>>>()

export async function drainRequests(signal: AbortSignal) {
  await Promise.all(requests.get(signal) ?? [])
}

// This transport has exactly one destination and does not use the global
// dispatcher, environment proxy settings, redirects or connection pooling.
export function loopbackFetch(port: number, lifetime: AbortSignal): FetchLike {
  return async (url, init = {}) => {
    if (String(url) !== 'http://127.0.0.1:' + port + '/mcp') throw new Error('Unexpected T3 endpoint')
    const scope = rpcSignal.getStore() ?? lifetime
    const signal = AbortSignal.any([lifetime, scope, ...(init.signal ? [init.signal] : [])])
    signal.throwIfAborted()
    const active = requests.get(scope) ?? new Set<Promise<void>>()
    requests.set(scope, active)
    return new Promise<Response>((resolve, reject) => {
      const outgoing: Record<string, string> = {}
      new Headers(init.headers).forEach((value, key) => { outgoing[key] = value })
      const req = request({
        method: init.method, hostname: '127.0.0.1', port, path: '/mcp', agent: false, signal,
        headers: outgoing,
      }, res => {
        const status = res.statusCode ?? 500
        if (status >= 300 && status < 400) {
          res.destroy()
          reject(new Error('Unexpected T3 redirect'))
          return
        }
        const headers = new Headers()
        for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!)
        const empty = status === 204 || status === 205
        if (empty) res.resume()
        resolve(new Response(empty ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }))
      })
      const closed = new Promise<void>(done => req.once('close', done))
      active.add(closed)
      void closed.then(() => active.delete(closed))
      req.on('error', reject)
      req.end(init.body)
    })
  }
}
