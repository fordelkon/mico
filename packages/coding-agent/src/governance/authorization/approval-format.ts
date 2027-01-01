import { createHash } from 'node:crypto'

import type { ToolCall } from '@mico/agent-core'
import { canonicalizeJson, type ApprovalMode, type PermissionSessionRule } from '@mico/protocol'

import type { ToolInput, ToolOperation } from '../../ports/tool-contract'
import { resolveEffectiveBashSandbox } from './permission-policy'
import type {
  AuthorizationAuditRecord,
  AuthorizationDecisionKind,
  ToolApprovalOutcome,
  ToolPermissionOptions
} from './types'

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

/** A plan's model input contains only a hash. Include the write scope in the human record. */
function describeWriteScope(operation: ToolOperation, reason: string): string {
  if (operation.kind !== 'file-write' || !operation.additionalTargets?.length) return reason
  const paths = [operation, ...operation.additionalTargets].map(({ path }) => JSON.stringify(path))
  return `${reason} Target files (${paths.length}): ${paths.join(', ')}.`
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
    reason: describeWriteScope(operation, input.reason)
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
  describeWriteScope,
  emitAuthorizationDecision,
  isApprovalGranted
}
