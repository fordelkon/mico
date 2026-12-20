import type { ChatProviderToolResultPart, JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'
import type { ToolCall } from '../contracts'

const WARN_AFTER = 3
const SUMMARIZE_AFTER = 5
const OSCILLATION_WINDOW_SIZE = 20
const OSCILLATION_WARN_COUNT = 3
const OSCILLATION_STOP_COUNT = SUMMARIZE_AFTER
const NonEmptyStringSchema = z.string().min(1)

const TARGET_FIELDS: ReadonlyArray<{ readonly field: string; readonly group: string }> = [
  { field: 'file_path', group: 'path' },
  { field: 'path', group: 'path' },
  { field: 'command', group: 'command' }
]

interface FailedWindowEntry {
  readonly key: string
  readonly targetKey: string | null
}

interface PairedToolResult {
  readonly result: ChatProviderToolResultPart
  readonly key: string
  readonly targetKey: string | null
}

function isJsonObject(value: JsonValue): value is JsonObject {
  return value !== null && !Array.isArray(value) && Object(value) === value
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`
  }
  if (!isJsonObject(value)) {
    return JSON.stringify(value)
  }
  const keys = Object.keys(value).sort()
  const entries: string[] = []
  for (const key of keys) {
    const entryValue = value[key]
    if (entryValue === undefined) continue
    entries.push(`${JSON.stringify(key)}:${stableStringify(entryValue)}`)
  }
  return `{${entries.join(',')}}`
}

/** Compare the requested operation independently of the provider's call ID and object key order. */
function toolRequestKey(toolName: string, input: ToolCall['input'] | null): string {
  return `[${JSON.stringify(toolName)},${stableStringify(input)}]`
}

function toolTargetKey(toolName: string, input: ToolCall['input'] | null): string | null {
  if (input === null) return null
  for (const { field, group } of TARGET_FIELDS) {
    const parsed = NonEmptyStringSchema.safeParse(input[field])
    if (parsed.success) {
      return `${JSON.stringify(toolName)}:${group}:${parsed.data}`
    }
  }
  return null
}

function pairCallsAndResults(
  calls: readonly ToolCall[],
  results: readonly ChatProviderToolResultPart[]
): PairedToolResult[] {
  // Keep a cursor per call ID instead of shifting arrays for every result. A
  // provider can repeat an ID in one batch, and Array#shift makes that pairing
  // quadratic for such malformed batches.
  const inputQueues = new Map<string, { inputs: ToolCall['input'][]; next: number }>()
  for (const call of calls) {
    const queue = inputQueues.get(call.toolCallId)
    if (queue) queue.inputs.push(call.input)
    else inputQueues.set(call.toolCallId, { inputs: [call.input], next: 0 })
  }
  return results.map((result) => {
    const queue = inputQueues.get(result.toolCallId)
    const input = queue && queue.next < queue.inputs.length ? queue.inputs[queue.next++] : null
    return {
      result,
      key: toolRequestKey(result.toolName, input),
      targetKey: toolTargetKey(result.toolName, input)
    }
  })
}

function formatToolList(toolNames: readonly string[]): string {
  return toolNames.map((name) => `"${name}"`).join(', ')
}

/**
 * Tracks consecutive identical failing batches (disabling tools at 5) as well as
 * sliding-window repeated failing tool calls across mixed or oscillating steps
 * (warning at 3 and disabling tools at 5).
 */
class RepeatedToolFailures {
  private previous?: string
  private count = 0
  private oscillationDisabled = false
  private readonly recentFailures: FailedWindowEntry[] = []
  private readonly recentFailureCounts = new Map<string, number>()
  private readonly warnedOscillationKeys = new Set<string>()

  get toolsAllowed(): boolean {
    return this.count < SUMMARIZE_AFTER && !this.oscillationDisabled
  }

  observe(calls: ToolCall[], results: ChatProviderToolResultPart[]): string | undefined {
    if (!results.length) {
      this.previous = undefined
      this.count = 0
      return undefined
    }

    const paired = pairCallsAndResults(calls, results)
    const hasSuccess = paired.some((entry) => !entry.result.isError)

    if (hasSuccess) {
      // At least one tool call succeeded: reset the consecutive all-failing streak while
      // preserving sliding-window oscillation state across interleaved or partial-success
      // patterns such as Edit(fail) -> Read(ok) -> Edit(same fail).
      this.previous = undefined
      this.count = 0
      return this.observeSlidingWindowFailures(paired)
    }

    // Call IDs change between retries. Malformed arguments count by tool name,
    // without retaining the unparsed payload or conflating it with valid {}.
    const signature = paired.map((entry) => entry.key).join('\n')
    this.count = signature === this.previous ? this.count + 1 : 1
    this.previous = signature

    const windowPrompt = this.observeSlidingWindowFailures(paired)

    if (this.count >= SUMMARIZE_AFTER) {
      return 'The same tool requests failed repeatedly. Tools are disabled for the rest of this response. Summarize verified work, explain what remains blocked and suggest a next step.'
    }
    if (!this.toolsAllowed) {
      return (
        windowPrompt ??
        'The same tool requests failed repeatedly. Tools are disabled for the rest of this response. Summarize verified work, explain what remains blocked and suggest a next step.'
      )
    }
    if (this.count === WARN_AFTER) {
      return 'The same tool requests failed repeatedly. Check the errors and try a different approach within the existing permissions, or explain the blocker.'
    }
    return this.count < WARN_AFTER ? windowPrompt : undefined
  }

  private observeSlidingWindowFailures(paired: readonly PairedToolResult[]): string | undefined {
    const succeededKeys = new Set<string>()
    const succeededTargets = new Set<string>()
    for (const entry of paired) {
      if (!entry.result.isError) {
        succeededKeys.add(entry.key)
        if (entry.targetKey !== null) succeededTargets.add(entry.targetKey)
        this.purgeMatchingFailures(entry.key, entry.targetKey)
      }
    }

    const triggeredWarnTools: string[] = []
    const triggeredStopTools: string[] = []

    for (const entry of paired) {
      if (!entry.result.isError) continue
      if (succeededKeys.has(entry.key)) continue
      if (entry.targetKey !== null && succeededTargets.has(entry.targetKey)) continue

      this.recentFailures.push({ key: entry.key, targetKey: entry.targetKey })
      this.recentFailureCounts.set(
        entry.key,
        (this.recentFailureCounts.get(entry.key) ?? 0) + 1
      )
      if (this.recentFailures.length > OSCILLATION_WINDOW_SIZE) {
        const evicted = this.recentFailures.shift()
        if (evicted !== undefined) {
          const remaining = (this.recentFailureCounts.get(evicted.key) ?? 1) - 1
          if (remaining > 0) {
            this.recentFailureCounts.set(evicted.key, remaining)
          } else {
            this.recentFailureCounts.delete(evicted.key)
            this.warnedOscillationKeys.delete(evicted.key)
          }
        }
      }

      const occurrences = this.recentFailureCounts.get(entry.key) ?? 0

      if (occurrences >= OSCILLATION_STOP_COUNT) {
        this.oscillationDisabled = true
        if (!triggeredStopTools.includes(entry.result.toolName)) {
          triggeredStopTools.push(entry.result.toolName)
        }
      } else if (
        occurrences >= OSCILLATION_WARN_COUNT &&
        !this.warnedOscillationKeys.has(entry.key)
      ) {
        this.warnedOscillationKeys.add(entry.key)
        if (!triggeredWarnTools.includes(entry.result.toolName)) {
          triggeredWarnTools.push(entry.result.toolName)
        }
      }
    }

    if (triggeredStopTools.length > 0) {
      const subject =
        triggeredStopTools.length === 1
          ? `The tool "${triggeredStopTools[0]}" has`
          : `The tools ${formatToolList(triggeredStopTools)} have`
      return `${subject} failed with identical arguments ${OSCILLATION_STOP_COUNT} times recently. Tools are disabled for the rest of this response. Summarize verified work, explain what remains blocked and suggest a next step.`
    }
    if (triggeredWarnTools.length > 0) {
      const subject =
        triggeredWarnTools.length === 1
          ? `The tool "${triggeredWarnTools[0]}" has`
          : `The tools ${formatToolList(triggeredWarnTools)} have`
      const pluralCall = triggeredWarnTools.length === 1 ? 'call' : 'calls'
      const pluralTarget = triggeredWarnTools.length === 1 ? 'target' : 'targets'
      return `${subject} failed with identical arguments ${OSCILLATION_WARN_COUNT} times recently. Stop repeating the same failing ${pluralCall}, re-inspect the ${pluralTarget}, and choose a different approach.`
    }
    return undefined
  }

  private purgeMatchingFailures(targetExactKey: string, targetKey: string | null): void {
    let writeIndex = 0
    for (let readIndex = 0; readIndex < this.recentFailures.length; readIndex += 1) {
      const entry = this.recentFailures[readIndex]
      const matchesExact = entry.key === targetExactKey
      const matchesTarget = targetKey !== null && entry.targetKey === targetKey
      if (matchesExact || matchesTarget) {
        this.warnedOscillationKeys.delete(entry.key)
        const remaining = (this.recentFailureCounts.get(entry.key) ?? 1) - 1
        if (remaining > 0) this.recentFailureCounts.set(entry.key, remaining)
        else this.recentFailureCounts.delete(entry.key)
      } else {
        this.recentFailures[writeIndex] = entry
        writeIndex += 1
      }
    }
    this.recentFailures.length = writeIndex
  }
}

class ToolLoopError extends Error {}

export { RepeatedToolFailures, ToolLoopError, toolRequestKey }
