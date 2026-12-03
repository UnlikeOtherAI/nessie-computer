import type { ExecutorSessionRequest } from '@nessie/executor-protocol'
import type { Projector } from './projection.js'
import type { CodingSessionState } from './types.js'

/** Join the driver's native question identity to the live, projected request book. Old or foreign prompts have no entry. */
export const ticketQuestionRows = (state: CodingSessionState | undefined, requests: readonly ExecutorSessionRequest[]) =>
  (state?.ticketQuestions ?? []).flatMap(ref => {
    const request = requests.find(r => r.id === ref.requestId)
    if (request?.kind !== 'question' || !request.answerable || !request.questions?.length
      || request.questions.some(q => q.secret)) return []
    const questions = request.questions.map(({ id, question, options, multiSelect, allowCustomAnswer }) =>
      ({ id, question, options, multiSelect, allowCustomAnswer }))
    // Leave a prompt too large to show in full for the owner.
    if (Buffer.byteLength(JSON.stringify(questions)) > 4096) return []
    return [{ ...ref, status: request.status, ...(request.reason ? { reason: request.reason } : {}),
      ...(request.status === 'pending' ? { questions } : {}) }]
  })

type InputReceipt = NonNullable<CodingSessionState['inputReceipts']>[number]

/** The provider's result and the completion of its reply write can arrive in either order. */
export class TicketQuestionWrite {
  private pending?: InputReceipt

  constructor(private readonly projector: Pick<Projector, 'text'>, private readonly acknowledge: (receipt: InputReceipt) => void) {}

  finish(turn: number, text: string, isError: boolean): NonNullable<InputReceipt['result']> {
    const result = { text: this.projector.text(text, 300), isError }
    if (this.pending?.turn === turn) this.pending.result = result
    return result
  }

  async deliver<T>(receipt: InputReceipt | undefined, write: () => T | Promise<T>): Promise<T> {
    this.pending = receipt
    try {
      const problem = await write()
      if (!problem && receipt) this.acknowledge(receipt)
      return problem
    } finally {
      this.pending = undefined
    }
  }
}
