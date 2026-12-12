import { LOCAL_INFERENCE_MAX_FRAME_BYTES } from '@nessie/executor-protocol'

export type LocalInferenceStreamFrameType = 'output_text.delta' | 'reasoning_text.delta'

const payload = (type: LocalInferenceStreamFrameType, text: string): string => JSON.stringify({ type, text })
const encodeJson = (json: string): string => Buffer.from(json, 'utf8').toString('base64url')

/**
 * Split at Unicode code points and cap the encoded wire payload, not just its
 * text. The stream's final frame is always sent, even with no text left, so a
 * watching worker learns where the stream ended.
 */
export const encodeLocalInferenceFrames = (
  type: LocalInferenceStreamFrameType,
  text: string,
  final = false,
): string[] => {
  if (!text) return final ? [encodeJson(payload(type, ''))] : []
  const whole = payload(type, text)
  if (Buffer.byteLength(whole, 'utf8') <= LOCAL_INFERENCE_MAX_FRAME_BYTES) return [encodeJson(whole)]

  // Oversized burst (>16 KiB): split cleanly at Unicode code-point boundaries via
  // binary search so we never stringify character-by-character in O(N^2).
  const codePoints = Array.from(text)
  const frames: string[] = []
  let start = 0
  while (start < codePoints.length) {
    let low = 1
    let high = codePoints.length - start
    let best = 0
    while (low <= high) {
      const mid = (low + high) >>> 1
      const candidate = payload(type, codePoints.slice(start, start + mid).join(''))
      if (Buffer.byteLength(candidate, 'utf8') <= LOCAL_INFERENCE_MAX_FRAME_BYTES) {
        best = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    if (best === 0) throw new Error('A local inference output character exceeds the frame limit.')
    frames.push(encodeJson(payload(type, codePoints.slice(start, start + best).join(''))))
    start += best
  }
  return frames
}
