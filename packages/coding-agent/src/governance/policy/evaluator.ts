import { type ToolCall, toolRequestKey } from '@mico/agent-core'
import type { PermissionSessionRule } from '@mico/protocol'
import * as z from 'zod'

import type { ToolOperation } from '../../ports/tool-contract'
import { resolveWorkspacePath, type WorkspacePath } from '../../workspace/fs/path-policy'
import { classifyBashCommandIntent } from '../shell'
import {
  buildAuditRecord,
  computeToolInputSha256,
  emitAuthorizationDecision,
  isApprovalGranted
} from './approval-format'
import { evaluatePermissionClassifier } from './classifier-gate'
import { buildApprovalReason, canAutoApprove } from './permission-policy'
import { suggestSessionRule } from './session-rules'
import {
  type ToolApprovalDecision,
  type ToolApprovalOutcome,
  type ToolApprovalRequest,
  type ToolAuthorizationResult,
  ToolPermissionDeniedError,
  type ToolPermissionOptions
} from './types'

const NonEmptyStringSchema = z.string().min(1)

type TurnDenialCache = {
  readonly userDenied: Map<string, ToolApprovalOutcome>
  readonly classifierDenied: Map<string, string>
}

const TURN_DENIAL_CACHE_BY_APPROVER = new WeakMap<
  NonNullable<ToolPermissionOptions['requestApproval']>,
  TurnDenialCache
>()

/** One workspace tool set belongs to a single turn attempt, including its nested reads. */
function rememberDenials(
  request: ToolPermissionOptions['requestApproval']
): ToolPermissionOptions['requestApproval'] {
  if (!request) return undefined
  const cache: TurnDenialCache = {
    userDenied: new Map<string, ToolApprovalOutcome>(),
    classifierDenied: new Map<string, string>()
  }
  const wrapped: NonNullable<ToolPermissionOptions['requestApproval']> = async (call, signal) => {
    const key = toolRequestKey(call.toolName, call.input)
    const cached = cache.userDenied.get(key)
    if (cached !== undefined) return cached
    const outcome = await request(call, signal)
    if (!isApprovalGranted(outcome) && !signal.aborted) {
      cache.userDenied.set(key, outcome)
    }
    return outcome
  }
  TURN_DENIAL_CACHE_BY_APPROVER.set(wrapped, cache)
  return wrapped
}

/**
 * Re-validates a user-modified tool call after `tool.prepare()` parses the new input.
 * Fails closed when modified paths escape workspace, hit `deniedReadPaths`, or turn
 * into a blocked dangerous command.
 */
async function validateModifiedToolOperation(
  call: ToolCall,
  cwd: string,
  operation: ToolOperation,
  options: ToolPermissionOptions
): Promise<WorkspacePath | undefined> {
  const fileOperation =
    operation.kind === 'file-read' || operation.kind === 'file-write' ? operation : undefined
  const allowMissing = operation.kind === 'file-write' && operation.allowMissing
  let target: WorkspacePath | undefined
  if (fileOperation) {
    try {
      target = await resolveWorkspacePath(cwd, fileOperation.path, {
        allowMissing,
        deniedReadPaths: operation.kind === 'file-read' ? options.deniedReadPaths : undefined
      })
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : `Blocked modified target path in ${call.toolName}.`
      emitAuthorizationDecision(
        options,
        buildAuditRecord(call, operation, options, { decision: 'policy_blocked', reason })
      )
      throw new ToolPermissionDeniedError(reason)
    }
  }
  if (operation.kind === 'file-read' && target?.isDeniedRead) {
    const reason = `Blocked read of denied path in ${call.toolName}. The path is restricted by deniedReadPaths policy and the operation was not executed.`
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, { decision: 'policy_blocked', reason })
    )
    throw new ToolPermissionDeniedError(reason)
  }
  if (operation.kind === 'command') {
    const parsedCommand = NonEmptyStringSchema.safeParse(call.input.command)
    const reclassified = parsedCommand.success
      ? classifyBashCommandIntent(parsedCommand.data)
      : undefined
    const effectiveIntent = operation.intent ?? reclassified?.intent
    const effectiveNotice = operation.riskNotice ?? reclassified?.riskNotice
    if (effectiveIntent === 'dangerous' && options.blockDangerousCommands) {
      const notice = effectiveNotice ? ` Risk notice: ${effectiveNotice}` : ''
      const reason = `Blocked dangerous command in ${call.toolName}.${notice} The operation was not executed.`
      emitAuthorizationDecision(
        options,
        buildAuditRecord(
          call,
          { kind: 'command', intent: 'dangerous', riskNotice: effectiveNotice },
          options,
          { decision: 'policy_blocked', reason }
        )
      )
      throw new ToolPermissionDeniedError(reason)
    }
  }
  return target
}

