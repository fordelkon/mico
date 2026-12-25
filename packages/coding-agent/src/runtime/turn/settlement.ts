import type { SteeringReceipt } from '../../contracts'
import type { TurnStreamEvent, TurnTerminalEvent } from '../../contracts/turn'
import type { TurnRunHandle } from '../../session/session-store'
import type { ExtensionRunner } from '../../extensions'
import { getMessageText } from '../../context/provider-messages'
import { TurnDisplayAssembler } from '../../presentation/display'
import { ContextAdmissionError, toTurnFailure } from './failure'

class StepBudgetExceeded extends ContextAdmissionError {}

/** One attempt owns its terminal event and journal handle, including failures during admission. */
class ActiveTurn {
  readonly assembler: TurnDisplayAssembler
  readonly controller = new AbortController()
  readonly pending = new Map<string, SteeringReceipt>()
  handle: TurnRunHandle | null = null
  canPersist = true
  private settled = false
  private ended = false
  private afterTurn?: ExtensionRunner
  private stepCount = 0

  constructor(
    readonly ownerId: string,
    readonly requestId: string,
    readonly sessionId: string,
    readonly emit: (event: TurnStreamEvent) => void,
    maxAssistantTextChars: number
  ) {
    this.assembler = new TurnDisplayAssembler(maxAssistantTextChars)
  }

  get terminal(): boolean {
    return this.settled || this.ended
  }

  beforeTurnCompleted(runner: ExtensionRunner): void {
    this.afterTurn = runner
  }

  recordStep(step: Parameters<TurnRunHandle['recordStep']>[0]): void {
    this.stepCount++
    if (this.canPersist) this.handle?.recordStep(step)
  }

  private async emitAfterTurn(
    aborted: boolean,
    assistantText: string,
    errorMessage?: string
  ): Promise<void> {
    const runner = this.afterTurn
    if (!runner) return
    this.afterTurn = undefined
    const event: Parameters<ExtensionRunner['runAfterTurn']>[0] = {
      sessionId: this.sessionId,
      assistantText,
      steps: this.stepCount,
      aborted
    }
    if (errorMessage !== undefined) event.errorMessage = errorMessage
    await runner.runAfterTurn(event)
  }

  async complete(): Promise<TurnTerminalEvent | undefined> {
    if (this.controller.signal.aborted) return
    const assistant = this.assembler.buildMessage('complete')
    if (assistant) this.handle?.complete(assistant)
    // A late abort during extension cleanup cannot undo a committed result.
    this.settled = true
    await this.emitAfterTurn(false, assistant ? getMessageText(assistant) : '')
    this.emit({
      type: 'chunk',
      requestId: this.requestId,
      chunk: { type: 'message-metadata', messageMetadata: { completionState: 'complete' } }
    })
    return { type: 'finish', requestId: this.requestId }
  }

  async fail(error: Error): Promise<TurnTerminalEvent | undefined> {
    if (this.controller.signal.aborted) return
    const failure = toTurnFailure(error)
    const stopped = this.assembler.buildMessage('stopped')
    if (this.canPersist && this.handle) {
      // This guard runs between fully settled steps. Close that prefix for replay and
      // compaction, but signal an error so the client pauses pending follow-ups.
      if (error instanceof StepBudgetExceeded && stopped) this.handle.complete(stopped)
      else this.handle.fail(failure, stopped)
    }
    this.settled = true
    await this.emitAfterTurn(false, stopped ? getMessageText(stopped) : '', failure.message)
    const event: TurnTerminalEvent = {
      type: 'error',
      requestId: this.requestId,
      message: failure.message
    }
    if (!this.handle) event.admissionRejected = true
    return event
  }

  cancel(): void {
    if (this.terminal || this.controller.signal.aborted) return
    this.controller.abort()
    this.emitTerminal({ type: 'cancelled', requestId: this.requestId })
  }

  async settleCancellation(): Promise<void> {
    if (!this.controller.signal.aborted) return
    const stopped = this.assembler.buildMessage('stopped')
    if (this.canPersist) this.handle?.cancel(stopped)
    await this.emitAfterTurn(true, stopped ? getMessageText(stopped) : '')
  }

  emitTerminal(event: TurnTerminalEvent | undefined): void {
    if (!event || this.ended) return
    this.ended = true
    for (const item of this.pending.values())
      this.emit({
        type: 'steering',
        requestId: this.requestId,
        receipt: { ...item, status: 'expired' }
      })
    this.emit(event)
  }
}

export { ActiveTurn, StepBudgetExceeded }
