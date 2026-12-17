import { reportExecutorFault } from './error-reporting.js'
import { guestRuntimeFaultCode } from './guest-vm-faults.js'
import { randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'

import {
  guestPayloadUnavailable as unavailable,
  isGuestRecord as isRecord,
  parseBrowserAction,
  parseBrowserObservation,
  parseBrowserOpen,
  parseCodingClose,
  parseCodingLaunch,
  parseCodingObservation,
  parseCommandResult,
  parseDraftChunk,
  parseDraftScan,
  parseInspection,
  GUEST_DRAFT_READ_MAX_BYTES,
} from './guest-vm-payloads.js'

import type {
  GuestBrowserAction,
  GuestBrowserActionResult,
  GuestBrowserObservation,
  GuestCodingAgent,
  GuestCodingObservation,
  GuestCommandRequest,
  GuestCommandResult,
  GuestDraftChunk,
  GuestDraftScan,
  GuestRuntimeInspection,
} from './guest-vm-payloads.js'

export type {
  GuestBrowserAction,
  GuestBrowserActionResult,
  GuestBrowserObservation,
  GuestCodingAgent,
  GuestCodingObservation,
  GuestCommandRequest,
  GuestCommandResult,
  GuestDraftChunk,
  GuestDraftEntry,
  GuestDraftScan,
  GuestRuntimeInspection,
} from './guest-vm-payloads.js'

const FRAME_MAX_BYTES = 65_536
const READY_MAX_BYTES = 4_096
const CONTROL_TIMEOUT_MS = 35_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type PendingRequest = {
  reject: (error: Error) => void
  resolve: (payload: Buffer) => void
  timeout: NodeJS.Timeout
  requestId: string
}

const TERMINAL_VM_FAULT_CODES: ReadonlySet<string> = new Set([
  'EXECUTOR_VM_STOPPED_WITH_ERROR',
  'EXECUTOR_VM_GUEST_SESSION_FAILED',
  'EXECUTOR_VM_GUEST_STOPPED_UNEXPECTEDLY',
  'EXECUTOR_VM_TEARDOWN_FAILED',
])
const STARTUP_VM_FAULT_CODES: ReadonlySet<string> = new Set([
  'EXECUTOR_VM_UNSUPPORTED_HOST',
  'EXECUTOR_VM_UNSAFE_IMAGE',
  'EXECUTOR_VM_GUEST_HANDSHAKE_FAILED',
  'EXECUTOR_VM_CONFIGURATION_INVALID',
  'EXECUTOR_VM_STOPPED_WITH_ERROR',
  'EXECUTOR_VM_GUEST_SESSION_FAILED',
  'EXECUTOR_VM_GUEST_STOPPED_UNEXPECTEDLY',
])

type GuestControlEnvelope =
  | { kind: 'response'; payload: Buffer; requestId: string }
  | { kind: 'fault'; code: string }

const decodePayload = (value: unknown): Buffer => {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw unavailable('The VM helper emitted an invalid control response.')
  }
  return Buffer.from(value, 'base64')
}

const decodeResponse = (frame: Buffer): GuestControlEnvelope => {
  let value: unknown
  try {
    value = JSON.parse(frame.toString('utf8'))
  } catch {
    throw unavailable('The VM helper emitted an invalid control response.')
  }
  if (!isRecord(value)) {
    throw unavailable('The VM helper emitted an invalid control response.')
  }
  if (
    value.kind === 'fault'
    && value.version === 1
    && typeof value.code === 'string'
    && TERMINAL_VM_FAULT_CODES.has(value.code)
    && Object.keys(value).every((key) => ['code', 'kind', 'version'].includes(key))
  ) {
    return { kind: 'fault', code: value.code }
  }
  if (Object.keys(value).some((key) => !['kind', 'payload', 'requestId', 'version'].includes(key))) {
    throw unavailable('The VM helper emitted an invalid control response.')
  }
  if (value.kind !== 'response' || value.version !== 1 || typeof value.requestId !== 'string' || !UUID.test(value.requestId)) {
    throw unavailable('The VM helper emitted an invalid control response.')
  }
  return { kind: 'response', payload: decodePayload(value.payload), requestId: value.requestId }
}

const encodeRequest = (payload: Buffer, requestId: string): Buffer => {
  const body = Buffer.from(JSON.stringify({
    kind: 'request',
    payload: payload.toString('base64'),
    requestId,
    version: 1,
  }))
  if (body.length > FRAME_MAX_BYTES - 4) throw unavailable('The control request is too large.')
  const frame = Buffer.allocUnsafe(body.length + 4)
  frame.writeUInt32BE(body.length, 0)
  body.copy(frame, 4)
  return frame
}