async function authorizeTool(
  call: ToolCall,
  cwd: string,
  signal: AbortSignal,
  operation: ToolOperation,
  options: ToolPermissionOptions,
  hookAskReason?: string,
  fallbackClassifierDenials?: Map<string, string>
): Promise<ToolAuthorizationResult> {
  signal.throwIfAborted()
  const argsSha256 = computeToolInputSha256(call.input)
  const fileOperation =
    operation.kind === 'file-read' || operation.kind === 'file-write' ? operation : undefined
  const allowMissing = operation.kind === 'file-write' && operation.allowMissing
  let target: WorkspacePath | undefined
  if (fileOperation) {
    target = await resolveWorkspacePath(cwd, fileOperation.path, {
      allowMissing,
      deniedReadPaths: operation.kind === 'file-read' ? options.deniedReadPaths : undefined
    })
  }
  if (operation.kind === 'file-read' && target?.isDeniedRead) {
    const reason = `Blocked read of denied path in ${call.toolName}. The path is restricted by deniedReadPaths policy and the operation was not executed.`
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'policy_blocked',
        reason,
        argsSha256
      })
    )
    throw new ToolPermissionDeniedError(reason)
  }
  if (
    operation.kind === 'command' &&
    operation.intent === 'dangerous' &&
    options.blockDangerousCommands
  ) {
    const notice = operation.riskNotice ? ` Risk notice: ${operation.riskNotice}` : ''
    const reason = `Blocked dangerous command in ${call.toolName}.${notice} The operation was not executed.`
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'policy_blocked',
        reason,
        argsSha256
      })
    )
    throw new ToolPermissionDeniedError(reason)
  }
  if (canAutoApprove(operation, target, options, hookAskReason)) {
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'auto_approved',
        reason: `Auto-approved ${call.toolName} by active permission policy.`,
        argsSha256
      })
    )
    return { decision: 'auto_approved' }
  }
  if (hookAskReason === undefined && options.sessionRules) {
    const matchedRule = await options.sessionRules.matches(call, cwd, operation, target)
    if (matchedRule) {
      emitAuthorizationDecision(
        options,
        buildAuditRecord(call, operation, options, {
          decision: 'session_rule_approved',
          reason: `Approved ${call.toolName} via session rule (${matchedRule.scope}: ${matchedRule.value}).`,
          argsSha256,
          ruleScope: matchedRule
        })
      )
      return { decision: 'session_rule_approved', sessionRule: matchedRule }
    }
  }

  const baseReason = buildApprovalReason(operation, target, hookAskReason, options)
  const approverCache = options.requestApproval
    ? TURN_DENIAL_CACHE_BY_APPROVER.get(options.requestApproval)
    : undefined
  const classifierDenialCache = approverCache?.classifierDenied ?? fallbackClassifierDenials
  const requestKey = toolRequestKey(call.toolName, call.input)
  const alreadyUserDeniedThisTurn = approverCache?.userDenied.has(requestKey) ?? false

  const classifierOutcome = await evaluatePermissionClassifier({
    call,
    cwd,
    signal,
    operation,
    target,
    options,
    baseReason,
    argsSha256,
    requestKey,
    classifierDenialCache,
    alreadyUserDeniedThisTurn,
    hookAskReason
  })
  if (classifierOutcome.kind === 'approved') {
    return { decision: 'auto_approved' }
  }
  const { reason } = classifierOutcome

  if (!options.requestApproval) {
    const deniedReason = `Permission required for ${call.toolName}. No approval interface is available; the operation was not executed.`
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'policy_blocked',
        reason: deniedReason,
        argsSha256
      })
    )
    throw new ToolPermissionDeniedError(deniedReason)
  }

  const request: ToolApprovalRequest = {
    ...call,
    cwd,
    reason
  }
  if (operation.kind === 'mcp') request.mcp = operation.server
  if (operation.kind === 'command' && operation.intent !== undefined) {
    request.intent = operation.intent
  }
  const suggestedRule = suggestSessionRule(call, cwd, operation, target, hookAskReason)
  if (suggestedRule !== undefined) {
    request.suggestedSessionRule = suggestedRule
  }
  if (operation.kind === 'command' || operation.kind === 'file-write' || operation.kind === 'mcp') {
    request.allowEditInput = true
  }

  let outcome: ToolApprovalOutcome
  try {
    outcome = await options.requestApproval(request, signal)
  } catch (error) {
    if (signal.aborted) {
      emitAuthorizationDecision(
        options,
        buildAuditRecord(call, operation, options, {
          decision: 'approval_cancelled',
          reason: `Approval cancelled for ${call.toolName}.`,
          argsSha256
        })
      )
    }
    throw error
  }
  if (signal.aborted) {
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'approval_cancelled',
        reason: `Approval cancelled for ${call.toolName}.`,
        argsSha256
      })
    )
    signal.throwIfAborted()
  }

  const normalized: ToolApprovalDecision =
    outcome === true ? { approved: true } : outcome === false ? { approved: false } : outcome

  if (!normalized.approved) {
    const feedback = normalized.feedback?.trim() || undefined
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'user_denied',
        reason,
        argsSha256,
        feedback
      })
    )
    const feedbackClause = feedback ? ` User feedback: ${feedback}` : ''
    if (operation.kind === 'mcp') {
      // Keep the pre-dispatch decision and reply guidance within a 128-byte observation preview.
      throw new ToolPermissionDeniedError(
        `Permission denied. Not run. Do not retry. Reply exactly as the user or their chosen procedure specifies, else report denial.${feedbackClause}`
      )
    }
    throw new ToolPermissionDeniedError(
      `Permission denied by the user for ${call.toolName}.${feedbackClause} The operation was not executed. Do not repeat this operation during this turn.`
    )
  }

  if (normalized.modifiedInput !== undefined) {
    const modifiedArgsSha256 = computeToolInputSha256(normalized.modifiedInput)
    emitAuthorizationDecision(
      options,
      buildAuditRecord(call, operation, options, {
        decision: 'user_modified',
        reason,
        argsSha256,
        modifiedArgsSha256
      })
    )
    return { decision: 'user_modified', modifiedInput: normalized.modifiedInput }
  }

  try {
    await target?.revalidate()
  } catch (error) {
    throw new ToolPermissionDeniedError(
      error instanceof Error ? error.message : 'The file target changed while waiting for approval.'
    )
  }

  const grantedRule = normalized.sessionRule
  let registeredRule: PermissionSessionRule | undefined
  if (
    grantedRule &&
    hookAskReason === undefined &&
    !(operation.kind === 'command' && operation.intent === 'dangerous') &&
    !target?.isProtected &&
    !target?.isSensitiveCredential &&
    !target?.isDeniedRead
  ) {
    const added = await options.sessionRules?.addRule(cwd, grantedRule)
    if (added !== false) {
      registeredRule = grantedRule
    }
  }

  emitAuthorizationDecision(
    options,
    buildAuditRecord(call, operation, options, {
      decision: 'user_approved',
      reason,
      argsSha256,
      ruleScope: registeredRule
    })
  )
  return registeredRule
    ? { decision: 'user_approved', sessionRule: registeredRule }
    : { decision: 'user_approved' }
}

export { authorizeTool, rememberDenials, validateModifiedToolOperation }
