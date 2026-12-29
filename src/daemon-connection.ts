import {
  FolderSyncHeartbeatSummarySchema,
  ExecutorMonitorSnapshotSchema,
  ExecutorMonitorRequestSchema,
  type ExecutorMonitorRequest,
  type ExecutorMonitorSnapshot,
  type ExecutorDaemonHeartbeatWithFolderSyncRequest,
  ExecutorIMessageReportSchema,
  type ExecutorIMessageReport,
  type ExecutorLocalMcpReport,
  type FolderSyncHeartbeatSummary,
  ExecutorSoftwareStatusSchema,
  ExecutorSoftwareUpdateRequestSchema,
  type ExecutorSoftwareStatus,
  type ExecutorSoftwareUpdateRequest,
} from '@nessie/executor-protocol'
import type { BuilderellaHeartbeat } from './builderella-heartbeat.js'
import type { T3LocalBridgeHeartbeat } from './t3-local-bridge-heartbeat.js'
import type { T3ThreadUsageHeartbeat } from './t3-thread-usage-heartbeat.js'
import type { T3ConnectHeartbeat } from './t3-connect-heartbeat.js'
import { executorApi, ExecutorApiError, type ExecutorApiClient } from './api-client.js'
import { signExecutorDaemonPayload } from './daemon-signature.js'
import { signedDescriptorForState } from './pair.js'
import { loadExecutorState, saveExecutorState, type ExecutorLocalState } from './state-store.js'
import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { ExecutorSessionPairingSourceSchema } from '@nessie/executor-protocol'
import { acceptSessionPairingSource } from './coding-session/session-authority.js'
import { codingSessionsServerConfigPath, isBuiltinCodingSessionsServer } from './coding-sessions-policy.js'

type ClaimDependencies = {
  api: Pick<ExecutorApiClient, 'issueChallenge' | 'claim' | 'submitDescriptor'>
  loadState: typeof loadExecutorState
  saveState: typeof saveExecutorState
}

/** Claim once, then publish this machine's current policy under an immutable revision. */
export const claimExecutor = async (
  stateDir: string,
  state: ExecutorLocalState,
  dependencies: ClaimDependencies = { api: executorApi, loadState: loadExecutorState, saveState: saveExecutorState },
): Promise<ExecutorLocalState> => {
  const issued = await dependencies.api.issueChallenge(state.apiBaseUrl, state.executorId)
  const signature = signExecutorDaemonPayload(state.machinePrivateKey, 'claim', {
    challenge: issued.challenge, executorId: state.executorId,
  })
  const connection = await dependencies.api.claim(state.apiBaseUrl, {
    challenge: issued.challenge, executorId: state.executorId, signature,
  })
  // Another local writer may have changed policy while the claim was in flight.
  const persisted = await dependencies.loadState(stateDir)
  const parsedSource = ExecutorSessionPairingSourceSchema.safeParse(connection.sessionPairingSource)
  const source = parsedSource.success && parsedSource.data.executorId === persisted.executorId
    && parsedSource.data.machinePublicKeyDigest === createHash('sha256').update(persisted.machinePublicKey).digest('hex')
    ? parsedSource.data : undefined
  const next = { ...persisted, connectionEpoch: connection.connectionEpoch }
  if (source) next.sessionPairingSource = source
  else delete next.sessionPairingSource
  if (source) for (const server of next.mcpServers ?? []) {
    const config = isBuiltinCodingSessionsServer(server) ? codingSessionsServerConfigPath(server) : undefined
    if (config) await acceptSessionPairingSource(dirname(config), source)
  }
  const submit = () => dependencies.api.submitDescriptor(next.apiBaseUrl, {
    connectionEpoch: connection.connectionEpoch, descriptor: signedDescriptorForState(next),
    executorId: next.executorId,
  })
  try {
    await submit()
  } catch (error) {
    if (!(error instanceof ExecutorApiError) || error.code !== 'EXECUTOR_DESCRIPTOR_REVISION_CONFLICT') throw error
    // OS/backend/supervisor facts are detected at signing time. A reboot or a
    // move from CLI to desktop can change them without changing local policy.
    // Never overwrite the server's immutable revision. Save a fresh revision
    // before sending it so a lost response replays that exact revision.
    next.descriptor = { ...persisted.descriptor, revision: persisted.descriptor.revision + 1 }
    await dependencies.saveState(stateDir, next, persisted)
    await submit()
    return next
  }
  await dependencies.saveState(stateDir, next, persisted)
  return next
}

