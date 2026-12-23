import { randomUUID } from 'node:crypto'
import { toolRequestKey } from '@mico/agent-core'
import type { JsonObject } from '@mico/ai-providers'

import {
  DEFAULT_FOR_EACH_ITEMS,
  formatProgramProgress,
  MAX_ARGUMENT_CHARS,
  MAX_FOR_EACH_ITEMS,
  MAX_PROGRAM_CONCURRENCY,
  MAX_PROGRAM_STEPS,
  MAX_TOTAL_SUBCALLS,
  ToolProgramInputSchema,
  type ToolProgramStep,
  type ToolProgramValue
} from '../contracts/tool-program'
import { defineAgentTool, emitToolOutputDelta, type ToolInput } from './contract'
import { applyProgramSelection, parseStructuredJson, validateProgramRegex } from './projection'
import type { ToolRegistry } from './registry'

const MAX_RESULT_BYTES = 16 * 1024
const SPILL_HANDLE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const TEMPLATE_PLACEHOLDER_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g
const NUMERIC_LITERAL_PATTERN = /^-?\d+(?:\.\d+)?$/

type ToolProgramSpillResult = {
  readonly handle: string
}

type ToolProgramOptions = {
  /**
   * Optional CAS spill hook invoked when final program output exceeds `MAX_RESULT_BYTES` (16 KiB).
   * Receives the complete untruncated output and returns a durable `ReadToolResult` handle.
   */
  readonly onSpillObservation?: (fullOutput: string) => ToolProgramSpillResult | undefined
  /**
   * Optional side-channel hook that drains collected hints (such as path-bound project memory
   * notes) suppressed from nested sub-step outputs so `{ from_step }` dataflows stay unpolluted
   * while deduplicated hints are still appended once to the outer `RunToolProgram` result.
   */
  readonly drainCollectedHints?: (parentToolCallId: string) => readonly string[]
}

type StepStatus = 'succeeded' | 'skipped' | 'failed'

type StepState = {
  readonly status: StepStatus
  readonly output: string
  readonly rawBytes: number
  readonly errorMessage?: string
}

type BoundedFinalOutput = {
  readonly output: string
  readonly spillHandle?: string
}

function collectStepDependencies(step: ToolProgramStep): Set<number> {
  const deps = new Set<number>()
  if (step.for_each !== undefined) deps.add(step.for_each.from_step - 1)
  if (step.when !== undefined) deps.add(step.when.from_step - 1)
  for (const value of Object.values(step.input)) {
    if (!(value instanceof Object)) continue
    if ('from_step' in value) {
      deps.add(value.from_step - 1)
    } else if ('template' in value && value.refs !== undefined) {
      for (const ref of Object.values(value.refs)) {
        if ('from_step' in ref) deps.add(ref.from_step - 1)
      }
    }
  }
  return deps
}

function validateStepValue(
  stepNumber: number,
  stepIndex: number,
  hasForEach: boolean,
  argName: string,
  value: ToolProgramValue
): string | null {
  if (!(value instanceof Object)) return null
  if ('from_step' in value) {
    if (value.from_step > stepIndex) {
      return `Step ${stepNumber} argument "${argName}" must reference an earlier step. Step numbers start at 1.`
    }
    return null
  }
  if ('item' in value) {
    if (!hasForEach) {
      return `Step ${stepNumber} argument "${argName}" uses an item reference, which requires for_each on this step.`
    }
    return null
  }
  if (value.refs !== undefined) {
    for (const [refKey, ref] of Object.entries(value.refs)) {
      if ('from_step' in ref && ref.from_step > stepIndex) {
        return `Step ${stepNumber} argument "${argName}" template ref "${refKey}" must reference an earlier step. Step numbers start at 1.`
      }
      if ('item' in ref && !hasForEach) {
        return `Step ${stepNumber} argument "${argName}" template ref "${refKey}" uses an item reference, which requires for_each on this step.`
      }
    }
  }
  for (const match of value.template.matchAll(TEMPLATE_PLACEHOLDER_PATTERN)) {
    const key = match[1]
    const hasExplicitRef = value.refs !== undefined && Object.hasOwn(value.refs, key)
    if (!hasExplicitRef) {
      if (key === 'item') {
        if (!hasForEach) {
          return `Step ${stepNumber} argument "${argName}" template uses \${item}, which requires for_each on this step.`
        }
      } else {
        return `Step ${stepNumber} argument "${argName}" template references unknown placeholder "\${${key}}". Declare it in refs.`
      }
    }
  }
  return null
}

