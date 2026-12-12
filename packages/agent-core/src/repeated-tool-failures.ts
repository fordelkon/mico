import type { ChatProviderToolResultPart, JsonValue } from '@mico/ai-providers'
import type { ToolCall } from './contracts'

const WARN_AFTER = 3
const SUMMARIZE_AFTER = 5

function orderedJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(orderedJson)
  if (!(value instanceof Object)) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, orderedJson(value[key])])
  )
}

/** Compare the requested operation independently of the provider's call ID and object key order. */
function toolRequestKey(toolName: string, input: ToolCall['input'] | null): string {
  return JSON.stringify([toolName, orderedJson(input)])
}

/** Only consecutive, entirely unsuccessful batches count. Successful polling stays unrestricted. */
class RepeatedToolFailures {
  private previous?: string
  private count = 0

  get toolsAllowed(): boolean {
    return this.count < SUMMARIZE_AFTER
  }

  observe(calls: ToolCall[], results: ChatProviderToolResultPart[]): string | undefined {
    if (!results.length || results.some((result) => !result.isError)) {
      this.previous = undefined
      this.count = 0
      return
    }
    // Call IDs change between retries. Malformed arguments count by tool name,
    // without retaining the unparsed payload or conflating it with valid {}.
    const inputs = new Map(calls.map((call) => [call.toolCallId, call.input]))
    const signature = results
      .map(({ toolName, toolCallId }) => toolRequestKey(toolName, inputs.get(toolCallId) ?? null))
      .join('\n')
    this.count = signature === this.previous ? this.count + 1 : 1
    this.previous = signature
    if (!this.toolsAllowed)
      return 'The same tool requests failed repeatedly. Tools are disabled for the rest of this response. Summarize verified work, explain what remains blocked and suggest a next step.'
    if (this.count === WARN_AFTER)
      return 'The same tool requests failed repeatedly. Check the errors and try a different approach within the existing permissions, or explain the blocker.'
    return undefined
  }
}

class ToolLoopError extends Error {}

export { RepeatedToolFailures, ToolLoopError, toolRequestKey }