/** Owns the helper's private stdin/stdout framing after its one-use bootstrap. */
export class GuestVmControlClient {
  private output = Buffer.alloc(0)
  private closed = false
  private outputFinished = false
  private outputFault = false
  private stopping = false
  private pending: PendingRequest | undefined
  private ready = false
  private readyError: Error | undefined
  private readonly readyPromise: Promise<void>
  private rejectReady: ((error: Error) => void) | undefined
  private resolveReady: (() => void) | undefined
  readonly drained: Promise<boolean>

  constructor(private readonly input: Writable, output: Readable) {
    this.readyPromise = new Promise<void>((resolvePromise, reject) => {
      this.resolveReady = resolvePromise
      this.rejectReady = reject
    })
    void this.readyPromise.catch(() => undefined)
    this.drained = new Promise<boolean>((resolveDrain) => {
      const finish = (): void => {
        if (this.outputFinished) return
        if (!this.stopping && !this.outputFault && this.output.length > 0) {
          this.protocolFault('The executor VM helper closed mid-frame.')
        }
        this.outputFinished = true
        this.close()
        resolveDrain(this.outputFault)
      }
      output.once('end', finish)
      output.once('close', finish)
    })
    output.on('data', (chunk: Buffer) => this.receive(Buffer.from(chunk)))
    output.once('error', () => this.close(unavailable('The VM helper is unavailable.')))
    input.once('close', () => this.close())
    input.once('error', () => this.close(unavailable('The VM helper is unavailable.')))
  }

  waitForReady(timeoutMs: number): Promise<void> {
    const timeout = setTimeout(() => {
      this.close(unavailable('The VM helper timed out.'))
    }, timeoutMs)
    return this.readyPromise.finally(() => clearTimeout(timeout))
  }

  expectStop(): void {
    this.stopping = true
  }

  async inspectRuntime(): Promise<GuestRuntimeInspection> {
    const payload = await this.request(Buffer.from(JSON.stringify({ operation: 'runtime.inspect', version: 1 })))
    return parseInspection(payload)
  }

  async openBrowser(url: string): Promise<void> {
    const payload = await this.request(Buffer.from(JSON.stringify({ operation: 'browser.open', url, version: 1 })))
    parseBrowserOpen(payload)
  }

  async observeBrowser(includeScreenshot = false): Promise<GuestBrowserObservation> {
    const payload = await this.request(Buffer.from(JSON.stringify({ includeScreenshot, operation: 'browser.observe', version: 1 })))
    return parseBrowserObservation(payload)
  }

  async actBrowser(action: GuestBrowserAction): Promise<GuestBrowserActionResult> {
    const payload = await this.request(Buffer.from(JSON.stringify({ ...action, operation: 'browser.act', version: 1 })))
    return parseBrowserAction(payload)
  }

  async runCommand(request: GuestCommandRequest): Promise<GuestCommandResult> {
    const payload = await this.request(Buffer.from(JSON.stringify({ ...request, operation: 'command.run', version: 1 })))
    return parseCommandResult(payload)
  }

  async launchCodingSession(agent: GuestCodingAgent, prompt: string): Promise<void> {
    const payload = await this.request(Buffer.from(JSON.stringify({ agent, operation: 'coding.launch', prompt, version: 1 })))
    parseCodingLaunch(payload, agent)
  }

  async observeCodingSession(): Promise<GuestCodingObservation> {
    const payload = await this.request(Buffer.from(JSON.stringify({ operation: 'coding.observe', version: 1 })))
    return parseCodingObservation(payload)
  }

  async closeCodingSession(): Promise<void> {
    const payload = await this.request(Buffer.from(JSON.stringify({ operation: 'coding.close', version: 1 })))
    parseCodingClose(payload)
  }

  /**
   * Pages the draft overlay's changed entries. The block strategy gives the
   * guest a writable image rather than a share the host can read, so the only
   * way a draft reaches `sandbox-workspace.ts` is over this channel — the host
   * never parses ext4.
   */
  async scanDrafts(cursor: number): Promise<GuestDraftScan> {
    const payload = await this.request(
      Buffer.from(JSON.stringify({ cursor, operation: 'workspace.draft_scan', version: 1 })),
    )
    return parseDraftScan(payload)
  }

  async readDraft(path: string, offset: number): Promise<GuestDraftChunk> {
    const payload = await this.request(Buffer.from(JSON.stringify({
      maxResultBytes: GUEST_DRAFT_READ_MAX_BYTES,
      offset,
      operation: 'workspace.draft_read',
      path,
      version: 1,
    })))
    return parseDraftChunk(payload)
  }