function coerceScalarValue(
  raw: string,
  as: 'string' | 'number' | undefined,
  stepNumber: number,
  argName: string,
  sourceLabel: string
): string | number {
  if (raw.length > MAX_ARGUMENT_CHARS) {
    throw new Error(
      `Select a shorter result from ${sourceLabel} before passing it to "${argName}".`
    )
  }
  if (as === 'number') {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || !NUMERIC_LITERAL_PATTERN.test(trimmed)) {
      throw new Error(
        `Step ${stepNumber} argument "${argName}" expected a numeric value from ${sourceLabel}, got ${JSON.stringify(trimmed.slice(0, 64))}.`
      )
    }
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) {
      throw new Error(
        `Step ${stepNumber} argument "${argName}" received a non-finite number from ${sourceLabel}.`
      )
    }
    return parsed
  }
  return raw
}

function requireSucceededStepOutput(
  stepStates: readonly (StepState | undefined)[],
  refStep: number,
  stepNumber: number,
  contextLabel: string
): string {
  const refState = stepStates[refStep - 1]
  if (!refState || refState.status === 'failed') {
    throw new Error(`Step ${stepNumber} ${contextLabel} references failed step ${refStep}.`)
  }
  return refState.output
}

function resolveStepInput(
  step: ToolProgramStep,
  stepNumber: number,
  stepStates: readonly (StepState | undefined)[],
  currentItem?: string
): ToolInput {
  const resolved: ToolInput = {}
  for (const [name, value] of Object.entries(step.input)) {
    if (!(value instanceof Object)) {
      resolved[name] = value
      continue
    }
    if ('from_step' in value) {
      const output = requireSucceededStepOutput(
        stepStates,
        value.from_step,
        stepNumber,
        `argument "${name}"`
      )
      resolved[name] = coerceScalarValue(
        output,
        value.as,
        stepNumber,
        name,
        `step ${value.from_step}`
      )
      continue
    }
    if ('item' in value) {
      if (currentItem === undefined) {
        throw new Error(`Step ${stepNumber} argument "${name}" requires a for_each item.`)
      }
      resolved[name] = coerceScalarValue(currentItem, value.as, stepNumber, name, 'for_each item')
      continue
    }
    const expanded = value.template.replace(TEMPLATE_PLACEHOLDER_PATTERN, (_full, key: string) => {
      const explicitRef =
        value.refs !== undefined && Object.hasOwn(value.refs, key) ? value.refs[key] : undefined
      if (explicitRef !== undefined) {
        if ('from_step' in explicitRef) {
          return requireSucceededStepOutput(
            stepStates,
            explicitRef.from_step,
            stepNumber,
            `argument "${name}" template ref "${key}"`
          )
        }
        if (currentItem === undefined) {
          throw new Error(`Step ${stepNumber} argument "${name}" requires a for_each item.`)
        }
        return currentItem
      }
      if (key === 'item' && currentItem !== undefined) return currentItem
      throw new Error(
        `Step ${stepNumber} argument "${name}" template references unknown placeholder "\${${key}}".`
      )
    })
    if (expanded.length > MAX_ARGUMENT_CHARS) {
      throw new Error(
        `Step ${stepNumber} argument "${name}" template expanded beyond ${MAX_ARGUMENT_CHARS} characters. Narrow the referenced step output.`
      )
    }
    resolved[name] = expanded
  }
  return resolved
}