/**
 * Sends one heartbeat and answers with the heartbeat's `codingSessionClose`
 * instructions, unparsed: `CodingSessionsDaemon.close` validates them, so a
 * field this daemon does not know never fails the heartbeat itself.
 */
export const heartbeatExecutor = async (
  state: ExecutorLocalState,
  localMcp?: ExecutorLocalMcpReport,
  onExistingSessionAccess?: (allowed: boolean) => void | Promise<void>,
  folderSync?: FolderSyncHeartbeatSummary,
  api: Pick<ExecutorApiClient, 'heartbeat'> = executorApi,
  updates?: { status: ExecutorSoftwareStatus | undefined;
    onRequest: (request: ExecutorSoftwareUpdateRequest) => Promise<void> | void },
  monitor?: ExecutorMonitorSnapshot,
  onMonitorRequest?: (request: ExecutorMonitorRequest | null, devSupported: boolean, allowances: boolean) => void,
  ownerPause?: OwnerPauseReport,
  imessage?: IMessageHeartbeat,
  t3?: T3ConnectHeartbeat,
  builderella?: BuilderellaHeartbeat,
  t3LocalBridge?: T3LocalBridgeHeartbeat,
  t3ThreadUsage?: T3ThreadUsageHeartbeat,
  ticketWatch?: import('./t3-ticket-watch.js').TicketWatchHeartbeat,
  placement?: import('./t3-placement-allowances.js').PlacementHeartbeat,
): Promise<unknown> => {
  const paused = ownerPause?.paused === true
  let report = paused
  let sample = monitor
  if (sample?.dev?.t3Allowances) {
    const dev = { ...sample.dev }
    delete dev.t3Allowances
    sample = { ...sample, dev }
  }
  let t3Report = t3
  let legacyT3 = false
  let usageReport = t3ThreadUsage
  let legacyUsage = false
  for (;;) {
    const rows = sample?.dev && !paused ? await placement?.read() : undefined
    const sending = sample?.dev && rows ? { ...sample, dev: { ...sample.dev, t3Allowances: rows } } : sample
    // Evaluate the live gate exactly once per attempt. A pause or expiry during
    // the HTTP exchange must not change which fields the older server rejected.
    const attemptedWatch = ticketWatch && {
      report: paused ? undefined : ticketWatch.report,
      accepted: ticketWatch.accepted,
    }
    try {
      return await sendHeartbeat(state, paused, report, localMcp, onExistingSessionAccess, folderSync, api, updates,
        sending, onMonitorRequest, imessage, t3Report, builderella, t3LocalBridge, usageReport, attemptedWatch)
    } catch (error) {
      // During a rolling update the next heartbeat may hit an older replica.
      // Only a strict unknown-field refusal is safe to retry with that field omitted.
      const omitPause = report && ownerPausedFieldRefused(error)
      const omitDev = Boolean(sample?.dev && devMonitorFieldRefused(error))
      if (rows && devMonitorFieldRefused(error, 't3Allowances')) {
        placement?.accepted(undefined)
        placement = undefined
        continue
      }
      const omitT3 = !legacyT3 && Boolean(t3Report?.sessions && t3OrganizeFieldsRefused(error))
      const omitDashboard = builderella?.report && error instanceof ExecutorApiError
        && error.status === 400 && error.code === 'VALIDATION_ERROR'
        && JSON.stringify(error.details ?? error.message).includes('builderella')
      const omitT3Bridge = t3LocalBridge?.report && error instanceof ExecutorApiError
        && error.status === 400 && error.code === 'VALIDATION_ERROR'
        && JSON.stringify(error.details ?? error.message).includes('t3LocalBridge')
      const usageErr = usageReport?.report && error instanceof ExecutorApiError
        && error.status === 400 && error.code === 'VALIDATION_ERROR'
        ? JSON.stringify(error.details ?? error.message) : ''
      const stripUsageExtras = !legacyUsage && Boolean(usageErr)
        && (usageErr.includes('provider') || usageErr.includes('childThreads'))
      const omitT3Usage = !stripUsageExtras && Boolean(usageErr) && usageErr.includes('t3ThreadUsage')
      if (attemptedWatch?.report && error instanceof ExecutorApiError
        && error.status === 400 && error.code === 'VALIDATION_ERROR'
        && JSON.stringify(error.details ?? error.message).includes('t3TicketAttention')) {
        attemptedWatch.accepted()
        ticketWatch = undefined
        continue
      }
      if (!omitPause && !omitDev && !omitT3 && !omitDashboard && !omitT3Bridge && !stripUsageExtras && !omitT3Usage) {
        throw error
      }
      if (stripUsageExtras && usageReport?.report) {
        legacyUsage = true
        const stripped = {
          environmentId: usageReport.report.environmentId,
          threads: usageReport.report.threads.map(({ threadId, runs }) => ({
            threadId,
            runs: runs.map(({ provider: _provider, ...rest }) => rest),
          })),
        }
        usageReport = { report: stripped, accepted: usageReport.accepted }
      }
      if (omitT3Usage) usageReport = undefined
      if (omitDashboard) builderella = undefined
      if (omitT3Bridge) t3LocalBridge = undefined
      if (omitPause) { report = false; ownerPause?.refused() }
      if (omitDev) {
        sample = { ...sample! }
        delete sample.dev
      }
      if (omitT3 && t3) {
        legacyT3 = true
        t3Report = { ...t3, sessions: t3.legacySessions?.(),
          accepted: (enabled, request, canReport) => t3.accepted(enabled, request, canReport, false) }
      }
    }
  }
}

