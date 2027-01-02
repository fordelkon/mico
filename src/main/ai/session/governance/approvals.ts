import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

import {
  classifyBashCommandIntent,
  isProtectedRelativePath,
  suggestSessionRule,
  type ToolApprovalRequest
} from '@mico/coding-agent'
import type {
  ApprovalGrantRequest,
  PermissionResponse,
  SuggestedApprovalGrant,
  ToolPermissionData
} from '@mico/protocol'
import {
  SuggestedApprovalGrantSchema,
  SuggestedSessionRuleSchema,
  ToolPermissionDataSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'
import type { DurableApprovalStore } from './durable-approvals'

type PermissionSessionRule = NonNullable<PermissionResponse['sessionRule']>
type SuggestedSessionRule = NonNullable<ToolPermissionData['suggestedSessionRule']>
type ApprovalToolInput = ToolPermissionData['input']

type ToolApprovalDecision =
  | {
      approved: true
      sessionRule?: PermissionSessionRule
      grant?: ApprovalGrantRequest
      modifiedInput?: ApprovalToolInput
    }
  | {
      approved: false
      feedback?: string
    }

type ToolApprovalOutcome = boolean | ToolApprovalDecision

type PendingApprovalRequest = ToolApprovalRequest & {
  ownerId: string
  sessionId: string
  requestId: string
  runId?: string
}

type ToolApprovalsOptions = {
  durableStore?: DurableApprovalStore
}

type PendingPermission = {
  ownerId: string
  isDangerous: boolean
  suggestedSessionRule?: SuggestedSessionRule
  suggestedGrant?: SuggestedApprovalGrant
  allowEditInput: boolean
  settle: (state: 'approved' | 'denied' | 'cancelled', outcome?: ToolApprovalDecision) => void
}

const NonEmptyStringSchema = z.string().min(1)

function resolveRequestIntent(request: ToolApprovalRequest): ToolPermissionData['intent'] {
  if (request.intent !== undefined) return request.intent
  if (request.toolName !== 'Bash') return undefined
  const parsedCommand = NonEmptyStringSchema.safeParse(request.input.command)
  if (!parsedCommand.success) return undefined
  return classifyBashCommandIntent(parsedCommand.data).intent
}

function deriveSuggestedSessionRule(
  request: PendingApprovalRequest,
  intent: ToolPermissionData['intent']
): SuggestedSessionRule | undefined {
  if (intent === 'dangerous') return undefined
  if (request.suggestedSessionRule !== undefined) {
    return { ...request.suggestedSessionRule }
  }
  // A live run has already checked the resolved target and any mandatory approval hook.
  // The desktop has insufficient information to synthesize a withheld session grant.
  if (
    request.runId !== undefined ||
    request.approvalMode !== undefined ||
    request.sandboxMode !== undefined
  )
    return undefined

  if (request.mcp) {
    return suggestSessionRule(request, request.cwd, { kind: 'mcp', server: request.mcp })
  }

  if (request.toolName === 'Bash') {
    return suggestSessionRule(request, request.cwd, { kind: 'command', intent })
  }

  if (request.toolName === 'Write' || request.toolName === 'Edit') {
    const parsedPath = NonEmptyStringSchema.safeParse(request.input.file_path)
    if (!parsedPath.success) return undefined
    const workspaceRoot = resolve(request.cwd)
    const resolvedTarget = resolve(workspaceRoot, parsedPath.data)
    const relPath = relative(workspaceRoot, resolvedTarget)
    if (!relPath || relPath.startsWith('..') || isAbsolute(relPath)) return undefined
    if (isProtectedRelativePath(relPath)) return undefined
    const relDir = dirname(relPath).replaceAll('\\', '/')
    const normalizedDir = relDir === '' || relDir === '.' ? '.' : relDir
    if (normalizedDir !== '.' && isProtectedRelativePath(normalizedDir)) return undefined
    return {
      scope: 'file_dir',
      value: normalizedDir,
      label:
        normalizedDir === '.'
          ? 'Allow file edits in this workspace'
          : `Allow file edits in ${normalizedDir}/`
    }
  }

  return undefined
}

/** Pending approvals are process-local and optionally mirrored into DurableApprovalStore. */
class ToolApprovals {
  readonly #pending = new Map<string, PendingPermission>()
  readonly #durableStore?: DurableApprovalStore

  constructor(options: ToolApprovalsOptions = {}) {
    this.#durableStore = options.durableStore
  }

  readonly requestOutcome = (
    request: PendingApprovalRequest,
    signal: AbortSignal,
    emit: (data: ToolPermissionData) => void
  ): Promise<ToolApprovalOutcome> => {
    signal.throwIfAborted()
    const intent = resolveRequestIntent(request)
    // A long path or tool name can exceed the label budget. Keep the one-time decision available.
    const suggestedSessionRule = SuggestedSessionRuleSchema.safeParse(
      deriveSuggestedSessionRule(request, intent)
    ).data
    const suggestedGrant =
      intent === 'dangerous'
        ? undefined
        : SuggestedApprovalGrantSchema.safeParse(request.suggestedGrant).data
    const data: ToolPermissionData = {
      approvalId: randomUUID(),
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      input: structuredClone(request.input),
      cwd: request.cwd,
      reason: request.reason,
      state: 'pending'
    }
    if (request.mcp) data.mcp = { ...request.mcp }
    if (intent !== undefined) data.intent = intent
    if (suggestedSessionRule !== undefined) data.suggestedSessionRule = suggestedSessionRule
    if (suggestedGrant !== undefined) data.suggestedGrant = suggestedGrant
    if (request.sandboxMode !== undefined) data.sandboxMode = request.sandboxMode
    if (request.approvalMode !== undefined) data.approvalMode = request.approvalMode
    if (request.containment !== undefined) data.containment = { ...request.containment }
    if (request.sourceSubagent) data.sourceSubagent = { ...request.sourceSubagent }
    if (request.classifierVerdict !== undefined) {
      data.classifierVerdict = { ...request.classifierVerdict }
    }
    if (request.allowEditInput !== undefined) {
      data.allowEditInput = request.allowEditInput
    } else if (
      request.toolName === 'Bash' ||
      request.toolName === 'Write' ||
      request.toolName === 'Edit' ||
      request.mcp !== undefined
    ) {
      data.allowEditInput = true
    }

    if (!ToolPermissionDataSchema.safeParse(data).success)
      return Promise.reject(
        new Error('Could not display the requested tool approval. The operation was not executed.')
      )

    let durableApprovalId: string | undefined
    if (this.#durableStore) {
      try {
        const record = this.#durableStore.hibernatePending({
          approvalId: data.approvalId,
          sessionId: request.sessionId,
          runId: request.runId ?? null,
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          args: data.input,
          cwd: request.cwd,
          reason: request.reason,
          ownerId: request.ownerId
        })
        if (record.approvalId === data.approvalId && record.status === 'pending') {
          durableApprovalId = record.approvalId
        }
      } catch {
        // Best-effort durable mirror must not destabilize live window approval delivery.
      }
    }

    const cancelDurablePending = (reason?: string): void => {
      if (!durableApprovalId || !this.#durableStore) return
      try {
        const input: Parameters<DurableApprovalStore['decide']>[2] = reason
          ? { decision: 'cancelled', decisionPayload: { reason } }
          : { decision: 'cancelled' }
        this.#durableStore.decide(durableApprovalId, request.ownerId, input)
      } catch {
        // Best-effort cleanup on abort or emit failure.
      }
    }

    return new Promise((resolvePromise, reject) => {
      const abort = (): void => settle('cancelled')
      const settle = (
        state: 'approved' | 'denied' | 'cancelled',
        outcome?: ToolApprovalDecision
      ): void => {
        if (!this.#pending.delete(data.approvalId)) return
        signal.removeEventListener('abort', abort)

        if (state === 'approved' && durableApprovalId && this.#durableStore) {
          const decisionPayload: NonNullable<
            Parameters<DurableApprovalStore['decide']>[2]['decisionPayload']
          > =
            outcome?.approved && outcome.modifiedInput !== undefined
              ? { decision: 'modify_and_allow' }
              : outcome?.approved && outcome.grant !== undefined
                ? {
                    decision: 'allow_grant',
                    grant: {
                      scope: outcome.grant.scope,
                      matcherKind: outcome.grant.matcherKind,
                      matcherValue: outcome.grant.matcherValue
                    }
                  }
                : outcome?.approved && outcome.sessionRule !== undefined
                  ? {
                      decision: 'allow_session_rule',
                      sessionRule: {
                        scope: outcome.sessionRule.scope,
                        value: outcome.sessionRule.value
                      }
                    }
                  : { decision: 'allow' }
          let decided: ReturnType<DurableApprovalStore['decide']> | undefined
          try {
            decided = this.#durableStore.decide(durableApprovalId, request.ownerId, {
              decision: 'approved',
              decisionPayload
            })
          } catch {
            cancelDurablePending('decision_failed')
          }
          if (!decided?.ok) {
            try {
              emit({ ...data, state: 'cancelled' })
            } catch {
              // The failed authorization owns the outcome even if delivery also fails.
            }
            reject(
              new Error(
                decided?.code === 'expired' || decided?.approval?.status === 'expired'
                  ? 'This tool approval expired before it could be decided. The operation was not executed.'
                  : 'Could not confirm this tool approval. The operation was not executed.'
              )
            )
            return
          }
        }

        try {
          emit({ ...data, state })
        } catch {
          if (state === 'approved' && durableApprovalId && this.#durableStore) {
            try {
              this.#durableStore.cancelApproved(durableApprovalId, 'emit_failed')
            } catch {
              // Best-effort durable cancellation after delivery failure.
            }
          } else {
            cancelDurablePending('emit_failed')
          }
          reject(
            new Error('Could not deliver the approval decision. The operation was not executed.')
          )
          return
        }

        if (state === 'cancelled') {
          cancelDurablePending()
          reject(signal.reason)
          return
        }

        if (state === 'denied' && durableApprovalId && this.#durableStore) {
          try {
            const feedback = outcome?.approved === false ? outcome.feedback : undefined
            const input: Parameters<DurableApprovalStore['decide']>[2] = feedback
              ? { decision: 'rejected', decisionPayload: { feedback } }
              : { decision: 'rejected' }
            this.#durableStore.decide(durableApprovalId, request.ownerId, input)
          } catch {
            // Best-effort durable mirror on denial.
          }
        }

        resolvePromise(outcome ?? { approved: state === 'approved' })
      }
      this.#pending.set(data.approvalId, {
        ownerId: request.ownerId,
        isDangerous: intent === 'dangerous',
        suggestedSessionRule,
        suggestedGrant,
        allowEditInput: data.allowEditInput === true,
        settle
      })
      signal.addEventListener('abort', abort, { once: true })
      try {
        emit(data)
      } catch {
        this.#pending.delete(data.approvalId)
        signal.removeEventListener('abort', abort)
        cancelDurablePending('emit_failed')
        reject(new Error('Could not request tool approval. The operation was not executed.'))
        return
      }
      if (signal.aborted) abort()
    })
  }

  readonly request = (
    request: PendingApprovalRequest,
    signal: AbortSignal,
    emit: (data: ToolPermissionData) => void
  ): Promise<boolean> => {
    return this.requestOutcome(request, signal, emit).then((outcome) => {
      if (outcome === true) return true
      if (outcome === false) return false
      return outcome.approved
    })
  }

  respond(ownerId: string, response: PermissionResponse): void {
    const pending = this.#pending.get(response.approvalId)
    if (!pending || pending.ownerId !== ownerId)
      throw new Error(
        'This tool approval is not pending for this window. Return to the active conversation and review its current request.'
      )

    if (response.decision === 'allow') {
      pending.settle('approved', { approved: true })
      return
    }
    if (response.decision === 'allow_session_rule') {
      if (pending.isDangerous) {
        throw new Error('Session approval rules cannot be created for dangerous commands.')
      }
      if (!response.sessionRule) {
        throw new Error('A session rule is required when approving with allow_session_rule.')
      }
      if (
        pending.suggestedSessionRule?.scope !== response.sessionRule.scope ||
        pending.suggestedSessionRule.value !== response.sessionRule.value
      ) {
        throw new Error(
          'This session rule does not match the pending approval. Review the current request.'
        )
      }
      pending.settle('approved', {
        approved: true,
        sessionRule: { ...response.sessionRule }
      })
      return
    }
    if (response.decision === 'allow_grant') {
      if (pending.isDangerous) {
        throw new Error('Approval grants cannot be created for dangerous commands.')
      }
      if (!response.grant) {
        throw new Error('An approval grant is required when approving with allow_grant.')
      }
      if (!pending.suggestedGrant) {
        throw new Error('This approval does not allow creating a persistent grant.')
      }
      if (
        pending.suggestedGrant.matcherKind !== response.grant.matcherKind ||
        pending.suggestedGrant.matcherValue !== response.grant.matcherValue
      ) {
        throw new Error(
          'This approval grant does not match the pending approval. Review the current request.'
        )
      }
      if (
        pending.suggestedGrant.schemaDigest !== undefined &&
        response.grant.schemaDigest !== undefined &&
        response.grant.schemaDigest !== pending.suggestedGrant.schemaDigest
      ) {
        throw new Error(
          'This approval grant schema digest does not match the pending approval. Review the current request.'
        )
      }
      const grant: ApprovalGrantRequest = { ...response.grant }
      if (pending.suggestedGrant.schemaDigest !== undefined) {
        grant.schemaDigest = pending.suggestedGrant.schemaDigest
      }
      pending.settle('approved', {
        approved: true,
        grant
      })
      return
    }
    if (response.decision === 'modify_and_allow') {
      if (!pending.allowEditInput)
        throw new Error('This approval does not permit editing the tool input.')
      if (!response.modifiedInput) {
        throw new Error('Modified tool input is required when approving with modify_and_allow.')
      }
      pending.settle('approved', {
        approved: true,
        modifiedInput: structuredClone(response.modifiedInput)
      })
      return
    }

    const feedback = response.feedback?.trim() || undefined
    pending.settle('denied', feedback ? { approved: false, feedback } : { approved: false })
  }
}

export type {
  PendingApprovalRequest,
  ToolApprovalDecision,
  ToolApprovalOutcome,
  ToolApprovalsOptions
}
export { ToolApprovals }
