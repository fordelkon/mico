import type { ChatProviderToolResultPart, JsonObject, JsonValue } from '@mico/ai-providers'
import type { FailureGuardOptions, ToolCall } from '../execution/contracts'

const DEFAULT_WARN_AFTER = 3
const DEFAULT_SUMMARIZE_AFTER = 5
const DEFAULT_OSCILLATION_WINDOW_SIZE = 20

const CONSECUTIVE_DISABLE_PROMPT =
  'The same tool requests failed repeatedly. Tools are disabled for the rest of this response. Summarize verified work, explain what remains blocked and suggest a next step.'
const CONSECUTIVE_WARN_PROMPT =
  'The same tool requests failed repeatedly. Check the errors and try a different approach within the existing permissions, or explain the blocker.'

type ToolFailureObservation =
  | { readonly kind: 'ok' }
  | { readonly kind: 'warn'; readonly prompt: string }
  | { readonly kind: 'disable'; readonly prompt: string }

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

function isNonEmptyString(value: JsonValue | undefined): value is string {
  if (value === undefined || value === null) return false
  const boxed = Object(value)
  return boxed instanceof String && boxed.length > 0
}

function defaultToolTargetKey(toolName: string, input: JsonObject): string | null {
  for (const { field, group } of TARGET_FIELDS) {
    const candidate = input[field]
    if (isNonEmptyString(candidate)) {
      return `${JSON.stringify(toolName)}:${group}:${candidate}`
    }
  }
  return null
}

function pairCallsAndResults(
  calls: readonly (ToolCall | null)[],
  results: readonly ChatProviderToolResultPart[],
  extractTargetKey: (toolName: string, input: JsonObject) => string | null
): PairedToolResult[] {
  // The batch restores submission order, including null slots for invalid calls.
  return results.map((result, index) => {
    const input = calls[index]?.input ?? null
    return {
      result,
      key: toolRequestKey(result.toolName, input),
      targetKey: input === null ? null : extractTargetKey(result.toolName, input)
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
  private readonly warnAfter: number
  private readonly disableAfter: number
  private readonly windowSize: number
  private readonly extractTargetKey: (toolName: string, input: JsonObject) => string | null
  private previous?: string
  private count = 0
  private oscillationDisabled = false
  private readonly recentFailures: FailedWindowEntry[] = []
  private readonly recentFailureCounts = new Map<string, number>()
  private readonly warnedOscillationKeys = new Set<string>()

  constructor(options?: FailureGuardOptions) {
    this.warnAfter = options?.warnAfter ?? DEFAULT_WARN_AFTER
    this.disableAfter = options?.disableAfter ?? DEFAULT_SUMMARIZE_AFTER
    this.windowSize = options?.windowSize ?? DEFAULT_OSCILLATION_WINDOW_SIZE
    this.extractTargetKey = options?.targetKey ?? defaultToolTargetKey
  }

  get toolsAllowed(): boolean {
    return this.count < this.disableAfter && !this.oscillationDisabled
  }

  observe(
    calls: readonly (ToolCall | null)[],
    results: ChatProviderToolResultPart[]
  ): ToolFailureObservation {
    if (!results.length) {
      this.previous = undefined
      this.count = 0
      return { kind: 'ok' }
    }

    const paired = pairCallsAndResults(calls, results, this.extractTargetKey)
    const hasSuccess = paired.some((entry) => !entry.result.isError)

    if (hasSuccess) {
      // At least one tool call succeeded: reset the consecutive all-failing streak while
      // preserving sliding-window oscillation state across interleaved or partial-success
      // patterns such as Edit(fail) -> Read(ok) -> Edit(same fail).
      this.previous = undefined
      this.count = 0
      const windowObservation = this.observeSlidingWindowFailures(paired)
      if (!this.toolsAllowed) {
        return {
          kind: 'disable',
          prompt:
            windowObservation.kind === 'disable'
              ? windowObservation.prompt
              : CONSECUTIVE_DISABLE_PROMPT
        }
      }
      return windowObservation
    }

    // Call IDs change between retries. Malformed arguments count by tool name,
    // without retaining the unparsed payload or conflating it with valid {}.
    const signature = paired.map((entry) => entry.key).join('\n')
    this.count = signature === this.previous ? this.count + 1 : 1
    this.previous = signature

    const windowObservation = this.observeSlidingWindowFailures(paired)

    if (this.count >= this.disableAfter) {
      return { kind: 'disable', prompt: CONSECUTIVE_DISABLE_PROMPT }
    }
    if (!this.toolsAllowed) {
      return {
        kind: 'disable',
        prompt:
          windowObservation.kind === 'disable'
            ? windowObservation.prompt
            : CONSECUTIVE_DISABLE_PROMPT
      }
    }
    if (this.count === this.warnAfter) {
      return { kind: 'warn', prompt: CONSECUTIVE_WARN_PROMPT }
    }
    return this.count < this.warnAfter ? windowObservation : { kind: 'ok' }
  }

  private observeSlidingWindowFailures(
    paired: readonly PairedToolResult[]
  ): ToolFailureObservation {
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
      this.recentFailureCounts.set(entry.key, (this.recentFailureCounts.get(entry.key) ?? 0) + 1)
      if (this.recentFailures.length > this.windowSize) {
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

      if (occurrences >= this.disableAfter) {
        this.oscillationDisabled = true
        if (!triggeredStopTools.includes(entry.result.toolName)) {
          triggeredStopTools.push(entry.result.toolName)
        }
      } else if (occurrences >= this.warnAfter && !this.warnedOscillationKeys.has(entry.key)) {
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
      return {
        kind: 'disable',
        prompt: `${subject} failed with identical arguments ${this.disableAfter} times recently. Tools are disabled for the rest of this response. Summarize verified work, explain what remains blocked and suggest a next step.`
      }
    }
    if (triggeredWarnTools.length > 0) {
      const subject =
        triggeredWarnTools.length === 1
          ? `The tool "${triggeredWarnTools[0]}" has`
          : `The tools ${formatToolList(triggeredWarnTools)} have`
      const pluralCall = triggeredWarnTools.length === 1 ? 'call' : 'calls'
      const pluralTarget = triggeredWarnTools.length === 1 ? 'target' : 'targets'
      return {
        kind: 'warn',
        prompt: `${subject} failed with identical arguments ${this.warnAfter} times recently. Stop repeating the same failing ${pluralCall}, re-inspect the ${pluralTarget}, and choose a different approach.`
      }
    }
    return { kind: 'ok' }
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

class ToolLoopError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolLoopError'
  }
}

export { RepeatedToolFailures, ToolLoopError, toolRequestKey }
export type { ToolFailureObservation }