/**
 * iMessage on a Mac: what to report, and who hears the owner's switch from
 * the answer. `report` is undefined until a Nessie answer carried `imessage`,
 * so an older Nessie is never sent the field.
 */
export type IMessageHeartbeat = {
  report: ExecutorIMessageReport | undefined
  onSwitch: (value: unknown) => void
  /** Clients replies the owner pressed Send on; each is handed over once. */
  onOutbox: (value: unknown) => void
}

/** Whether the heartbeat says the owner paused this team, and who hears that Nessie refused to be told. */
export type OwnerPauseReport = { paused: boolean; refused: () => void }

/**
 * Nessie's strict request parsing answers an unknown key with a 400
 * `VALIDATION_ERROR` naming it. Only that answer, about this field, is read as
 * an older Nessie; every other refusal fails the heartbeat as before.
 */
export const ownerPausedFieldRefused = (error: unknown): boolean => error instanceof ExecutorApiError
  && error.status === 400 && error.code === 'VALIDATION_ERROR'
  && `${error.message} ${JSON.stringify(error.details ?? null)}`.includes('ownerPaused')

const devMonitorFieldRefused = (error: unknown, key = 'dev'): boolean => {
  if (!(error instanceof ExecutorApiError) || error.code !== 'VALIDATION_ERROR' || error.status !== 400) return false
  const details = error.details as { fieldErrors?: { monitor?: unknown } } | undefined
  const issues = details?.fieldErrors?.monitor
  return Array.isArray(issues) && issues.some(message => typeof message === 'string'
    && message.startsWith('Unrecognized key') && (message.includes("'" + key + "'") || message.includes('"' + key + '"')))
}

