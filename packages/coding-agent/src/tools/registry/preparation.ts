import type { ToolCall, ToolErrorKind, ToolOutputDelta } from '@mico/agent-core'
import {
  type AuthorizationDecisionKind,
  authorizeTool,
  buildToolApprovalRequest,
  type ClassifierVerdictCache,
  matchToolPolicy,
  resolveApprovalMode,
  resolveToolTarget,
  reviewToolPermission,
  type ToolApprovalRequest,
  ToolClassifierBlockedError,
  ToolPermissionDeniedError,
  type ToolPermissionOptions,
  validateModifiedToolOperation
} from '../../governance/authorization'
import type { ToolExecutionGrant, ToolInput, ToolOperation } from '../../ports/tool-contract'
import type { WorkspacePath } from '../../governance/path-policy'
import {
  type RegisteredAgentTool,
  type ToolExecutionContext,
  ToolExecutionFailureError,
  type ToolOutputFragment,
  ToolValidationError
} from '../contract/contract'
import {
  jsonValuesEqual,
  type ResolvedBeforeToolCall,
  resolveBeforeToolCall,
  snapshotToolCall,
  type ToolHookOptions
} from './interceptors'

class ToolInterceptorBlockedError extends Error {
  readonly errorKind: ToolErrorKind = 'blocked'

  constructor(message: string) {
    super(message)
    this.name = 'ToolInterceptorBlockedError'
  }
}

function deriveExecutionGrant(
  operation: ToolOperation,
  options: ToolPermissionOptions
): ToolExecutionGrant | undefined {
  if (operation.kind !== 'command') return undefined
  if (operation.intent === 'read_only' && operation.gitInspection) {
    return { gitInspection: operation.gitInspection }
  }
  if (
    (operation.gitWriteScope === 'metadata' || operation.gitWriteScope === 'config') &&
    options.sandboxPosture?.mode !== 'read-only'
  ) {
    return { gitWriteAccess: operation.gitWriteScope }
  }
  return undefined
}

type PreparedToolCallHandle = Awaited<ReturnType<RegisteredAgentTool['prepare']>>

type ToolRegistryPreflightResult =
  | {
      readonly status: 'allow'
      readonly snapshot: ToolCall
      readonly operation: ToolOperation
      readonly prepared: PreparedToolCallHandle
      readonly decision: AuthorizationDecisionKind
    }
  | {
      readonly status: 'block'
      readonly snapshot: ToolCall
      readonly reason: string
      readonly errorKind: ToolErrorKind
    }
  | {
      readonly status: 'needs_approval'
      readonly snapshot: ToolCall
      readonly operation: ToolOperation
      readonly prepared: PreparedToolCallHandle
      readonly request: ToolApprovalRequest
      readonly reason: string
    }

const MAX_PREFLIGHT_APPROVAL_ENTRIES = 64
const PREFLIGHT_APPROVAL_TTL_MS = 30_000

type PreflightApprovedEntry = {
  readonly toolName: string
  readonly snapshotInput: ToolInput
  readonly interceptorAskReason: string | undefined
  readonly deniedReadPaths: readonly string[] | undefined
  readonly prepared: PreparedToolCallHandle
  readonly target: WorkspacePath | undefined
  readonly createdAtPerf: number
}

// A UTF-16 slice may encode to up to four bytes per code unit. Keep each IPC
// fragment safely below the shared 64 KiB payload ceiling while preserving all
// output from tools whose previews are larger than one renderer update.
const MAX_OUTPUT_DELTA_CHARS = 16 * 1024

function classifyError(error: Error | undefined, fallback: ToolErrorKind): ToolErrorKind {
  if (error instanceof ToolValidationError) return error.errorKind
  if (error instanceof ToolPermissionDeniedError) return error.errorKind
  if (error instanceof ToolClassifierBlockedError) return error.errorKind
  if (error instanceof ToolInterceptorBlockedError) return error.errorKind
  if (error instanceof ToolExecutionFailureError) return error.errorKind
  return fallback
}

