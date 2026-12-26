import type { ToolProgramStep } from '@mico/protocol/schemas'

import type { ToolValidationFailure } from '../../contract'
import { validateProgramRegex } from '../../projection'
import { isReadOnlyIdempotentMcp } from './taint'
import {
  isPlainObjectNode,
  isStringValue,
  MAX_NESTED_VALUE_DEPTH,
  type ProgramValueNode,
  parseItemRef,
  parseStepRef,
  parseTemplateValue,
  TEMPLATE_PLACEHOLDER_PATTERN,
  type ToolProgramOptions
} from './types'

function validateStepValueNode(
  stepNumber: number,
  stepIndex: number,
  hasForEach: boolean,
  argName: string,
  value: ProgramValueNode,
  treatAsPlainObject: boolean,
  depth: number
): string | null {
  if (depth > MAX_NESTED_VALUE_DEPTH) {
    return `Step ${stepNumber} argument "${argName}" exceeds maximum nesting depth of ${MAX_NESTED_VALUE_DEPTH}.`
  }
  if (value === null || !(value instanceof Object)) return null
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const failure = validateStepValueNode(
        stepNumber,
        stepIndex,
        hasForEach,
        `${argName}[${i}]`,
        value[i],
        false,
        depth + 1
      )
      if (failure !== null) return failure
    }
    return null
  }
  if (!treatAsPlainObject) {
    const stepRef = parseStepRef(value)
    if (stepRef !== null) {
      if (stepRef.from_step > stepIndex) {
        return `Step ${stepNumber} argument "${argName}" must reference an earlier step. Step numbers start at 1.`
      }
      return null
    }
    const itemRef = parseItemRef(value)
    if (itemRef !== null) {
      if (!hasForEach) {
        return `Step ${stepNumber} argument "${argName}" uses an item reference, which requires for_each on this step.`
      }
      return null
    }
    const templateVal = parseTemplateValue(value)
    if (templateVal !== null) {
      if (templateVal.refs !== undefined) {
        for (const [refKey, ref] of Object.entries(templateVal.refs)) {
          if ('from_step' in ref && ref.from_step > stepIndex) {
            return `Step ${stepNumber} argument "${argName}" template ref "${refKey}" must reference an earlier step. Step numbers start at 1.`
          }
          if ('item' in ref && !hasForEach) {
            return `Step ${stepNumber} argument "${argName}" template ref "${refKey}" uses an item reference, which requires for_each on this step.`
          }
        }
      }
      for (const match of templateVal.template.matchAll(TEMPLATE_PLACEHOLDER_PATTERN)) {
        const key = match[1]
        const hasExplicitRef =
          templateVal.refs !== undefined && Object.hasOwn(templateVal.refs, key)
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
  }
  if (isPlainObjectNode(value)) {
    for (const [childKey, childValue] of Object.entries(value)) {
      const failure = validateStepValueNode(
        stepNumber,
        stepIndex,
        hasForEach,
        `${argName}.${childKey}`,
        childValue,
        false,
        depth + 1
      )
      if (failure !== null) return failure
    }
  }
  return null
}

function validateToolProgramInput(
  steps: readonly ToolProgramStep[],
  returnSteps: readonly number[] | undefined,
  options?: ToolProgramOptions
): ToolValidationFailure | null {
  // Check DAG dependencies, for_each/item bindings, read-only MCP gates, and select operators before requesting approval or reading files.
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
      const treatAsPlainObject = step.tool === 'CallMcpTool' && name === 'arguments'
      const failure = validateStepValueNode(
        stepNumber,
        index,
        step.for_each !== undefined,
        name,
        value,
        treatAsPlainObject,
        0
      )
      if (failure !== null) return { message: failure }
    }
    if (step.tool === 'CallMcpTool') {
      if (options?.classifyMcpTool === undefined) {
        return {
          message: `Step ${stepNumber} CallMcpTool is disallowed because no read-only MCP tool classifier is configured. Only verified read-only, idempotent MCP tools are allowed in RunToolProgram.`
        }
      }
      const rawServerId = step.input.serverId
      const rawToolName = step.input.tool
      if (rawServerId === undefined || rawToolName === undefined) {
        return {
          message: `Step ${stepNumber} CallMcpTool requires both "serverId" and "tool" arguments.`
        }
      }
      if (isStringValue(rawServerId) && isStringValue(rawToolName)) {
        const classification = options.classifyMcpTool(rawServerId, rawToolName)
        if (classification === undefined) {
          return {
            message: `Step ${stepNumber} CallMcpTool targets unknown MCP tool "${rawToolName}" on server "${rawServerId}". Only verified read-only, idempotent MCP tools are allowed in RunToolProgram.`
          }
        }
        if (!isReadOnlyIdempotentMcp(classification)) {
          return {
            message: `Step ${stepNumber} CallMcpTool targets "${rawToolName}" which is not read-only and idempotent (readOnly=${String(classification.readOnly)}, idempotent=${String(classification.idempotent)}). Only verified read-only, idempotent MCP tools are allowed in RunToolProgram.`
          }
        }
      }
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
  if (returnSteps !== undefined) {
    for (const ref of returnSteps) {
      if (ref < 1 || ref > steps.length) {
        return {
          message: `return_steps entry ${ref} is out of range for a ${steps.length}-step program.`
        }
      }
    }
  }
  return null
}

export { validateToolProgramInput }
