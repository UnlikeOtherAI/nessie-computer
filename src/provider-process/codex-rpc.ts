import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'


export class CodexOperationRejected extends Error {}

const DEFAULT_IDLE_TIMEOUT_MS = 15_000

/** Bounded native app-server transport shared by account probes and session control. */
export class CodexRpc {
  private child: ChildProcessWithoutNullStreams | undefined
  private ready: Promise<void> | undefined
  private idleTimer: NodeJS.Timeout | undefined
  private nextId = 0
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()

  constructor(
    private readonly program: string, private readonly env: NodeJS.ProcessEnv,
    private readonly options: { prefix?: readonly string[]; timeoutMs?: number; idleTimeoutMs?: number } = {},
  ) {}

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    const idleMs = this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    if (idleMs <= 0 || !this.child || this.pending.size > 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.pending.size === 0) this.close()
    }, idleMs)
    this.idleTimer.unref?.()
  }

  private start(): Promise<void> {
    this.ready ??= (async () => {
      const child = spawn(this.program, [...(this.options.prefix ?? []), 'app-server', '--stdio'],
        { env: this.env, cwd: homedir(), windowsHide: true, stdio: 'pipe' })
      this.child = child
      // Stderr can contain provider paths or diagnostic content; drain without forwarding it.
      child.stderr.resume()
      let bytes = 0
      child.stdout.on('data', (data: Buffer) => {
        bytes += data.length
        if (bytes > 16 * 1024 * 1024) this.close()
      })
      createInterface({ input: child.stdout }).on('line', (line) => {
        bytes = 0
        if (line.length > 16 * 1024 * 1024) return
        let message: Record<string, unknown>
        try {
          const value: unknown = JSON.parse(line)
          if (!value || typeof value !== 'object' || Array.isArray(value)) return
          message = value as Record<string, unknown>
        } catch { return }
        if (typeof message.id !== 'number') return
        const pending = this.pending.get(message.id)
        if (!pending) return
        this.pending.delete(message.id)
        if (message.error) pending.reject(new CodexOperationRejected('Codex refused the requested operation.'))
        else pending.resolve(message.result)
      })
      const ended = (): void => {
        this.clearIdleTimer()
        this.child = undefined
        this.ready = undefined
        for (const pending of this.pending.values()) {
          pending.reject(new Error('Codex connection ended; outcome unknown.'))
        }
        this.pending.clear()
      }
      child.once('error', ended)
      child.once('exit', ended)
      await this.request('initialize', {
        clientInfo: { name: 'nessie_executor', version: '1.0.0' }, capabilities: { experimentalApi: true },
      })
      child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`)
    })()
    return this.ready
  }

  private request(method: string, params: Record<string, unknown> | null): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('Codex timed out; outcome unknown.'))
        this.close()
      }, this.options.timeoutMs ?? 15_000)
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      this.child?.stdin.write(`${JSON.stringify({ id, method, params })}\n`, (error) => {
        if (error) this.close()
      })
    })
  }

  async call(method: string, params: Record<string, unknown> | null): Promise<unknown> {
    this.clearIdleTimer()
    try {
      await this.start()
      return await this.request(method, params)
    } finally {
      this.armIdleTimer()
    }
  }

  close(): void {
    this.clearIdleTimer()
    // Only our metadata helper is owned here. No external provider process is signalled.
    this.child?.kill()
  }
}