type BlockedCall = Extract<ToolRegistryPreflightResult, { status: 'block' }>
type ToolPreparation =
  | BlockedCall
  | {
      readonly status: 'ready'
      readonly snapshot: ToolCall
      readonly prepared: PreparedToolCallHandle
      readonly executionContext: ToolExecutionContext
      readonly executionGrant?: ToolExecutionGrant
    }

type ReviewedCall = {
  readonly status: 'reviewed'
  readonly snapshot: ToolCall
  readonly tool: RegisteredAgentTool
  readonly interceptorAskReason?: string
  readonly prepared: PreparedToolCallHandle
  readonly target?: WorkspacePath
}

type PreparationScope = {
  readonly tools: ReadonlyMap<string, RegisteredAgentTool>
  readonly cwd: string
  readonly options: ToolPermissionOptions & ToolHookOptions
  readonly classifierDenials: Map<string, string>
  readonly classifierVerdicts: ClassifierVerdictCache
}

function block(snapshot: ToolCall, reason: string, errorKind: ToolErrorKind): BlockedCall {
  return { status: 'block', snapshot, reason, errorKind }
}

/** Preflight and dispatch share validation, but only dispatch can grant execution. */
class ToolCallPreparer {
  readonly #scope: PreparationScope
  readonly #preflightApprovals = new Map<string, PreflightApprovedEntry>()

  constructor(scope: PreparationScope) {
    this.#scope = scope
  }

  private recordPreflightApproval(toolCallId: string, entry: PreflightApprovedEntry): void {
    if (this.#preflightApprovals.has(toolCallId)) {
      this.#preflightApprovals.delete(toolCallId)
    } else if (this.#preflightApprovals.size >= MAX_PREFLIGHT_APPROVAL_ENTRIES) {
      const oldest = this.#preflightApprovals.keys().next().value
      if (oldest !== undefined) {
        this.#preflightApprovals.delete(oldest)
      }
    }
    this.#preflightApprovals.set(toolCallId, entry)
  }

  private consumePreflightApproval(
    { toolCallId, toolName, input }: ToolCall,
    interceptorAskReason: string | undefined
  ): PreflightApprovedEntry | undefined {
    const entry = this.#preflightApprovals.get(toolCallId)
    if (!entry) return undefined
    this.#preflightApprovals.delete(toolCallId)
    if (performance.now() - entry.createdAtPerf > PREFLIGHT_APPROVAL_TTL_MS) {
      return undefined
    }
    if (entry.interceptorAskReason !== interceptorAskReason) {
      return undefined
    }
    if (entry.deniedReadPaths !== this.#scope.options.deniedReadPaths) {
      return undefined
    }
    if (entry.toolName !== toolName || !jsonValuesEqual(input, entry.snapshotInput)) {
      return undefined
    }
    return entry
  }

  private async review(
    call: ToolCall,
    context: ToolExecutionContext,
    dispatch?: { before?: ResolvedBeforeToolCall; approvedInput?: ToolInput }
  ): Promise<ReviewedCall | BlockedCall> {
    const { tools, cwd, options } = this.#scope
    const tool = tools.get(call.toolName)
    if (!tool) return block(call, `Tool "${call.toolName}" is unavailable.`, 'not_found')

    // Both scheduled and direct decisions come from resolveBeforeToolCall, which
    // freezes rewritten input and rejects changes to routing selectors.
    const before =
      dispatch?.before ?? (await resolveBeforeToolCall(call, cwd, context.signal, options))
    if (before.kind === 'block') return block(call, before.reason, 'blocked')
    const snapshot = before.kind === 'modify' ? { ...call, input: before.input } : call
    const interceptorAskReason =
      before.kind === 'ask'
        ? before.reason
        : before.kind === 'modify'
          ? before.askReason
          : undefined
    if (
      dispatch?.approvedInput !== undefined &&
      !jsonValuesEqual(snapshot.input, dispatch.approvedInput)
    ) {
      return block(
        snapshot,
        'The tool input changed after approval. The operation was not executed.',
        'blocked'
      )
    }

    try {
      const cached =
        dispatch && dispatch.approvedInput === undefined
          ? this.consumePreflightApproval(snapshot, interceptorAskReason)
          : undefined
      const prepared = cached?.prepared ?? (await tool.prepare(snapshot.input, context))
      return {
        status: 'reviewed',
        snapshot,
        tool,
        interceptorAskReason,
        prepared,
        target: cached?.target
      }
    } catch (error) {
      if (context.signal.aborted) throw error
      const cause = error instanceof Error ? error : undefined
      return block(
        snapshot,
        cause?.message ?? 'Tool validation failed.',
        classifyError(cause, 'validation')
      )
    }
  }

