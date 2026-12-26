import { createHash } from 'node:crypto'

import type { ToolCall } from '@mico/agent-core'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type { ApprovalMode, PermissionSessionRule } from '@mico/protocol'

import type { ToolInput, ToolOperation } from '../../ports/tool-contract'
import { resolveEffectiveBashSandbox } from './permission-policy'
import type {
  AuthorizationAuditRecord,
  AuthorizationDecisionKind,
  ToolApprovalOutcome,
  ToolPermissionOptions
} from './types'

function canonicalizeJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalizeJson).join(',')}]`
  if (Object.prototype.toString.call(value) === '[object Object]') {
    // SAFETY: JsonValue permits plain objects only through JsonObject.
    const object = value as JsonObject
    return `{${Object.entries(object)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalizeJson(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function computeToolInputSha256(input: ToolInput): string {
  return createHash('sha256').update(canonicalizeJson(input)).digest('hex')
}

function isApprovalGranted(outcome: ToolApprovalOutcome): boolean {
  if (outcome === true) return true
  if (outcome === false) return false
  return outcome.approved
}

function emitAuthorizationDecision(
  options: ToolPermissionOptions,
  record: AuthorizationAuditRecord
): void {
  options.onAuthorizationDecision?.(record)
}

function buildAuditRecord(
  call: ToolCall,
  operation: ToolOperation,
  options: ToolPermissionOptions,
  input: {
    decision: AuthorizationDecisionKind
    reason: string
    argsSha256?: string
    approvalMode?: ApprovalMode
    grantId?: string
    ruleScope?: PermissionSessionRule
    modifiedArgsSha256?: string
    feedback?: string
  }
): AuthorizationAuditRecord {
  const record: AuthorizationAuditRecord = {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    argsSha256: input.argsSha256 ?? computeToolInputSha256(call.input),
    decision: input.decision,
    reason: input.reason
  }
  if (operation.kind === 'command') {
    if (operation.intent !== undefined) record.intent = operation.intent
    const effectiveSandbox = resolveEffectiveBashSandbox(options)
    if (effectiveSandbox !== undefined) record.sandboxMode = effectiveSandbox
  }
  const effectiveApprovalMode = input.approvalMode ?? options.approvalMode
  if (effectiveApprovalMode !== undefined) {
    record.approvalMode = effectiveApprovalMode
  }
  if (input.grantId !== undefined) {
    record.grantId = input.grantId
  }
  if (input.ruleScope !== undefined) {
    record.ruleScope = input.ruleScope
  }
  if (input.modifiedArgsSha256 !== undefined) {
    record.modifiedArgsSha256 = input.modifiedArgsSha256
  }
  if (input.feedback !== undefined) {
    record.feedback = input.feedback
  }
  return record
}

export {
  buildAuditRecord,
  canonicalizeJson,
  computeToolInputSha256,
  emitAuthorizationDecision,
  isApprovalGranted
}