function evaluateWhenCondition(
  step: ToolProgramStep,
  stepStates: readonly (StepState | undefined)[]
): boolean {
  const { when } = step
  if (when === undefined) return true
  const refState = stepStates[when.from_step - 1]
  if (!refState) return false
  let matches: boolean
  if (when.condition === 'non_empty') {
    matches = refState.status !== 'failed' && refState.output.trim().length > 0
  } else if (when.condition === 'empty') {
    matches = refState.status !== 'failed' && refState.output.trim().length === 0
  } else if (when.condition === 'succeeded') {
    matches = refState.status === 'succeeded'
  } else {
    matches = refState.status === 'failed'
  }
  if (!matches) return false
  if (when.contains !== undefined) {
    const haystack =
      refState.status === 'failed' ? (refState.errorMessage ?? refState.output) : refState.output
    return haystack.includes(when.contains)
  }
  return true
}

function extractForEachItems(
  step: ToolProgramStep,
  stepNumber: number,
  stepStates: readonly (StepState | undefined)[]
): string[] {
  const forEach = step.for_each
  if (forEach === undefined) return []
  const sourceOutput = requireSucceededStepOutput(
    stepStates,
    forEach.from_step,
    stepNumber,
    'for_each'
  )
  const maxItems = Math.min(forEach.max_items ?? DEFAULT_FOR_EACH_ITEMS, MAX_FOR_EACH_ITEMS)
  const mode = forEach.mode ?? 'lines'
  if (mode === 'json_array') {
    if (sourceOutput.trim().length === 0) return []
    const parsed = parseStructuredJson(sourceOutput)
    if (!Array.isArray(parsed)) {
      throw new Error(
        `Step ${stepNumber} for_each mode "json_array" requires step ${forEach.from_step} to output a JSON array.`
      )
    }
    return parsed.slice(0, maxItems).map((entry) => {
      if (entry === null || entry instanceof Object) return JSON.stringify(entry)
      return String(entry)
    })
  }
  return sourceOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, maxItems)
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const prefix = Buffer.from(text).subarray(0, maxBytes)
  // A streaming decode omits a partial final UTF-8 character.
  return new TextDecoder().decode(prefix, { stream: true })
}

function boundedErrorText(text: string): string {
  if (Buffer.byteLength(text) <= MAX_RESULT_BYTES) return text
  const note = '\n[Result truncated. Narrow the selection to see more.]'
  return sliceUtf8Prefix(text, MAX_RESULT_BYTES - Buffer.byteLength(note)) + note
}

function deduplicateHints(hints: readonly string[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const hint of hints) {
    const trimmed = hint.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    unique.push(trimmed)
  }
  return unique
}

function finalizeProgramOutput(
  combinedOutput: string,
  hints: readonly string[],
  onSpillObservation: ToolProgramOptions['onSpillObservation']
): BoundedFinalOutput {
  const uniqueHints = deduplicateHints(hints)
  const hintBlock = uniqueHints.length > 0 ? uniqueHints.join('\n') : ''
  const withHints =
    hintBlock.length === 0
      ? combinedOutput
      : combinedOutput.length === 0
        ? hintBlock
        : `${combinedOutput}\n${hintBlock}`

  if (Buffer.byteLength(withHints) <= MAX_RESULT_BYTES) {
    return { output: withHints }
  }

  let spillHandle: string | undefined
  if (onSpillObservation !== undefined) {
    const spilled = onSpillObservation(combinedOutput)
    const candidate = spilled?.handle.trim()
    if (candidate !== undefined && SPILL_HANDLE_PATTERN.test(candidate)) {
      spillHandle = candidate
    }
  }

  const truncationNote =
    spillHandle !== undefined
      ? `\n[Result truncated at 16 KiB. Full output stored; call ReadToolResult(handle="${spillHandle}") to inspect omitted sections.]`
      : '\n[Result truncated. Narrow the selection to see more.]'

  const hintSuffix = hintBlock.length > 0 ? `\n${hintBlock}` : ''
  const fullSuffix =
    hintSuffix.length > 0 &&
    Buffer.byteLength(truncationNote) + Buffer.byteLength(hintSuffix) <= MAX_RESULT_BYTES / 2
      ? `${truncationNote}${hintSuffix}`
      : truncationNote

  const prefixBudget = Math.max(0, MAX_RESULT_BYTES - Buffer.byteLength(fullSuffix))
  const bounded = sliceUtf8Prefix(combinedOutput, prefixBudget) + fullSuffix
  if (spillHandle !== undefined) {
    return { output: bounded, spillHandle }
  }
  return { output: bounded }
}