  async preflight(call: ToolCall, signal: AbortSignal): Promise<ToolRegistryPreflightResult> {
    signal.throwIfAborted()
    const reviewed = await this.review(snapshotToolCall(call), {
      toolCallId: call.toolCallId,
      cwd: this.#scope.cwd,
      deniedReadPaths: this.#scope.options.deniedReadPaths,
      signal
    })
    if (reviewed.status === 'block') return reviewed
    const { snapshot, prepared, interceptorAskReason } = reviewed
    const { operation } = prepared
    let target: WorkspacePath | undefined
    try {
      target = await resolveToolTarget(this.#scope.cwd, operation, this.#scope.options)
    } catch (error) {
      if (signal.aborted) throw error
      return {
        status: 'block',
        snapshot,
        reason:
          error instanceof Error ? error.message : `Blocked target path in ${snapshot.toolName}.`,
        errorKind: 'denied'
      }
    }

    const match = await matchToolPolicy(
      snapshot,
      this.#scope.cwd,
      operation,
      target,
      this.#scope.options,
      interceptorAskReason
    )
    if (match.kind === 'block') {
      return { status: 'block', snapshot, reason: match.reason, errorKind: 'denied' }
    }

    const cacheAllowedPreflight = (): void => {
      this.recordPreflightApproval(call.toolCallId, {
        toolName: snapshot.toolName,
        snapshotInput: snapshot.input,
        interceptorAskReason,
        deniedReadPaths: this.#scope.options.deniedReadPaths,
        prepared,
        target,
        createdAtPerf: performance.now()
      })
    }

    if (match.kind === 'allow') {
      cacheAllowedPreflight()
      return {
        status: 'allow',
        snapshot,
        operation,
        prepared,
        decision: match.authorization.decision
      }
    }

    const effectiveApprovalMode = resolveApprovalMode(this.#scope.options)
    let review
    try {
      review = await reviewToolPermission({
        call: snapshot,
        cwd: this.#scope.cwd,
        signal,
        operation,
        target,
        // A preview is not an execution decision. Only dispatch writes an audit record.
        options: { ...this.#scope.options, onAuthorizationDecision: undefined },
        hookAskReason: interceptorAskReason,
        fallbackClassifierDenials: this.#scope.classifierDenials,
        fallbackClassifierVerdicts: this.#scope.classifierVerdicts
      })
    } catch (error) {
      if (signal.aborted) throw error
      if (
        !(error instanceof ToolClassifierBlockedError || error instanceof ToolPermissionDeniedError)
      ) {
        throw error
      }
      return { status: 'block', snapshot, reason: error.message, errorKind: error.errorKind }
    }
    if (review.kind === 'approved') {
      cacheAllowedPreflight()
      return { status: 'allow', snapshot, operation, prepared, decision: 'auto_approved' }
    }
    const { reason, classifierVerdict } = review

    if (effectiveApprovalMode === 'dont-ask') {
      return {
        status: 'block',
        snapshot,
        reason: `Permission required for ${snapshot.toolName}. Approval mode is dont-ask; the operation was not executed.`,
        errorKind: 'denied'
      }
    }

    const request = buildToolApprovalRequest({
      call: snapshot,
      cwd: this.#scope.cwd,
      operation,
      target,
      options: this.#scope.options,
      reason,
      classifierVerdict,
      canReuse: match.canReuse
    })

    return {
      status: 'needs_approval',
      snapshot,
      operation,
      prepared,
      request,
      reason: request.reason
    }
  }

  async prepare(
    call: ToolCall,
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    preResolvedBefore?: ResolvedBeforeToolCall,
    permissionOptions: ToolPermissionOptions = this.#scope.options,
    approvedInput?: ToolInput
  ): Promise<ToolPreparation> {
    const prepareContext = {
      toolCallId: call.toolCallId,
      cwd: this.#scope.cwd,
      deniedReadPaths: this.#scope.options.deniedReadPaths,
      approvalWait: {
        pauseTimer: permissionOptions.pauseTimer,
        onApprovalWaitChange: permissionOptions.onApprovalWaitChange
      },
      signal,
      onOutputDelta: ({ stream, delta, nestedCall }: ToolOutputFragment) => {
        if (!onOutputDelta || (!delta && !nestedCall)) return
        let offset = 0
        do {
          const output: ToolOutputDelta = {
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            stream,
            delta: delta.slice(offset, offset + MAX_OUTPUT_DELTA_CHARS)
          }
          if (nestedCall) {
            output.parentToolCallId = call.toolCallId
            output.nestedCall = nestedCall
          }
          onOutputDelta(output)
          offset += MAX_OUTPUT_DELTA_CHARS
        } while (offset < delta.length)
      }
    }

    const reviewed = await this.review(call, prepareContext, {
      before: preResolvedBefore,
      approvedInput
    })
    if (reviewed.status === 'block') return reviewed
    const { target, tool, interceptorAskReason } = reviewed
    let { snapshot, prepared } = reviewed
    try {
      if (target !== undefined) {
        try {
          await target.revalidate()
        } catch (error) {
          throw new ToolPermissionDeniedError(
            error instanceof Error
              ? error.message
              : 'The file target changed between preflight and execution.'
          )
        }
      }
      const auth = await authorizeTool(
        snapshot,
        this.#scope.cwd,
        signal,
        prepared.operation,
        permissionOptions,
        interceptorAskReason,
        this.#scope.classifierDenials,
        undefined,
        this.#scope.classifierVerdicts,
        target
      )
      signal.throwIfAborted()
      if (auth.modifiedInput !== undefined) {
        const modifiedSnapshot = snapshotToolCall({ ...snapshot, input: auth.modifiedInput })
        const reBeforeDecision = await resolveBeforeToolCall(
          modifiedSnapshot,
          this.#scope.cwd,
          signal,
          this.#scope.options
        )
        signal.throwIfAborted()
        if (reBeforeDecision.kind === 'block') {
          throw new ToolInterceptorBlockedError(reBeforeDecision.reason)
        }
        if (reBeforeDecision.kind === 'modify') {
          throw new ToolInterceptorBlockedError(
            'Tool call blocked: beforeToolCall interceptor attempted a rewrite after user modification.'
          )
        }
        const rePrepared = await tool.prepare(modifiedSnapshot.input, prepareContext)
        await validateModifiedToolOperation(
          modifiedSnapshot,
          this.#scope.cwd,
          rePrepared.operation,
          permissionOptions
        )
        signal.throwIfAborted()
        snapshot = modifiedSnapshot
        prepared = rePrepared
      }
      return {
        status: 'ready',
        snapshot,
        prepared,
        executionContext: prepareContext,
        executionGrant: deriveExecutionGrant(prepared.operation, permissionOptions)
      }
    } catch (error) {
      if (signal.aborted) throw error
      const cause = error instanceof Error ? error : undefined
      return block(
        snapshot,
        cause?.message ?? 'Tool authorization failed.',
        classifyError(cause, 'execution')
      )
    }
  }
}

export {
  classifyError,
  ToolCallPreparer,
  ToolInterceptorBlockedError,
  type ToolPreparation,
  type PreparedToolCallHandle,
  type ToolRegistryPreflightResult
}