export function t3OrganizeFieldsRefused(error: unknown): boolean {
  if (!(error instanceof ExecutorApiError) || error.code !== 'VALIDATION_ERROR' || error.status !== 400) return false
  const issues = (error.details as { fieldErrors?: { t3Sessions?: unknown } } | undefined)?.fieldErrors?.t3Sessions
  return Array.isArray(issues) && issues.some(message => typeof message === 'string'
    && message.startsWith('Unrecognized key') && /['"](?:organized|supportsOrganize|supportsGroups|groupsAvailability|archived|group|reason)['"]/u.test(message))
}

const sendHeartbeat = async (
  state: ExecutorLocalState,
  ownerPaused: boolean,
  reportPause: boolean,
  localMcp: ExecutorLocalMcpReport | undefined,
  onExistingSessionAccess: ((allowed: boolean) => void | Promise<void>) | undefined,
  folderSync: FolderSyncHeartbeatSummary | undefined,
  api: Pick<ExecutorApiClient, 'heartbeat'>,
  updates: { status: ExecutorSoftwareStatus | undefined;
    onRequest: (request: ExecutorSoftwareUpdateRequest) => Promise<void> | void } | undefined,
  monitor: ExecutorMonitorSnapshot | undefined,
  onMonitorRequest: ((request: ExecutorMonitorRequest | null, devSupported: boolean,
    allowances: boolean) => void) | undefined,
  imessage: IMessageHeartbeat | undefined,
  t3: T3ConnectHeartbeat | undefined,
  builderella?: BuilderellaHeartbeat,
  t3LocalBridge?: T3LocalBridgeHeartbeat,
  t3ThreadUsage?: T3ThreadUsageHeartbeat,
  ticketWatch?: import('./t3-ticket-watch.js').TicketWatchHeartbeat,
): Promise<unknown> => {
  if (!state.connectionEpoch) {
    throw new Error('This team is not connected from this computer right now.')
  }
  const observedAt = new Date().toISOString()
  // Each optional field joins the signed payload exactly when it is present.
  // Canonical JSON distinguishes an absent key from a present one, so a daemon
  // that reports nothing still signs and verifies the payload it always did.
  const attention = !ownerPaused ? ticketWatch?.report : undefined
  const signed = {
    connectionEpoch: state.connectionEpoch,
    executorId: state.executorId,
    // Checked against its contract before it is signed.
    ...(folderSync === undefined ? {} : { folderSync: FolderSyncHeartbeatSummarySchema.parse(folderSync) }),
    ...(imessage?.report === undefined ? {} : { imessage: ExecutorIMessageReportSchema.parse(imessage.report) }),
    ...(localMcp === undefined ? {} : { localMcp }),
    ...(updates?.status === undefined ? {} : { software: ExecutorSoftwareStatusSchema.parse(updates.status) }),
    observedAt,
    ...(monitor === undefined ? {} : { monitor: ExecutorMonitorSnapshotSchema.parse(monitor) }),
    ...(onMonitorRequest ? { monitorVersion: 1 as const } : {}),
    ...(builderella?.report && !ownerPaused ? { builderella: builderella.report } : {}),
    ...(t3LocalBridge?.report && !ownerPaused ? { t3LocalBridge: t3LocalBridge.report } : {}),
    ...(attention ? { t3TicketAttention: attention } : {}),
    ...(t3ThreadUsage?.report && !ownerPaused ? { t3ThreadUsage: t3ThreadUsage.report } : {}),
    ...(t3?.serviceOnly ? { t3SessionsServiceOnly: true as const } : {}),
    ...(t3?.sessions && !ownerPaused ? { t3Sessions: t3.sessions } : {}),
    ...(t3?.host && !ownerPaused ? { t3ConnectHost: t3.host } : {}),
    ...(reportPause ? { ownerPaused: true as const } : {}),
  }
  const signature = signExecutorDaemonPayload(state.machinePrivateKey, 'heartbeat', signed)
  type HeartbeatBody = Omit<ExecutorDaemonHeartbeatWithFolderSyncRequest, 'executorId'> & { executorId: string }
  const body: HeartbeatBody = { ...signed, signature }
  const response = await api.heartbeat(state.apiBaseUrl, body)
  await onExistingSessionAccess?.(response.existingSessionsAllowed === true)
  builderella?.accepted(response.builderellaSupported === true && response.status === 'online', response.builderellaRequests)
  t3LocalBridge?.accepted(
    response.t3LocalBridgeSupported === true && response.status === 'online',
    response.t3LocalBridgeRequests,
  )
  ticketWatch?.accepted(!ownerPaused && response.status === 'online' ? response.t3TicketWatch : undefined)
  t3ThreadUsage?.accepted(response.status === 'online' ? response.t3ThreadUsageRequest : undefined)
  t3?.accepted(response.t3Discovery === true && response.status === 'online', response.t3SessionsRequest,
    response.t3SessionsSupported, response.t3ThreadOrganizeSupported)
  imessage?.onSwitch(response.imessage)
  // Every answer, with replies or without: outcomes still owed are reported again.
  imessage?.onOutbox(response.imessageOutbox)
  if (onMonitorRequest) {
    const request = ExecutorMonitorRequestSchema.safeParse(response.monitorRequest)
    onMonitorRequest(request.success ? request.data : null, response.devMonitorSupported === true,
      !ownerPaused && response.existingSessionsAllowed === true && response.devMonitorSupported === true
      && response.t3AllowancesSupported === true && response.status === 'online')
  }
  if (response.softwareUpdateRequest && updates) {
    const request = ExecutorSoftwareUpdateRequestSchema.safeParse(response.softwareUpdateRequest)
    if (request.success) {
      // Update delivery is retried independently. A coordinator refusal must not
      // turn a successful heartbeat into a connection failure that stops work.
      void Promise.resolve().then(() => updates.onRequest(request.data)).catch(() => undefined)
    }
  }
  return response.codingSessionClose
}

