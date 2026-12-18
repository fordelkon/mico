import type { ChatProviderAssistantMessage, ChatProviderToolResultPart } from '@mico/ai-providers'

/**
 * Replay accepted calls in model order. A missing settlement after a durable start
 * cannot be treated as permission to retry the operation.
 */
function replayToolResults(
  assistant: ChatProviderAssistantMessage,
  lookup: (toolCallId: string) => { started: boolean; result?: ChatProviderToolResultPart }
): ChatProviderToolResultPart[] {
  const results: ChatProviderToolResultPart[] = []
  for (const part of assistant.parts) {
    if (part.type !== 'tool-call') continue
    const { result, started } = lookup(part.toolCallId)
    results.push(
      result ?? {
        type: 'tool-result',
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        output: started
          ? 'Tool execution outcome is unknown. Inspect the workspace before starting a new request.'
          : 'This tool call was not executed because the run ended before execution started. Review the request and submit it again if needed.',
        isError: true
      }
    )
  }
  return results
}

export { replayToolResults }
