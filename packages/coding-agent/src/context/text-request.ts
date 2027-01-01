import type { ChatProviderStreamInput, ThinkingSelection } from '@mico/ai-providers'

interface PlainTextRequestInput {
  readonly instructions: string
  readonly text: string
  readonly thinkingEffort?: ThinkingSelection
  readonly signal: AbortSignal
}

/**
 * Prepares a plain-text single-turn provider request (e.g., session title
 * generation) independent of compaction summary envelopes.
 */
function prepareTextRequest(input: PlainTextRequestInput): ChatProviderStreamInput {
  input.signal.throwIfAborted()
  return {
    messages: [
      { role: 'system', parts: [{ type: 'text', text: input.instructions }] },
      { role: 'user', parts: [{ type: 'text', text: input.text }] }
    ],
    thinkingEffort: input.thinkingEffort ?? 'none',
    signal: input.signal
  }
}

export type { PlainTextRequestInput }
export { prepareTextRequest }
