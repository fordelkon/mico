import type { ChatProviderToolResultPart, JsonValue } from '@mico/ai-providers'
import type { ToolCall } from './contracts'

const WARN_AFTER = 3
const SUMMARIZE_AFTER = 5
const OSCILLATION_WINDOW_SIZE = 8
const OSCILLATION_WARN_COUNT = 3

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

/**
 * Tracks consecutive identical failing batches (disabling tools at 5) as well as
 * sliding-window repeated failing tool calls across mixed or A->B->A->B oscillating steps.
 */
class RepeatedToolFailures {
  private previous?: string
  private count = 0
  private readonly recentFailedKeys: string[] = []
  private readonly warnedOscillationKeys = new Set<string>()

  get toolsAllowed(): boolean {
    return this.count < SUMMARIZE_AFTER
  }

  observe(calls: ToolCall[], results: ChatProviderToolResultPart[]): string | undefined {
    const inputs = new Map(calls.map((call) => [call.toolCallId, call.input]))

    if (!results.length || results.some((result) => !result.isError)) {
      this.previous = undefined
      this.count = 0
      this.recentFailedKeys.length = 0
      this.warnedOscillationKeys.clear()
      return undefined
    }

    // Call IDs change between retries. Malformed arguments count by tool name,
    // without retaining the unparsed payload or conflating it with valid {}.
    const signature = results
      .map(({ toolName, toolCallId }) => toolRequestKey(toolName, inputs.get(toolCallId) ?? null))
      .join('\n')
    this.count = signature === this.previous ? this.count + 1 : 1
    this.previous = signature

    // Still record into the sliding window so mixed/oscillating patterns stay tracked.
    const windowPrompt = this.observeSlidingWindowFailures(inputs, results)

    if (!this.toolsAllowed)
      return 'The same tool requests failed repeatedly. Tools are disabled for the rest of this response. Summarize verified work, explain what remains blocked and suggest a next step.'
    if (this.count === WARN_AFTER)
      return 'The same tool requests failed repeatedly. Check the errors and try a different approach within the existing permissions, or explain the blocker.'
    return this.count < WARN_AFTER ? windowPrompt : undefined
  }

  private observeSlidingWindowFailures(
    inputs: ReadonlyMap<string, ToolCall['input']>,
    results: readonly ChatProviderToolResultPart[]
  ): string | undefined {
    let triggeredToolName: string | undefined
    for (const result of results) {
      const key = toolRequestKey(result.toolName, inputs.get(result.toolCallId) ?? null)
      if (!result.isError) {
        this.warnedOscillationKeys.delete(key)
        continue
      }
      this.recentFailedKeys.push(key)
      if (this.recentFailedKeys.length > OSCILLATION_WINDOW_SIZE) {
        this.recentFailedKeys.shift()
      }
      let occurrences = 0
      for (const recorded of this.recentFailedKeys) {
        if (recorded === key) occurrences += 1
      }
      if (occurrences >= OSCILLATION_WARN_COUNT && !this.warnedOscillationKeys.has(key)) {
        this.warnedOscillationKeys.add(key)
        triggeredToolName = result.toolName
      }
    }
    if (triggeredToolName !== undefined) {
      return `The tool "${triggeredToolName}" has failed with identical arguments ${OSCILLATION_WARN_COUNT} times recently. Stop repeating the same failing call, re-inspect the target, and choose a different approach.`
    }
    return undefined
  }
}

class ToolLoopError extends Error {}

export { RepeatedToolFailures, ToolLoopError, toolRequestKey }
