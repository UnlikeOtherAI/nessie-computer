import type * as SentryType from '@sentry/node'

const FATAL_FLUSH_MS = 1_500
const codePattern = /^[a-z][a-z0-9_]{0,63}$/i
const RATE_WINDOW_MS = 60_000
const MAX_REPORTS_PER_WINDOW = 30

export class ExecutorUsageError extends Error {}

const expectedCodes = new Set([
  'ABORT_ERR', 'ERR_CANCELED', 'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT',
  'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ENOSPC', 'EDQUOT',
  'LOCAL_INFERENCE_API_TIMEOUT', 'LOCAL_INFERENCE_API_UNREACHABLE', 'LOCAL_ATTEMPT_FENCED', 'LOCAL_HOST_UNAVAILABLE',
  'EXECUTOR_API_TIMEOUT', 'EXECUTOR_API_CANCELLED', 'EXECUTOR_CONNECTION_FENCED', 'EXECUTOR_HEARTBEAT_STALE',
])

export const isExpectedExecutorFault = (error: unknown, level: 'error' | 'fatal' = 'error'): boolean => {
  const visited = new Set<unknown>()
  try {
    while (typeof error === 'object' && error !== null && !visited.has(error) && visited.size < 8) {
      visited.add(error)
      const { cause, code, name } = error as { cause?: unknown; code?: unknown; name?: unknown }
      if (error instanceof ExecutorUsageError || name === 'AbortError' || name === 'TimeoutError'
        || (typeof code === 'string' && expectedCodes.has(code) && (level !== 'fatal' || code !== 'EPIPE'))) return true
      error = cause
    }
    return false
  } catch {
    return false
  }
}

const reportingDsn = (value: string | undefined): string | undefined => {
  if (!value?.trim()) return undefined
  try {
    const url = new URL(value.trim())
    const localCollector = url.protocol === 'http:' && url.hostname === '127.0.0.1'
    if (url.protocol !== 'https:' && !localCollector) return undefined
    if (!/^[a-z\d]+$/i.test(url.username) || url.password || url.search || url.hash || !/\/\d+$/.test(url.pathname)) {
      return undefined
    }
    return url.href
  } catch {
    return undefined
  }
}

let reportingEnabled = false
let reportingInitialized = false
let windowStart = 0
let reportsInWindow = 0
let sentry: typeof SentryType | undefined
let sentryLoading: Promise<void> | undefined
const pendingEvents: Array<{ level: 'error' | 'fatal'; tags: { phase: string; fault_code: string } }> = []

export const initializeExecutorErrorReporting = (
  env: NodeJS.ProcessEnv = {
    NESSIE_EXECUTOR_SENTRY_DSN: process.env.NESSIE_EXECUTOR_SENTRY_DSN,
    NESSIE_COMPUTER_SENTRY_DSN: process.env.NESSIE_COMPUTER_SENTRY_DSN,
    SENTRY_RELEASE: process.env.SENTRY_RELEASE,
  },
  transport?: SentryType.NodeOptions['transport'],
): boolean => {
  if (reportingInitialized) return reportingEnabled
  reportingInitialized = true
  const dsn = reportingDsn(env.NESSIE_EXECUTOR_SENTRY_DSN ?? env.NESSIE_COMPUTER_SENTRY_DSN)
  if (!dsn) return false
  const release = env.SENTRY_RELEASE && /^[a-z\d._@+-]{1,100}$/i.test(env.SENTRY_RELEASE)
    ? env.SENTRY_RELEASE : 'nessie-computer'
  reportingEnabled = true
  sentryLoading = import('@sentry/node').then((mod) => {
    mod.init({
      dsn,
      release,
      environment: 'production',
      defaultIntegrations: false,
      tracesSampleRate: 0,
      sendClientReports: false,
      ...(transport ? { transport } : {}),
      beforeSend: (event) => {
        const phase = event.tags?.phase
        const faultCode = event.tags?.fault_code
        if (typeof phase !== 'string' || !codePattern.test(phase)
          || typeof faultCode !== 'string' || !codePattern.test(faultCode)) return null
        return {
          type: undefined,
          event_id: event.event_id,
          timestamp: event.timestamp,
          platform: 'node',
          release,
          environment: 'production',
          level: event.level === 'fatal' ? 'fatal' : 'error',
          tags: { component: 'computer', phase, fault_code: faultCode },
          fingerprint: ['nessie-computer', phase, faultCode],
          exception: { values: [{ type: 'Error', value: faultCode }] },
        }
      },
    })
    sentry = mod
    for (const queued of pendingEvents.splice(0)) mod.captureEvent(queued)
  }).catch(() => {
    reportingEnabled = false
    pendingEvents.length = 0
  })
  return true
}

// Only fixed classifications leave the computer. Preserve the original error for local handling.
export const reportExecutorFault = (
  phase: string,
  faultCode: string,
  error?: unknown,
  level: 'error' | 'fatal' = 'error',
): boolean => {
  try {
    if (isExpectedExecutorFault(error, level) || !initializeExecutorErrorReporting()) return false
    if (!codePattern.test(phase) || !codePattern.test(faultCode)) return false
    if (level !== 'fatal') {
      const now = Date.now()
      if (now - windowStart >= RATE_WINDOW_MS || now < windowStart) {
        windowStart = now
        reportsInWindow = 0
      }
      if (reportsInWindow >= MAX_REPORTS_PER_WINDOW) return false
      reportsInWindow += 1
    }
    const event = { level, tags: { phase, fault_code: faultCode } }
    if (sentry) sentry.captureEvent(event)
    else if (pendingEvents.length < MAX_REPORTS_PER_WINDOW) pendingEvents.push(event)
    return true
  } catch {
    return false
  }
}

export const reportError = (error: unknown): boolean => reportExecutorFault('cli', 'command_failed', error)
export const flushErrors = async (): Promise<boolean> => {
  if (!reportingEnabled) return true
  if (sentryLoading) await sentryLoading
  return sentry ? sentry.flush(FATAL_FLUSH_MS) : true
}

const fatalOwner = Symbol.for('nessie.executor.fatalOwner')
const processState = process as unknown as Record<symbol, boolean | undefined>
let exiting = false

export const exitExecutorAfterFault = (phase: string, error: unknown): void => {
  if (exiting) return
  exiting = true
  process.exitCode = 1
  if (!reportExecutorFault(phase, phase, error, 'fatal')) process.exit(1)
  const watchdog = setTimeout(() => process.exit(1), FATAL_FLUSH_MS)
  void flushErrors().finally(() => {
    clearTimeout(watchdog)
    process.exit(1)
  })
}

export const installExecutorFatalHandlers = (): void => {
  if (processState[fatalOwner]) return
  processState[fatalOwner] = true
  process.on('uncaughtException', (error) => exitExecutorAfterFault('uncaught_exception', error))
  process.on('unhandledRejection', (error) => exitExecutorAfterFault('unhandled_rejection', error))
}

export const executorFaultHandler = (phase: string, faultCode: string) => (error: unknown): void => {
  reportExecutorFault(phase, faultCode, error)
}