function formatReturnedOutput(
  steps: readonly ToolProgramStep[],
  stepStates: readonly (StepState | undefined)[],
  returnSteps: readonly number[] | undefined
): string {
  if (returnSteps === undefined) {
    const last = stepStates[steps.length - 1]
    if (!last) return ''
    if (last.status === 'failed' && last.output.length === 0 && last.errorMessage !== undefined) {
      return `[Step ${steps.length} (${steps[steps.length - 1].tool}) failed: ${last.errorMessage}]`
    }
    return last.output
  }

  if (returnSteps.length === 1) {
    const idx = returnSteps[0] - 1
    const state = stepStates[idx]
    if (!state) return ''
    if (
      state.status === 'failed' &&
      state.output.length === 0 &&
      state.errorMessage !== undefined
    ) {
      return `[Step ${returnSteps[0]} (${steps[idx].tool}) failed: ${state.errorMessage}]`
    }
    return state.output
  }

  const sections: string[] = []
  for (const stepNumber of returnSteps) {
    const idx = stepNumber - 1
    const step = steps[idx]
    const state = stepStates[idx]
    if (!state || state.status === 'skipped') {
      sections.push(`=== Step ${stepNumber} (${step.tool}) [skipped] ===`)
      continue
    }
    if (state.status === 'failed') {
      const body = state.output.length > 0 ? state.output : (state.errorMessage ?? 'Step failed.')
      sections.push(`=== Step ${stepNumber} (${step.tool}) [failed] ===\n${body}`)
      continue
    }
    sections.push(`=== Step ${stepNumber} (${step.tool}) ===\n${state.output}`)
  }
  return sections.join('\n\n')
}

function createConcurrencyLimiter(limit: number) {
  let active = 0
  const queue: Array<() => void> = []

  async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => {
        queue.push(resolve)
      })
    }
    active += 1
    try {
      return await task()
    } finally {
      active -= 1
      const next = queue.shift()
      if (next !== undefined) next()
    }
  }

  return { run }
}

/**
 * Serializes subcalls sharing an identical `(toolName, input)` key so concurrent steps
 * cannot race `rememberDenials` and prompt the user twice for the same denied request,
 * while distinct inputs proceed in parallel up to `MAX_PROGRAM_CONCURRENCY`.
 */
function createKeySerializer() {
  const tails = new Map<string, Promise<void>>()

  async function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = tails.get(key)
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous ? previous.then(() => current) : current
    tails.set(key, tail)
    if (previous !== undefined) await previous
    try {
      return await task()
    } finally {
      release()
      if (tails.get(key) === tail) tails.delete(key)
    }
  }

  return { serialize }
}

