import type { ChildProcess } from 'node:child_process'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'

import { reportExecutorFault } from './error-reporting.js'

const guestStages = new Set([
  'command_line', 'mount_shares', 'identity', 'runtime_prepare', 'bootstrap_token', 'privileges',
  'request_id', 'control_connect', 'egress_start', 'control_hello', 'runtime_panic', 'control_framing',
])
const guestRuntimeCodes = new Set([
  'EXECUTOR_GUEST_DRAFT_FAULT', 'EXECUTOR_GUEST_BROWSER_FAULT', 'EXECUTOR_GUEST_COMMAND_FAULT',
  'EXECUTOR_GUEST_CODING_FAULT', 'EXECUTOR_GUEST_CONTROL_FAULT', 'EXECUTOR_GUEST_CONTROL_PANIC',
  'EXECUTOR_GUEST_BROWSER_PANIC', 'EXECUTOR_GUEST_EGRESS_PANIC', 'EXECUTOR_GUEST_COMMAND_PANIC',
])

export const guestRuntimeFaultCode = (payload: Buffer): string | undefined => {
  // Guest faults have one short field. Large successful responses stay out of the fault parser.
  if (payload.length > 96) return undefined
  const match = /^\{"code":"([A-Z_]+)"\}$/.exec(payload.toString('utf8'))
  const code = match?.[1]
  return code && guestRuntimeCodes.has(code) ? code : undefined
}

export const reportGuestSerialFault = async (consolePath: string): Promise<void> => {
  try {
    const file = await open(consolePath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    try {
      const info = await file.stat()
      if (!info.isFile()) return
      const tail = Buffer.alloc(Math.min(info.size, 16_384))
      const { bytesRead } = await file.read(tail, 0, tail.length, info.size - tail.length)
      const lines = tail.subarray(0, bytesRead).toString('utf8')
      for (const [, stage] of lines.matchAll(/^NESSIE_GUEST_FAULT:([a-z_]+)\r?$/gm)) {
        if (stage && guestStages.has(stage)) reportExecutorFault('guest_boot', stage)
      }
    } finally {
      await file.close()
    }
  } catch {
    // There may be no serial file if the VM failed before boot.
  }
}

const childExitSignals = new Set(['SIGABRT', 'SIGBUS', 'SIGILL', 'SIGKILL', 'SIGSEGV', 'SIGTERM', 'SIGINT', 'SIGHUP'])

export const observeGuestChild = (
  child: ChildProcess,
  backend: 'macos_vm' | 'firecracker' | 'hyperv_bridge',
  typedFaultAfterDrain?: Promise<boolean>,
): { exited: Promise<void>; expectStop: () => void } => {
  let stopping = false
  let failed = false
  const exited = new Promise<void>((resolve) => {
    child.on('error', (error) => {
      if (!failed) reportExecutorFault(backend, stopping ? 'child_teardown_failed' : 'child_process_error', error)
      failed = true
      resolve()
    })
    child.once('exit', (code, signal) => {
      if (!stopping && !failed) {
        const detail = typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255
          ? `status_${code}`
          : signal && childExitSignals.has(signal) ? signal : 'unknown'
        if (typedFaultAfterDrain) {
          void typedFaultAfterDrain.then((reported) => {
            if (!reported) reportExecutorFault(backend, `unexpected_exit_${detail}`)
            resolve()
          })
          return
        }
        reportExecutorFault(backend, `unexpected_exit_${detail}`)
      }
      resolve()
    })
  })
  return { exited, expectStop: () => { stopping = true } }
}
