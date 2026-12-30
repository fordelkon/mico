import type { ChatProviderMessage, ThinkingSelection } from '@mico/ai-providers'
import type { ExtensionRunner } from './runner'

/** Hooks transform a snapshot. Steering can append messages before the model consumes it. */
class StepProjection {
  private readonly sessionId: string
  private pending?: {
    baseLength: number
    messages: ChatProviderMessage[]
    thinkingEffort?: ThinkingSelection
  }

  constructor(sessionId: string) {
    this.sessionId = sessionId
  }

  async prepare(
    runner: ExtensionRunner,
    step: number,
    history: readonly ChatProviderMessage[],
    toolsAllowed: boolean,
    adaptiveThinking?: boolean
  ) {
    const messages = await runner.runTransformContext(history, this.sessionId)
    const event: Parameters<ExtensionRunner['runBeforeModelStep']>[0] = {
      sessionId: this.sessionId,
      step,
      messages,
      toolsAllowed
    }
    if (adaptiveThinking !== undefined) event.adaptiveThinking = adaptiveThinking
    const outcome = await runner.runBeforeModelStep(event)
    this.pending = {
      baseLength: history.length,
      messages: outcome.messages,
      thinkingEffort: outcome.thinkingEffort
    }
    return outcome.messages
  }

  take(history: readonly ChatProviderMessage[]) {
    const pending = this.pending
    this.pending = undefined
    if (!pending) return { messages: history, thinkingEffort: undefined }
    const tail = history.slice(pending.baseLength)
    return {
      messages: tail.length ? [...pending.messages, ...tail] : pending.messages,
      thinkingEffort: pending.thinkingEffort
    }
  }

  reset(): void {
    this.pending = undefined
  }
}

export { StepProjection }
