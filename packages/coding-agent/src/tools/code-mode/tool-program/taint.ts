import type { ProgramTaintLabel, ToolProgramStep } from '@mico/protocol/schemas'

import type { ToolInput } from '../../contract'
import {
  isStringValue,
  type McpToolClassification,
  ProgramPolicyError,
  type TaintFlags,
  type ToolProgramOptions
} from './types'

function joinTaint(left: TaintFlags, right: TaintFlags): TaintFlags {
  return {
    hasPrivate: left.hasPrivate || right.hasPrivate,
    hasUntrusted: left.hasUntrusted || right.hasUntrusted
  }
}

function toProgramTaintLabel(flags: TaintFlags): ProgramTaintLabel {
  if (flags.hasUntrusted) return 'untrusted_external'
  if (flags.hasPrivate) return 'private_local'
  return 'clean'
}

function isReadOnlyIdempotentMcp(classification: McpToolClassification): boolean {
  return classification.readOnly === true && classification.idempotent === true
}

function computeToolOutputTaint(
  tool: ToolProgramStep['tool'],
  inputTaint: TaintFlags,
  mcpClassification?: McpToolClassification
): TaintFlags {
  if (tool === 'Read' || tool === 'Grep' || tool === 'SearchMemory' || tool === 'ReadToolResult') {
    return { hasPrivate: true, hasUntrusted: inputTaint.hasUntrusted }
  }
  if (tool === 'CallMcpTool') {
    if (mcpClassification?.openWorld === false) {
      return { hasPrivate: true, hasUntrusted: inputTaint.hasUntrusted }
    }
    return { hasPrivate: inputTaint.hasPrivate, hasUntrusted: true }
  }
  return inputTaint
}

function assertMcpStepAllowedAndCheckIfc(
  stepNumber: number,
  resolvedInput: ToolInput,
  inputTaint: TaintFlags,
  programHasPrivateDataRead: boolean,
  programHasObservedUntrusted: boolean,
  classifyMcpTool: ToolProgramOptions['classifyMcpTool']
): McpToolClassification {
  if (classifyMcpTool === undefined) {
    throw new ProgramPolicyError(
      `Step ${stepNumber} CallMcpTool is disallowed because no read-only MCP tool classifier is configured.`
    )
  }
  const serverId = resolvedInput.serverId
  const toolName = resolvedInput.tool
  if (!isStringValue(serverId) || !isStringValue(toolName)) {
    throw new ProgramPolicyError(
      `Step ${stepNumber} CallMcpTool requires string "serverId" and "tool" arguments.`
    )
  }
  const classification = classifyMcpTool(serverId, toolName)
  if (classification === undefined) {
    throw new ProgramPolicyError(
      `Step ${stepNumber} CallMcpTool targets unknown MCP tool "${toolName}" on server "${serverId}". Only verified read-only, idempotent MCP tools are allowed in RunToolProgram.`
    )
  }
  if (!isReadOnlyIdempotentMcp(classification)) {
    throw new ProgramPolicyError(
      `Step ${stepNumber} CallMcpTool targets "${toolName}" which is not read-only and idempotent (readOnly=${String(classification.readOnly)}, idempotent=${String(classification.idempotent)}). Only verified read-only, idempotent MCP tools are allowed in RunToolProgram.`
    )
  }
  const isOpenWorld = classification.openWorld !== false
  if (
    isOpenWorld &&
    (inputTaint.hasUntrusted ||
      (inputTaint.hasPrivate && programHasObservedUntrusted) ||
      (programHasPrivateDataRead && programHasObservedUntrusted))
  ) {
    const reason = inputTaint.hasUntrusted
      ? 'resolved arguments or control-flow guards carry untrusted external taint'
      : inputTaint.hasPrivate
        ? 'resolved arguments or control-flow guards carry private local data after untrusted external data was observed'
        : 'this session has both read private local data and ingested untrusted external data'
    throw new ProgramPolicyError(
      `IFC taint block: Step ${stepNumber} CallMcpTool "${toolName}" targets an open-world MCP tool while ${reason} (Lethal Trifecta exfiltration prevention).`
    )
  }
  return classification
}

export {
  assertMcpStepAllowedAndCheckIfc,
  computeToolOutputTaint,
  isReadOnlyIdempotentMcp,
  joinTaint,
  toProgramTaintLabel
}