  close(error: Error = unavailable('The VM helper closed its control pipe.')): void {
    if (this.closed) return
    this.closed = true
    if (!this.ready && !this.readyError) {
      this.readyError = error
      this.rejectReady?.(error)
    }
    if (this.pending) {
      clearTimeout(this.pending.timeout)
      this.pending.reject(error)
      this.pending = undefined
    }
  }

  private request(payload: Buffer): Promise<Buffer> {
    if (this.closed || !this.ready || this.readyError) return Promise.reject(unavailable('The VM helper is unavailable.'))
    if (this.pending) return Promise.reject(unavailable('The VM already has an active control request.'))
    if (payload.length > 32_768) return Promise.reject(unavailable('The control request is too large.'))
    const requestId = randomUUID()
    return new Promise<Buffer>((resolvePromise, reject) => {
      const timeout = setTimeout(() => {
        this.close(unavailable('The guest timed out.'))
      }, CONTROL_TIMEOUT_MS)
      this.pending = { reject: reject, requestId, resolve: resolvePromise, timeout }
      this.input.write(encodeRequest(payload, requestId), (error) => {
        if (error) this.close(unavailable('The VM helper is unavailable.'))
      })
    })
  }

  private receive(chunk: Buffer): void {
    if (this.outputFinished || this.outputFault) return
    this.output = Buffer.concat([this.output, chunk])
    if (!this.ready) this.consumeReady()
    if (this.ready) this.consumeResponses()
  }

  private protocolFault(message: string): void {
    this.outputFault = true
    this.output = Buffer.alloc(0)
    reportExecutorFault('guest_control', 'invalid_framing')
    this.close(unavailable(message))
  }

  private consumeReady(): void {
    const lineEnd = this.output.indexOf(0x0a)
    if ((lineEnd < 0 ? this.output.length : lineEnd) > READY_MAX_BYTES) {
      this.protocolFault('The VM helper emitted invalid session output.')
      return
    }
    if (lineEnd < 0) return
    const line = this.output.subarray(0, lineEnd)
    this.output = this.output.subarray(lineEnd + 1)
    try {
      const value: unknown = JSON.parse(line.toString('utf8'))
      if (
        isRecord(value)
        && value.valid === false
        && typeof value.code === 'string'
        && STARTUP_VM_FAULT_CODES.has(value.code)
        && Object.keys(value).every((key) => ['code', 'valid'].includes(key))
      ) {
        this.outputFault = true
        reportExecutorFault('macos_vm', value.code)
        this.close(unavailable(`The executor VM helper reported ${value.code}.`))
        return
      }
      if (
        !isRecord(value)
        || Object.keys(value).some((key) => !['session', 'valid', 'workspaceAttached'].includes(key))
        || value.session !== 'ready'
        || value.valid !== true
        || value.workspaceAttached !== true
      ) {
        throw new Error('invalid ready response')
      }
      this.ready = true
      this.resolveReady?.()
    } catch {
      this.protocolFault('The VM helper emitted invalid session output.')
    }
  }

  private consumeResponses(): void {
    while (this.output.length >= 4) {
      const bodyLength = this.output.readUInt32BE(0)
      if (bodyLength > FRAME_MAX_BYTES - 4) {
        this.protocolFault('The VM helper emitted an invalid control response.')
        return
      }
      const frameLength = bodyLength + 4
      if (this.output.length < frameLength) return
      const frame = this.output.subarray(4, frameLength)
      this.output = this.output.subarray(frameLength)
      let response: GuestControlEnvelope
      try {
        response = decodeResponse(frame)
      } catch {
        this.protocolFault('The VM helper emitted an invalid control response.')
        return
      }
      if (response.kind === 'fault') {
        this.outputFault = true
        reportExecutorFault('macos_vm', response.code)
        this.close(unavailable(`The executor VM helper reported ${response.code}.`))
        return
      }
      if (this.closed) continue
      if (!this.pending || response.requestId !== this.pending.requestId) {
        this.protocolFault('The VM helper emitted an unexpected control response.')
        return
      }
      const pending = this.pending
      this.pending = undefined
      clearTimeout(pending.timeout)
      const code = guestRuntimeFaultCode(response.payload)
      if (code) {
        reportExecutorFault('guest_control', code)
        pending.reject(unavailable(`The executor guest reported ${code}.`))
      } else {
        pending.resolve(response.payload)
      }
    }
  }
}