/** Intermediate read results stay local to this invocation. The outer call is journaled. */
function createToolProgram(
  createReadRegistry: (parentToolCallId: string) => ToolRegistry,
  options?: ToolProgramOptions
) {
  return defineAgentTool({
    name: 'RunToolProgram',
    description: `Run a bounded read-only DAG of 1–${MAX_PROGRAM_STEPS} Read, Glob, or Grep steps (up to ${MAX_TOTAL_SUBCALLS} total subcalls, ${MAX_PROGRAM_CONCURRENCY} concurrent) and return selected output (16 KiB inline cap, with CAS spill handle when configured). Independent steps run concurrently in parallel waves. Arguments support literals, {"from_step":1,"as":"string"|"number"}, {"item":true,"as":"string"|"number"} inside for_each, and {"template":"src/\${item}","refs":{...}}. Steps support optional for_each fan-out (max ${MAX_FOR_EACH_ITEMS} items, lines or json_array), when conditional guards, continue_on_error, and deterministic select filters (json_extract, strip_header, contains, exclude, regex/regex_group, field, trim, unique, sort, skip/take or tail, max_line_chars, count). Use return_steps to return multiple step outputs; omit to return the last step only.`,
    promptSnippet:
      'Execute a bounded read-only DAG of 1–12 Read, Glob, or Grep steps with parallel waves, for_each fan-out, deterministic select filtering, and optional multi-step output in one round-trip.',
    promptGuidelines: [
      'Use RunToolProgram instead of multiple sequential round-trips when chaining Glob/Grep discovery into multi-file Read or filtered extraction (e.g., Glob/Grep with select.strip_header -> for_each Read with select.regex/unique).',
      'Independent steps without from_step dependencies execute concurrently in parallel waves (up to 6 at a time); use return_steps to combine multiple step outputs in one call.',
      'Prefer select operators (strip_header, json_extract, contains, exclude, regex, field, unique, sort, tail, count) to keep intermediate and final results concise within the 16 KiB inline ceiling.'
    ],
    inputSchema: ToolProgramInputSchema,
    async validateInput({ steps, return_steps }) {
      // Check DAG dependencies, for_each/item bindings, and select operators before requesting approval or reading files.
      for (const [index, step] of steps.entries()) {
        const stepNumber = index + 1
        if (step.for_each !== undefined && step.for_each.from_step > index) {
          return {
            message: `Step ${stepNumber} for_each must reference an earlier step. Step numbers start at 1.`
          }
        }
        if (step.when !== undefined && step.when.from_step > index) {
          return {
            message: `Step ${stepNumber} when must reference an earlier step. Step numbers start at 1.`
          }
        }
        for (const [name, value] of Object.entries(step.input)) {
          const failure = validateStepValue(
            stepNumber,
            index,
            step.for_each !== undefined,
            name,
            value
          )
          if (failure !== null) return { message: failure }
        }
        if (step.select !== undefined) {
          if (
            step.select.tail !== undefined &&
            (step.select.skip !== undefined || step.select.take !== undefined)
          ) {
            return {
              message: `Step ${stepNumber} select cannot combine tail with skip or take.`
            }
          }
          if (step.select.regex_group !== undefined && step.select.regex === undefined) {
            return {
              message: `Step ${stepNumber} select regex_group requires regex.`
            }
          }
          if (step.select.regex !== undefined) {
            const regexError = validateProgramRegex(step.select.regex)
            if (regexError !== null) {
              return {
                message: `Step ${stepNumber} select regex is invalid: ${regexError}`
              }
            }
          }
        }
      }
      if (return_steps !== undefined) {
        for (const ref of return_steps) {
          if (ref < 1 || ref > steps.length) {
            return {
              message: `return_steps entry ${ref} is out of range for a ${steps.length}-step program.`
            }
          }
        }
      }
      return null
    },
    operation: () => ({ kind: 'read-only' }),
    isConcurrencySafe: () => true,
    async execute({ steps, return_steps }, context) {
      const { signal, toolCallId } = context
      const readRegistry = createReadRegistry(toolCallId)
      const depsByStep = steps.map(collectStepDependencies)
      const stepStates: Array<StepState | undefined> = Array.from(
        { length: steps.length },
        () => undefined
      )
      const pending = new Set<number>(steps.map((_, index) => index))
      const limiter = createConcurrencyLimiter(MAX_PROGRAM_CONCURRENCY)
      const keySerializer = createKeySerializer()

      let reservedSubcalls = 0
      let executedSubcalls = 0
      let parallelWaves = 0
      let skippedSteps = 0
      let failedSteps = 0
      let totalRawBytes = 0
      let hintsDrained = false

      const reserveSubcalls = (count: number, stepNumber: number): void => {
        if (reservedSubcalls + count > MAX_TOTAL_SUBCALLS) {
          throw new Error(
            `Step ${stepNumber} would exceed the maximum of ${MAX_TOTAL_SUBCALLS} tool subcalls (used ${reservedSubcalls}, requested ${count}). Narrow for_each max_items or reduce step count.`
          )
        }
        reservedSubcalls += count
      }

      const runSubcall = async (
        toolName: ToolProgramStep['tool'],
        input: ToolInput,
        shouldSkip: () => boolean
      ) => {
        const key = toolRequestKey(toolName, input)
        return keySerializer.serialize(key, async () => {
          signal.throwIfAborted()
          if (shouldSkip()) return undefined
          return limiter.run(async () => {
            signal.throwIfAborted()
            if (shouldSkip()) return undefined
            executedSubcalls += 1
            return readRegistry.execute(
              {
                toolName,
                toolCallId: randomUUID(),
                input
              },
              signal
            )
          })
        })
      }

      const executeSingleStep = async (
        stepIndex: number,
        hasWaveFatalError: () => boolean,
        onFatalError: (error: Error) => void
      ): Promise<void> => {
        const step = steps[stepIndex]
        const stepNumber = stepIndex + 1

        try {
          if (step.for_each !== undefined) {
            const items = extractForEachItems(step, stepNumber, stepStates)
            if (items.length === 0) {
              stepStates[stepIndex] = {
                status: 'succeeded',
                output: '',
                rawBytes: 0
              }
              return
            }
            reserveSubcalls(items.length, stepNumber)
            emitToolOutputDelta(context, {
              stream: 'preview',
              delta: formatProgramProgress(stepNumber)
            })

            let stepFatalError: Error | undefined
            const itemAbort = () => hasWaveFatalError() || stepFatalError !== undefined

            const settlements = await Promise.allSettled(
              items.map(async (item) => {
                const resolvedInput = resolveStepInput(step, stepNumber, stepStates, item)
                const execution = await runSubcall(step.tool, resolvedInput, itemAbort)
                if (execution === undefined) {
                  return { item, skipped: true as const }
                }
                const { result } = execution
                if (result.isError) {
                  if (!step.continue_on_error) {
                    const error = new Error(
                      boundedErrorText(
                        `Step ${stepNumber} (${step.tool}, item ${JSON.stringify(item)}) failed. ${result.output}`
                      )
                    )
                    if (stepFatalError === undefined) stepFatalError = error
                    throw error
                  }
                  return {
                    item,
                    skipped: false as const,
                    isError: true as const,
                    output: result.output,
                    rawBytes: Buffer.byteLength(result.output)
                  }
                }
                return {
                  item,
                  skipped: false as const,
                  isError: false as const,
                  output: result.output,
                  rawBytes: Buffer.byteLength(result.output)
                }
              })
            )

            if (signal.aborted) signal.throwIfAborted()

            const sections: string[] = []
            let stepRawBytes = 0
            let failedItemCount = 0
            let firstItemError: string | undefined

            for (let itemIndex = 0; itemIndex < settlements.length; itemIndex += 1) {
              const settlement = settlements[itemIndex]
              if (settlement.status === 'rejected') {
                if (step.continue_on_error) {
                  failedItemCount += 1
                  const detail =
                    settlement.reason instanceof Error
                      ? settlement.reason.message
                      : 'Subcall failed.'
                  if (firstItemError === undefined) firstItemError = detail
                  sections.push(`=== [${items[itemIndex]}] ===\n[Error: ${detail}]`)
                  continue
                }
                throw settlement.reason
              }
              const value = settlement.value
              if (value.skipped) continue
              stepRawBytes += value.rawBytes
              if (value.isError) {
                failedItemCount += 1
                if (firstItemError === undefined) firstItemError = value.output
                sections.push(`=== [${value.item}] ===\n[Error: ${value.output}]`)
              } else {
                sections.push(`=== [${value.item}] ===\n${value.output}`)
              }
            }

            if (stepFatalError !== undefined && !step.continue_on_error) {
              throw stepFatalError
            }

            totalRawBytes += stepRawBytes
            const combined = sections.join('\n')
            const selected = applyProgramSelection(combined, step.select)
            if (failedItemCount === items.length) {
              failedSteps += 1
              stepStates[stepIndex] = {
                status: 'failed',
                output: selected,
                rawBytes: stepRawBytes,
                errorMessage: firstItemError ?? `All ${items.length} for_each items failed.`
              }
            } else {
              stepStates[stepIndex] = {
                status: 'succeeded',
                output: selected,
                rawBytes: stepRawBytes
              }
            }
            return
          }

          // Standard single-subcall step
          const resolvedInput = resolveStepInput(step, stepNumber, stepStates)
          reserveSubcalls(1, stepNumber)
          emitToolOutputDelta(context, {
            stream: 'preview',
            delta: formatProgramProgress(stepNumber)
          })

          const execution = await runSubcall(step.tool, resolvedInput, hasWaveFatalError)
          if (execution === undefined) return
          const { result } = execution
          const rawBytes = Buffer.byteLength(result.output)
          totalRawBytes += rawBytes

          if (result.isError) {
            const errorMessage = boundedErrorText(
              `Step ${stepNumber} (${step.tool}) failed. ${result.output}`
            )
            if (step.continue_on_error) {
              failedSteps += 1
              stepStates[stepIndex] = {
                status: 'failed',
                output: '',
                rawBytes,
                errorMessage
              }
              return
            }
            throw new Error(errorMessage)
          }

          stepStates[stepIndex] = {
            status: 'succeeded',
            output: applyProgramSelection(result.output, step.select),
            rawBytes
          }
        } catch (error) {
          if (signal.aborted) throw error
          const err = error instanceof Error ? error : new Error(`Step ${stepNumber} failed.`)
          if (step.continue_on_error) {
            failedSteps += 1
            stepStates[stepIndex] = {
              status: 'failed',
              output: '',
              rawBytes: 0,
              errorMessage: boundedErrorText(err.message)
            }
            return
          }
          onFatalError(err)
          throw err
        }
      }

      try {
        while (pending.size > 0) {
          signal.throwIfAborted()

          // Resolve ready steps that are skipped by `when` without consuming an execution wave.
          let skippedAny = true
          while (skippedAny && pending.size > 0) {
            skippedAny = false
            for (const stepIndex of pending) {
              const deps = depsByStep[stepIndex]
              let ready = true
              for (const dep of deps) {
                if (stepStates[dep] === undefined) {
                  ready = false
                  break
                }
              }
              if (!ready) continue
              if (!evaluateWhenCondition(steps[stepIndex], stepStates)) {
                pending.delete(stepIndex)
                skippedSteps += 1
                stepStates[stepIndex] = {
                  status: 'skipped',
                  output: '',
                  rawBytes: 0
                }
                skippedAny = true
              }
            }
          }

          if (pending.size === 0) break

          const waveIndices: number[] = []
          for (const stepIndex of pending) {
            const deps = depsByStep[stepIndex]
            let ready = true
            for (const dep of deps) {
              if (stepStates[dep] === undefined) {
                ready = false
                break
              }
            }
            if (ready) waveIndices.push(stepIndex)
          }

          if (waveIndices.length === 0) {
            throw new Error('Tool program dependency graph could not make progress.')
          }

          parallelWaves += 1
          let waveFatalError: Error | undefined
          const settlements = await Promise.allSettled(
            waveIndices.map((stepIndex) =>
              executeSingleStep(
                stepIndex,
                () => waveFatalError !== undefined,
                (error) => {
                  if (waveFatalError === undefined) waveFatalError = error
                }
              )
            )
          )

          if (signal.aborted) signal.throwIfAborted()

          // Propagate the earliest failing step deterministically by ascending step index.
          for (const settlement of settlements) {
            if (settlement.status === 'rejected') throw settlement.reason
          }

          for (const stepIndex of waveIndices) {
            pending.delete(stepIndex)
          }
        }

        const combinedOutput = formatReturnedOutput(steps, stepStates, return_steps)
        hintsDrained = true
        const collectedHints = options?.drainCollectedHints?.(toolCallId) ?? []
        const finalized = finalizeProgramOutput(
          combinedOutput,
          collectedHints,
          options?.onSpillObservation
        )

        const details: JsonObject = {
          totalSteps: steps.length,
          executedSubcalls,
          parallelWaves,
          skippedSteps,
          failedSteps,
          rawBytes: totalRawBytes,
          selectedBytes: Buffer.byteLength(finalized.output)
        }
        if (finalized.spillHandle !== undefined) {
          details.spillHandle = finalized.spillHandle
        }

        return {
          output: finalized.output,
          details
        }
      } finally {
        if (!hintsDrained && options?.drainCollectedHints !== undefined) {
          try {
            options.drainCollectedHints(toolCallId)
          } catch {
            // Cleanup drain is best-effort and must not mask execution errors.
          }
        }
      }
    }
  })
}

export { createToolProgram, MAX_RESULT_BYTES, type ToolProgramOptions, type ToolProgramSpillResult }
