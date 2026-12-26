import type { JsonObject, JsonValue } from '@mico/ai-providers'
import {
  DEFAULT_FOR_EACH_ITEMS,
  MAX_ARGUMENT_CHARS,
  MAX_FOR_EACH_ITEMS,
  type ToolProgramStep
} from '@mico/protocol/schemas'

import type { ToolInput } from '../../contract'
import { parseStructuredJson } from '../../projection'
import { joinTaint } from './taint'
import {
  CLEAN_TAINT,
  isPlainObjectNode,
  MAX_NESTED_VALUE_DEPTH,
  NUMERIC_LITERAL_PATTERN,
  type ProgramValueNode,
  parseItemRef,
  parseStepRef,
  parseTemplateValue,
  type StepState,
  type TaintFlags,
  TEMPLATE_PLACEHOLDER_PATTERN
} from './types'

function collectValueStepRefs(
  value: ProgramValueNode,
  deps: Set<number>,
  treatAsPlainObject: boolean,
  depth: number
): void {
  if (depth > MAX_NESTED_VALUE_DEPTH || value === null || !(value instanceof Object)) return
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectValueStepRefs(entry, deps, false, depth + 1)
    }
    return
  }
  if (!treatAsPlainObject) {
    const stepRef = parseStepRef(value)
    if (stepRef !== null) {
      deps.add(stepRef.from_step - 1)
      return
    }
    if (parseItemRef(value) !== null) return
    const templateVal = parseTemplateValue(value)
    if (templateVal !== null) {
      if (templateVal.refs !== undefined) {
        for (const ref of Object.values(templateVal.refs)) {
          if ('from_step' in ref) deps.add(ref.from_step - 1)
        }
      }
      return
    }
  }
  if (isPlainObjectNode(value)) {
    for (const child of Object.values(value)) {
      collectValueStepRefs(child, deps, false, depth + 1)
    }
  }
}

function collectDataInputStepDependencies(step: ToolProgramStep): Set<number> {
  const deps = new Set<number>()
  if (step.for_each !== undefined) deps.add(step.for_each.from_step - 1)
  for (const [argName, value] of Object.entries(step.input)) {
    const treatAsPlainObject = step.tool === 'CallMcpTool' && argName === 'arguments'
    collectValueStepRefs(value, deps, treatAsPlainObject, 0)
  }
  return deps
}

function collectStepDependencies(step: ToolProgramStep): Set<number> {
  const deps = collectDataInputStepDependencies(step)
  if (step.when !== undefined) deps.add(step.when.from_step - 1)
  return deps
}

function computeStepInputTaint(
  step: ToolProgramStep,
  stepStates: readonly (StepState | undefined)[]
): TaintFlags {
  let taint = CLEAN_TAINT
  // Include both data dependencies (`from_step`, `for_each`, template refs) and
  // control-flow dependencies (`when`) to close implicit-flow taint laundering.
  const deps = collectStepDependencies(step)
  for (const depIndex of deps) {
    const depState = stepStates[depIndex]
    if (depState !== undefined) {
      taint = joinTaint(taint, depState.taint)
    }
  }
  return taint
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

function resolveValueNode(
  value: ProgramValueNode,
  stepNumber: number,
  argName: string,
  stepStates: readonly (StepState | undefined)[],
  treatAsPlainObject: boolean,
  depth: number,
  currentItem?: string
): JsonValue {
  if (depth > MAX_NESTED_VALUE_DEPTH) {
    throw new Error(
      `Step ${stepNumber} argument "${argName}" exceeded maximum nesting depth of ${MAX_NESTED_VALUE_DEPTH}.`
    )
  }
  if (value === null || !(value instanceof Object)) {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((entry, idx) =>
      resolveValueNode(
        entry,
        stepNumber,
        `${argName}[${idx}]`,
        stepStates,
        false,
        depth + 1,
        currentItem
      )
    )
  }
  if (!treatAsPlainObject) {
    const stepRef = parseStepRef(value)
    if (stepRef !== null) {
      const output = requireSucceededStepOutput(
        stepStates,
        stepRef.from_step,
        stepNumber,
        `argument "${argName}"`
      )
      return coerceScalarValue(output, stepRef.as, stepNumber, argName, `step ${stepRef.from_step}`)
    }
    const itemRef = parseItemRef(value)
    if (itemRef !== null) {
      if (currentItem === undefined) {
        throw new Error(`Step ${stepNumber} argument "${argName}" requires a for_each item.`)
      }
      return coerceScalarValue(currentItem, itemRef.as, stepNumber, argName, 'for_each item')
    }
    const templateVal = parseTemplateValue(value)
    if (templateVal !== null) {
      const expanded = templateVal.template.replace(
        TEMPLATE_PLACEHOLDER_PATTERN,
        (_full, key: string) => {
          const explicitRef =
            templateVal.refs !== undefined && Object.hasOwn(templateVal.refs, key)
              ? templateVal.refs[key]
              : undefined
          if (explicitRef !== undefined) {
            if ('from_step' in explicitRef) {
              return requireSucceededStepOutput(
                stepStates,
                explicitRef.from_step,
                stepNumber,
                `argument "${argName}" template ref "${key}"`
              )
            }
            if (currentItem === undefined) {
              throw new Error(`Step ${stepNumber} argument "${argName}" requires a for_each item.`)
            }
            return currentItem
          }
          if (key === 'item' && currentItem !== undefined) return currentItem
          throw new Error(
            `Step ${stepNumber} argument "${argName}" template references unknown placeholder "\${${key}}".`
          )
        }
      )
      if (expanded.length > MAX_ARGUMENT_CHARS) {
        throw new Error(
          `Step ${stepNumber} argument "${argName}" template expanded beyond ${MAX_ARGUMENT_CHARS} characters. Narrow the referenced step output.`
        )
      }
      return expanded
    }
  }
  const resolvedObject: JsonObject = {}
  if (isPlainObjectNode(value)) {
    for (const [childKey, childValue] of Object.entries(value)) {
      resolvedObject[childKey] = resolveValueNode(
        childValue,
        stepNumber,
        `${argName}.${childKey}`,
        stepStates,
        false,
        depth + 1,
        currentItem
      )
    }
  }
  return resolvedObject
}

function resolveStepInput(
  step: ToolProgramStep,
  stepNumber: number,
  stepStates: readonly (StepState | undefined)[],
  currentItem?: string
): ToolInput {
  const resolved: ToolInput = {}
  for (const [name, value] of Object.entries(step.input)) {
    const treatAsPlainObject = step.tool === 'CallMcpTool' && name === 'arguments'
    resolved[name] = resolveValueNode(
      value,
      stepNumber,
      name,
      stepStates,
      treatAsPlainObject,
      0,
      currentItem
    )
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

export {
  collectStepDependencies,
  computeStepInputTaint,
  evaluateWhenCondition,
  extractForEachItems,
  resolveStepInput
}
