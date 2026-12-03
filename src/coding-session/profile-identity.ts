import { createHash } from 'node:crypto'
import { providerAccountIdentity } from '../provider-account-identity.js'

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** Compatible with the original local pin. Never publish account or workspace fingerprints. */
export const codingPrincipal = (provider: 'codex' | 'claude', email: unknown, workspace: unknown) => {
  const keys = providerAccountIdentity(provider, typeof email === 'string' ? email : null, workspace)
  return keys.accountKey && keys.workspaceKey
    ? createHash('sha256').update(JSON.stringify([provider, keys.accountKey, keys.workspaceKey])).digest('hex')
    : undefined
}

export const codexCodingPrincipal = (response: unknown) => {
  const result = object(response)
  const account = object(result.account)
  return account.type === 'chatgpt'
    ? codingPrincipal('codex', account.email, object(result.workspaceRouting).chatgptAccountId) : undefined
}

/** Claude initialize exposes a workspace label. auth status independently checks its stable orgId. */
export const claudeCodingPrincipal = (initialization: unknown) => {
  const account = object(object(initialization).account)
  return account.apiProvider === 'firstParty' ? codingPrincipal('claude', account.email, account.organization) : undefined
}

export const claudeStatusPrincipal = (status: unknown) => {
  const account = object(status)
  if (account.loggedIn !== true || account.apiProvider !== 'firstParty' || account.authMethod !== 'claude.ai') return {}
  return { identity: codingPrincipal('claude', account.email, account.orgId),
    principal: codingPrincipal('claude', account.email, account.orgName) }
}

export type ProfileObservation = {
  reading: import('@nessie/executor-protocol').ExecutorSubscription
  identity?: string
  principal?: string
  blocked?: boolean
}

/** A quota report for another workspace cannot disqualify or rank this login. */
export const codexProfileObservation = (
  account: unknown, quota: unknown, reading: ProfileObservation['reading'],
): ProfileObservation => {
  const identity = codexCodingPrincipal(account)
  const report = object(quota)
  const workspace = object(object(account).workspaceRouting).chatgptAccountId
  const matched = !!identity && typeof workspace === 'string' && report.accountId === workspace
  const main = object(object(report.rateLimitsByLimitId).codex ?? report.rateLimits)
  const blocked = !!identity && (matched || report.accountId == null) && report.ordinaryUsageAllowed === false
    || matched && (main.spendControlReached === true || typeof main.rateLimitReachedType === 'string')
  return { identity, principal: identity, blocked, reading: matched && report.ordinaryUsageAllowed === true
    ? reading : { ...reading, status: 'unavailable' } }
}
