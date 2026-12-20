import { createECDH } from 'node:crypto'
import { BuilderellaRequestSchema, type BuilderellaReply, type BuilderellaReport } from '@nessie/executor-protocol'
import { discoverBuilderella, type LocalController } from './builderella-local.js'
import { answerDashboard } from './builderella-dashboard.js'
import type { LocalMcpPolicy } from './mcp-policy.js'

export type BuilderellaHeartbeat = {
  report?: BuilderellaReport
  accepted: (supported: boolean, requests?: unknown) => void
}

const isBella = (name: string) => name === 'builderella' || name === 'bella'

function session(local: LocalController) {
  const key = createECDH('prime256v1')
  const host = { fleetId: local.fleetId, publicKey: key.generateKeys().toString('base64url') }
  return { local, host, key, seen: new Map<string, number>(), pending: 0,
    replies: [] as BuilderellaReply[], until: Date.now() + 30_000 }
}

/** One ephemeral decryption key per local controller and pairing epoch. A
 * refusal, missed discovery or owner pause invalidates outstanding reads. */
export function createBuilderellaHeartbeat(wake: () => void, discover = discoverBuilderella) {
  let current: ReturnType<typeof session> | undefined
  let epoch: string | undefined
  let generation = 0
  let next = 0
  const reset = () => { generation++; current = undefined; next = 0 }
  return (claim: string | undefined, paused: boolean, apps: LocalMcpPolicy,
    named: readonly string[]): BuilderellaHeartbeat | undefined => {
    if (epoch !== claim) { reset(); epoch = claim }
    if (!claim || paused || apps.disabled.some(isBella) || (apps.mode !== 'installed' && !named.some(isBella))
      || process.platform === 'win32' && process.env.NESSIE_EXECUTOR_SUPERVISOR === 'service') {
      reset()
      return undefined
    }
    if (current && current.until <= Date.now()) reset()
    const active = current
    const sent = active?.replies[0]
    const cycle = generation
    return {
      report: active && { ...active.host, ...(sent && { reply: sent }) },
      accepted: (supported, requests) => {
        if (cycle !== generation) return
        if (!supported) return reset()
        if (Date.now() >= next) {
          next = Infinity
          void discover().catch(() => undefined).then(local => {
            if (cycle !== generation) return
            next = Date.now() + 10_000
            if (!local && !current) return
            if (local && current && local.fleetId === current.local.fleetId && local.host === current.local.host &&
              local.fingerprint === current.local.fingerprint && local.port === current.local.port) {
              current.until = Date.now() + 30_000
              return
            }
            generation++
            current = local && session(local)
            wake()
          })
        }
        if (!active || active !== current) return
        if (sent) active.replies.shift()
        if (active.replies.length) wake()
        for (const [id, expiry] of active.seen) if (expiry <= Date.now()) active.seen.delete(id)
        const batch = BuilderellaRequestSchema.array().max(8).safeParse(requests)
        if (!batch.success) return
        for (const request of batch.data) {
          if (request.publicKey !== active.host.publicKey || request.fleetId !== active.host.fleetId
            || request.expiresAt <= Date.now() || request.expiresAt > Date.now() + 60_000
            || active.seen.has(request.id) || active.pending + active.replies.length >= 24) continue
          active.seen.set(request.id, request.expiresAt)
          active.pending++
          void answerDashboard(active.local, active.key, request).then(payload => {
            if (current !== active || request.expiresAt <= Date.now()) return
            active.replies.push({ id: request.id, payload })
            wake()
          }).catch(() => undefined).finally(() => { active.pending-- })
        }
      },
    }
  }
}
