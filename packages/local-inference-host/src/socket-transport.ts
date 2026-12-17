/**
 * Constants and the signing shape of the host's one socket to Nessie
 * (`docs/standards/local-ollama-agents.md`, "Execution and storage").
 */
export const LOCAL_INFERENCE_SOCKET_PATH = '/api/local-inference/daemon/socket'

/**
 * A stream's first delta travels at once; after it, deltas within this window
 * travel as one frame. A frame is relayed to the worker without a database
 * write, and connection-scoped KeyObjects eliminate per-frame key parsing, so
 * a 16 ms (60 Hz) window keeps token streaming visually smooth without sending
 * a signed message per single token during high-speed local bursts.
 */
export const LOCAL_INFERENCE_FRAME_COALESCE_MS = 16
/** A burst flushes at this many bytes of raw UTF-8 text before the window ends. */
export const LOCAL_INFERENCE_FRAME_COALESCE_BYTES = 4 * 1024

/**
 * Every socket message after the `connect` handshake is signed over its body
 * and the connection id the server issued, so it cannot be replayed on another
 * connection of the same epoch: replay within a connection is refused by the
 * sequence the server holds for that connection in memory.
 */
export const localInferenceSocketSignedBody = (connectionId: string, body: unknown): {
  body: unknown; connectionId: string
} => ({ body, connectionId })
