import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

import type { ChatProviderTool, ChatProviderToolResultPart, JsonValue } from '@mico/ai-providers'
import {
  toolRequestKey,
  type ToolCall,
  type ToolBatchRequest,
  type ToolErrorKind,
  type ToolExecution,
  type ToolExecutionCallbacks,
  type ToolExecutionTrace,
  type ToolOutputDelta
} from '@mico/agent-core'

import {
  type ApprovalGrantMatcherKind,
  type ApprovalMode,
  attenuateApprovalMode,
  attenuatePermissionMode,
  attenuateSandboxMode,
  fromLegacyPermissionMode,
  type PermissionMode,
  type SandboxContainmentStatus,
  type SandboxMode,
  toLegacyPermissionMode
} from '@mico/protocol'
import * as z from 'zod'
import {
  ToolExecutionFailureError,
  ToolValidationError,
  type RegisteredAgentTool,
  type ToolInput,
  type ToolOperation
} from './contract'
import { executeToolBatch } from './execution/batch'
import {
  applyAfterToolCall,
  HOOK_SELECTOR_FIELDS,
  preserveHookSelector,
  resolveBeforeToolCall,
  snapshotToolCall,
  type AfterToolCallContext,
  type AfterToolCallModification,
  type BeforeToolCallDecision,
  type ResolvedBeforeToolCall,
  type ToolHookOptions,
  type ToolInterceptors
} from './execution/interceptors'
import {
  authorizeTool,
  buildApprovalReason,
  canAutoApprove,
  canDelegateToClassifier,
  createAttenuatedSessionRules,
  createReadOnlyGrantView,
  normalizeBashPrefixGrantValue,
  rememberDenials,
  resolveApprovalMode,
  SessionApprovalRules,
  suggestApprovalGrant,
  suggestSessionRule,
  ToolClassifierBlockedError,
  ToolPermissionDeniedError,
  validateModifiedToolOperation,
  type AuthorizationDecisionKind,
  type PermissionClassificationRequest,
  type ToolApprovalOutcome,
  type ToolApprovalRequest,
  type ToolPermissionOptions
} from '../governance/policy'
import type { SandboxPosture } from '../governance/sandbox'
import { toCamelCaseMethodName } from '../governance/sandbox/code-mode/sdk-generator'
import { classifyBashCommandIntent, isDestructiveBashCommand } from '../governance/shell'
import type {
  CodeModePreApprovedDecision,
  CodeModeToolDescriptor,
  FindApprovalGrantPortInput
} from '../ports'
import { resolveWorkspacePath, type WorkspacePath } from '../workspace/fs/path-policy'

class ToolInterceptorBlockedError extends Error {
  readonly errorKind: ToolErrorKind = 'blocked'

  constructor(message: string) {
    super(message)
    this.name = 'ToolInterceptorBlockedError'
  }
}

type ToolPromptDescriptor = {
  readonly name: string
  readonly description: string
  readonly promptSnippet?: string
  readonly promptGuidelines?: readonly string[]
}

type MutableToolPromptDescriptor = {
  name: string
  description: string
  promptSnippet?: string
  promptGuidelines?: readonly string[]
}

type ToolRegistryOptions = ToolPermissionOptions &
  ToolHookOptions & {
    /**
     * Optional unwrapped approval callback preserved alongside a parent's `rememberDenials(...)`
     * wrapper so `createAttenuatedChild()` wraps each child worker with its own isolated denial cache.
     */
    childBaseRequestApproval?: ToolPermissionOptions['requestApproval']
  }

type AttenuatedChildRegistryOptions = {
  /** Optional per-worker working directory (e.g., an isolated git worktree). Defaults to parent's cwd. */
  readonly cwd?: string
  /** Requested child permission mode; monotonically attenuated against parent's permissionMode (never widened). */
  readonly permissionMode?: PermissionMode
  /** Requested child approval mode; monotonically attenuated against parent's approvalMode (never widened). */
  readonly approvalMode?: ApprovalMode
  /** Requested child sandbox mode; monotonically attenuated against parent's sandboxPosture.mode (never widened). */
  readonly sandboxMode?: SandboxMode
  /** Optional MCP gate restricting which inherited `mcp_tool` grants are visible to this child. */
  readonly mcpGate?: (serverId: string, toolName: string) => boolean
  /** Distinct worker identifier stamped onto approval requests and denial/rule isolation boundaries. */
  readonly workerId?: string
  /** Optional worker role name included in approval reason attribution. */
  readonly role?: string
  /** Parent toolCallId spawning this worker, combined with `workerId` to avoid parallel approval collisions. */
  readonly parentToolCallId?: string
  /** Additional child interceptors composed with parent interceptors so parent blocks/asks are never dropped. */
  readonly interceptors?: ToolInterceptors
  /** Optional child-scoped session approval rules; defaults to a read-only attenuated view over parent rules. */
  readonly sessionRules?: SessionApprovalRules
  /**
   * Optional replacement tool implementations applied ONLY to tool names already present in
   * the intersected `activeToolNames` set (preserving monotonic toolset attenuation, e.g.
   * swapping `Bash` to an offline worktree-sandboxed `BashOperations` backend).
   */
  readonly toolOverrides?: readonly RegisteredAgentTool[]
  /**
   * When true, fails closed on any call requiring interactive approval (drops `requestApproval`
   * for headless/background subagents and prevents nested children from re-enabling prompts).
   */
  readonly dontAsk?: boolean
  /**
   * When true, disables inherited permission auto-classification on this child registry and its
   * descendants. Monotonic narrowing: child registries may disable auto-classification, never widen it.
   */
  readonly disableAutoClassifier?: boolean
}

const DEFAULT_INTERCEPTOR_ASK_REASON = 'A beforeToolCall hook requires your approval.'

function combineAskReasons(first: string | undefined, second: string | undefined): string {
  const left = first?.trim() || undefined
  const right = second?.trim() || undefined
  if (left && right) {
    return left === right ? left : `${left} ${right}`
  }
  return left ?? right ?? DEFAULT_INTERCEPTOR_ASK_REASON
}

/**
 * Composes parent and child `ToolInterceptors` monotonically: parent `beforeToolCall` blocks
 * and asks can never be dropped or bypassed by child interceptors, and child `modify` rewrites
 * are re-validated against parent `beforeToolCall`.
 */
function composeRegistryInterceptors(
  parent: ToolInterceptors | undefined,
  child: ToolInterceptors | undefined
): ToolInterceptors | undefined {
  if (!parent && !child) return undefined
  if (!child) return parent
  if (!parent) return child

  const composed: ToolInterceptors = {}
  const parentBefore = parent.beforeToolCall
  const childBefore = child.beforeToolCall
  if (parentBefore && childBefore) {
    composed.beforeToolCall = async (context): Promise<BeforeToolCallDecision | undefined> => {
      let currentContext = context
      let modifiedInput: ToolInput | undefined
      let askReason: string | undefined

      const parentDecision = await parentBefore(currentContext)
      if (parentDecision && parentDecision.action !== 'allow') {
        if (parentDecision.action === 'block') {
          return parentDecision
        }
        if (parentDecision.action === 'ask') {
          askReason = combineAskReasons(parentDecision.reason, undefined)
        } else if (parentDecision.action === 'modify') {
          const selectorViolation = preserveHookSelector(context.input, parentDecision.input)
          if (selectorViolation !== null) {
            return { action: 'block', reason: selectorViolation }
          }
          modifiedInput = parentDecision.input
          currentContext = { ...currentContext, input: parentDecision.input }
          if (parentDecision.askReason !== undefined) {
            askReason = parentDecision.askReason
          }
        }
      }

      const childDecision = await childBefore(currentContext)
      if (childDecision && childDecision.action !== 'allow') {
        if (childDecision.action === 'block') {
          return childDecision
        }
        if (childDecision.action === 'ask') {
          const combinedAsk = combineAskReasons(askReason, childDecision.reason)
          if (modifiedInput !== undefined) {
            return { action: 'modify', input: modifiedInput, askReason: combinedAsk }
          }
          return { action: 'ask', reason: combinedAsk }
        }
        if (childDecision.action === 'modify') {
          const selectorViolation = preserveHookSelector(context.input, childDecision.input)
          if (selectorViolation !== null) {
            return { action: 'block', reason: selectorViolation }
          }
          const recheck = await parentBefore({ ...context, input: childDecision.input })
          if (recheck?.action === 'block') {
            return recheck
          }
          if (recheck?.action === 'modify') {
            return {
              action: 'block',
              reason:
                'Tool call blocked: conflicting beforeToolCall input rewrites between parent and child interceptors.'
            }
          }
          let combinedAsk = askReason
          if (recheck?.action === 'ask') {
            combinedAsk = combineAskReasons(combinedAsk, recheck.reason)
          }
          if (childDecision.askReason !== undefined) {
            combinedAsk = combineAskReasons(combinedAsk, childDecision.askReason)
          }
          if (combinedAsk !== undefined) {
            return { action: 'modify', input: childDecision.input, askReason: combinedAsk }
          }
          return { action: 'modify', input: childDecision.input }
        }
      }

      if (modifiedInput !== undefined) {
        if (askReason !== undefined) {
          return { action: 'modify', input: modifiedInput, askReason }
        }
        return { action: 'modify', input: modifiedInput }
      }
      if (askReason !== undefined) {
        return { action: 'ask', reason: askReason }
      }
      return { action: 'allow' }
    }
  } else if (parentBefore) {
    composed.beforeToolCall = parentBefore
  } else if (childBefore) {
    composed.beforeToolCall = childBefore
  }

  const parentAfter = parent.afterToolCall
  const childAfter = child.afterToolCall
  if (parentAfter && childAfter) {
    composed.afterToolCall = async (context) => {
      let output = context.output
      let details = context.details
      let isError = context.isError
      let errorKind = context.errorKind
      let modified = false

      const parentPatch = await parentAfter(context)
      if (parentPatch) {
        modified = true
        if (parentPatch.output !== undefined) output = parentPatch.output
        if (parentPatch.details !== undefined) details = parentPatch.details
        if (parentPatch.isError !== undefined) {
          isError = parentPatch.isError
          if (!parentPatch.isError) errorKind = undefined
        }
      }

      const nextContext: AfterToolCallContext = {
        ...context,
        output,
        isError
      }
      if (details !== undefined) nextContext.details = details
      if (errorKind !== undefined) nextContext.errorKind = errorKind

      const childPatch = await childAfter(nextContext)
      if (childPatch) {
        modified = true
        if (childPatch.output !== undefined) output = childPatch.output
        if (childPatch.details !== undefined) details = childPatch.details
        if (childPatch.isError !== undefined) isError = childPatch.isError
      }
      if (!modified) return undefined
      const result: AfterToolCallModification = { output, isError }
      if (details !== undefined) result.details = details
      return result
    }
  } else if (parentAfter) {
    composed.afterToolCall = parentAfter
  } else if (childAfter) {
    composed.afterToolCall = childAfter
  }

  return composed
}

function formatChildApprovalToolCallId(
  childToolCallId: string,
  parentToolCallId?: string,
  workerId?: string
): string {
  if (parentToolCallId && workerId) {
    return `${parentToolCallId}::worker:${workerId}:${childToolCallId}`
  }
  if (workerId) {
    return `worker:${workerId}:${childToolCallId}`
  }
  if (parentToolCallId) {
    return `${parentToolCallId}::${childToolCallId}`
  }
  return childToolCallId
}

function formatChildApprovalReason(reason: string, workerId?: string, role?: string): string {
  if (!workerId) return reason
  const prefix = role ? `[subagent ${role} (${workerId})]` : `[worker ${workerId}]`
  if (reason.startsWith(prefix)) return reason
  return `${prefix} ${reason}`
}

type ToolPreparation = {
  snapshot: ToolCall
  prepared?: Awaited<ReturnType<RegisteredAgentTool['prepare']>>
  result?: ChatProviderToolResultPart
  details?: JsonValue
  errorKind?: ToolErrorKind
  interceptorAskReason?: string
}

type ToolExecutionOutcome = {
  result: ChatProviderToolResultPart
  details?: JsonValue
  structuredContent?: JsonValue
  errorKind?: ToolErrorKind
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

type MutableCodeModeToolDescriptor = {
  name: string
  namespace: CodeModeToolDescriptor['namespace']
  method: string
  description: string
  inputSchema: CodeModeToolDescriptor['inputSchema']
  outputSchema?: CodeModeToolDescriptor['outputSchema']
  hidden?: boolean
}

type MutablePreflightClassificationRequest = {
  toolCallId: string
  toolName: string
  input: ToolCall['input']
  cwd: string
  operation: ToolOperation
  reason: string
  signal: AbortSignal
  targetPath?: PermissionClassificationRequest['targetPath']
  protectionTier?: PermissionClassificationRequest['protectionTier']
  isProtected?: boolean
  isSensitiveCredential?: boolean
  intent?: PermissionClassificationRequest['intent']
  activeSandbox?: PermissionClassificationRequest['activeSandbox']
  sandboxPosture?: PermissionClassificationRequest['sandboxPosture']
  approvalMode?: PermissionClassificationRequest['approvalMode']
  mcp?: PermissionClassificationRequest['mcp']
}

type ToolRegistryExecuteOptions = {
  readonly preApproved?: CodeModePreApprovedDecision
  readonly pauseTimer?: (reason: string) => () => void
}

const NonEmptyStringSchema = z.string().min(1)

function getMcpSchemaDigestForPreflight(operation: ToolOperation): string | undefined {
  if (operation.kind !== 'mcp') return undefined
  return (operation.schemaDigest ?? operation.server.schemaDigest)?.trim() || undefined
}

function toPreflightContainment(
  options: ToolPermissionOptions
): SandboxContainmentStatus | undefined {
  const posture = options.sandboxPosture
  if (!posture) return undefined
  return {
    backend: posture.engine,
    active: posture.engine !== 'none' && posture.mode !== 'full-access',
    networkPolicy: posture.networkPolicy
  }
}

async function resolveCanonicalCwdForPreflight(cwd: string): Promise<string> {
  const resolved = resolve(cwd)
  try {
    return await realpath(resolved)
  } catch {
    return resolved
  }
}

async function hasMatchingDurableGrantReadOnly(
  call: ToolCall,
  cwd: string,
  operation: ToolOperation,
  target: WorkspacePath | undefined,
  options: ToolPermissionOptions
): Promise<boolean> {
  const store = options.approvalGrants
  if (!store) return false

  let matcherKind: ApprovalGrantMatcherKind
  let matcherValue: string
  let canonicalCwd: string | null = null
  let schemaDigest = ''

  if (operation.kind === 'command') {
    if (operation.intent === 'dangerous') return false
    const parsedCommand = NonEmptyStringSchema.safeParse(call.input.command)
    if (!parsedCommand.success) return false
    if (
      classifyBashCommandIntent(parsedCommand.data).intent === 'dangerous' ||
      isDestructiveBashCommand(parsedCommand.data)
    ) {
      return false
    }
    const normalizedPrefix = normalizeBashPrefixGrantValue(parsedCommand.data)
    if (!normalizedPrefix) return false
    matcherKind = 'bash_prefix'
    matcherValue = normalizedPrefix
    canonicalCwd = await resolveCanonicalCwdForPreflight(cwd)
  } else if (operation.kind === 'file-write') {
    if (!target || target.isProtected || target.isSensitiveCredential || target.isDeniedRead) {
      return false
    }
    canonicalCwd = await resolveCanonicalCwdForPreflight(cwd)
    const relTarget = relative(canonicalCwd, target.canonical).replaceAll('\\', '/')
    if (!relTarget || relTarget.startsWith('..') || isAbsolute(relTarget)) return false
    matcherKind = 'file_dir'
    matcherValue = relTarget
  } else if (operation.kind === 'mcp') {
    const parsedTool = NonEmptyStringSchema.safeParse(call.input.tool)
    const mcpToolName = parsedTool.success ? parsedTool.data : call.toolName
    matcherKind = 'mcp_tool'
    matcherValue = `${operation.server.serverId}:${mcpToolName}`
    schemaDigest = getMcpSchemaDigestForPreflight(operation) ?? ''
  } else {
    return false
  }

  const lookup: FindApprovalGrantPortInput = {
    sessionId: options.grantContext?.sessionId ?? null,
    branchId: options.grantContext?.branchId ?? null,
    projectId: options.grantContext?.projectId ?? null,
    matcherKind,
    matcherValue,
    canonicalCwd,
    schemaDigest
  }
  const matched = await store.findMatchingGrant(lookup)
  if (!matched) return false
  if (matcherKind === 'mcp_tool' && schemaDigest && matched.schemaDigest !== schemaDigest) {
    return false
  }
  return true
}

// A UTF-16 slice may encode to up to four bytes per code unit. Keep each IPC
// fragment safely below the shared 64 KiB payload ceiling while preserving all
// output from tools whose previews are larger than one renderer update.
const MAX_OUTPUT_DELTA_CHARS = 16 * 1024

class ToolRegistry {
  readonly #tools: Map<string, RegisteredAgentTool>
  readonly #cwd: string
  readonly #options: ToolRegistryOptions
  readonly #classifierDenials: Map<string, string>

  constructor(
    cwd: string,
    tools: RegisteredAgentTool[],
    options: ToolRegistryOptions = {},
    classifierDenials: Map<string, string> = new Map()
  ) {
    this.#cwd = cwd
    this.#tools = new Map(tools.map((tool) => [tool.definition.name, tool]))
    this.#options = options
    this.#classifierDenials = classifierDenials
  }

  get cwd(): string {
    return this.#cwd
  }

  get permissionMode(): PermissionMode {
    return this.#options.permissionMode ?? 'default'
  }

  get approvalMode(): ApprovalMode {
    return resolveApprovalMode(this.#options)
  }

  get sandboxPosture(): SandboxPosture | undefined {
    return this.#options.sandboxPosture
  }

  get historyBudgets(): ReadonlyMap<string, number> {
    return new Map([...this.#tools].map(([name, tool]) => [name, tool.maxHistoryOutputBytes]))
  }

  get definitions(): readonly ChatProviderTool[] {
    return [...this.#tools.values()].map((tool) => tool.definition)
  }

  /**
   * Projects registered tools onto single-source-of-truth `CodeModeToolDescriptor` entries
   * carrying both input and output JSON Schemas for 1:1 Code Mode SDK generation.
   */
  get codeModeDescriptors(): readonly CodeModeToolDescriptor[] {
    return [...this.#tools.values()].map((tool) => {
      const descriptor: MutableCodeModeToolDescriptor = {
        name: tool.definition.name,
        namespace: tool.codeMode?.namespace ?? 'tools',
        method: tool.codeMode?.method ?? toCamelCaseMethodName(tool.definition.name),
        description: tool.definition.description,
        inputSchema: tool.definition.inputSchema
      }
      if (tool.outputJsonSchema !== undefined) {
        descriptor.outputSchema = tool.outputJsonSchema
      }
      if (tool.codeMode?.hidden !== undefined) {
        descriptor.hidden = tool.codeMode.hidden
      }
      return descriptor
    })
  }

  isConcurrencySafe(call: Pick<ToolCall, 'toolName' | 'input'>): boolean {
    return this.#tools.get(call.toolName)?.isConcurrencySafe(call.input) ?? false
  }

  /**
   * Prompts the configured interactive approval callback outside of `execute()` (used by
   * Code Mode after tearing down the ephemeral QuickJS Worker). Returns `null` when no
   * approval interface is configured or when approval mode is `dont-ask`.
   */
  async promptApproval(
    request: ToolApprovalRequest,
    signal: AbortSignal
  ): Promise<ToolApprovalOutcome | null> {
    if (resolveApprovalMode(this.#options) === 'dont-ask' || !this.#options.requestApproval) {
      return null
    }
    this.#options.onApprovalWaitChange?.(true)
    try {
      return await this.#options.requestApproval(request, signal)
    } finally {
      this.#options.onApprovalWaitChange?.(false)
    }
  }

  /**
   * Pure read-only authorization check for a tool call.
   * Evaluates interceptors, schema/semantic validation, workspace path containment,
   * auto-approval rules, session rules, durable grants (read-only), and optional
   * permission classifier WITHOUT popping `requestApproval` or mutating state.
   */
  async preflight(call: ToolCall, signal: AbortSignal): Promise<ToolRegistryPreflightResult> {
    signal.throwIfAborted()
    let snapshot = snapshotToolCall(call)
    const tool = this.#tools.get(snapshot.toolName)
    if (!tool) {
      return {
        status: 'block',
        snapshot,
        reason: `Tool "${snapshot.toolName}" is unavailable.`,
        errorKind: 'not_found'
      }
    }

    const beforeDecision = await resolveBeforeToolCall(snapshot, this.#cwd, signal, this.#options)
    let interceptorAskReason: string | undefined
    if (beforeDecision.kind === 'block') {
      return {
        status: 'block',
        snapshot,
        reason: beforeDecision.reason,
        errorKind: 'blocked'
      }
    }
    if (beforeDecision.kind === 'modify') {
      const selectorViolation = preserveHookSelector(snapshot.input, beforeDecision.input)
      if (selectorViolation !== null) {
        return {
          status: 'block',
          snapshot,
          reason: selectorViolation,
          errorKind: 'blocked'
        }
      }
      snapshot = { ...snapshot, input: beforeDecision.input }
      interceptorAskReason = beforeDecision.askReason
    } else if (beforeDecision.kind === 'ask') {
      interceptorAskReason = beforeDecision.reason
    }

    let prepared: PreparedToolCallHandle
    try {
      prepared = await tool.prepare(snapshot.input, {
        toolCallId: snapshot.toolCallId,
        cwd: this.#cwd,
        signal
      })
    } catch (error) {
      if (signal.aborted) throw error
      return {
        status: 'block',
        snapshot,
        reason: error instanceof Error ? error.message : 'Tool validation failed.',
        errorKind: classifyError(error instanceof Error ? error : undefined, 'validation')
      }
    }

    const { operation } = prepared
    const fileOperation =
      operation.kind === 'file-read' || operation.kind === 'file-write' ? operation : undefined
    const allowMissing = operation.kind === 'file-write' && operation.allowMissing
    let target: WorkspacePath | undefined
    if (fileOperation) {
      try {
        target = await resolveWorkspacePath(this.#cwd, fileOperation.path, {
          allowMissing,
          deniedReadPaths:
            operation.kind === 'file-read' ? this.#options.deniedReadPaths : undefined
        })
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
    }

    if (operation.kind === 'file-read' && target?.isDeniedRead) {
      return {
        status: 'block',
        snapshot,
        reason: `Blocked read of denied path in ${snapshot.toolName}. The path is restricted by deniedReadPaths policy and the operation was not executed.`,
        errorKind: 'denied'
      }
    }

    if (
      operation.kind === 'command' &&
      operation.intent === 'dangerous' &&
      this.#options.blockDangerousCommands
    ) {
      const notice = operation.riskNotice ? ` Risk notice: ${operation.riskNotice}` : ''
      return {
        status: 'block',
        snapshot,
        reason: `Blocked dangerous command in ${snapshot.toolName}.${notice} The operation was not executed.`,
        errorKind: 'denied'
      }
    }

    if (canAutoApprove(operation, target, this.#options, interceptorAskReason)) {
      return {
        status: 'allow',
        snapshot,
        operation,
        prepared,
        decision: 'auto_approved'
      }
    }

    if (interceptorAskReason === undefined && this.#options.sessionRules) {
      const matchedRule = await this.#options.sessionRules.matches(
        snapshot,
        this.#cwd,
        operation,
        target
      )
      if (matchedRule) {
        return {
          status: 'allow',
          snapshot,
          operation,
          prepared,
          decision: 'session_rule_approved'
        }
      }
    }

    if (interceptorAskReason === undefined && this.#options.approvalGrants) {
      const matchedGrant = await hasMatchingDurableGrantReadOnly(
        snapshot,
        this.#cwd,
        operation,
        target,
        this.#options
      )
      if (matchedGrant) {
        return {
          status: 'allow',
          snapshot,
          operation,
          prepared,
          decision: 'session_rule_approved'
        }
      }
    }

    const effectiveApprovalMode = resolveApprovalMode(this.#options)
    const requestKey = toolRequestKey(snapshot.toolName, snapshot.input)
    const cachedClassifierDenial = this.#classifierDenials.get(requestKey)
    if (cachedClassifierDenial !== undefined) {
      return {
        status: 'block',
        snapshot,
        reason: `Auto Mode blocked this action: ${cachedClassifierDenial}. Do not retry the identical call; choose a safer/narrower approach or explain what requires explicit user confirmation.`,
        errorKind: 'blocked'
      }
    }

    let reason = buildApprovalReason(operation, target, interceptorAskReason, this.#options)
    let classifierVerdict: ToolApprovalRequest['classifierVerdict']

    if (
      this.#options.classifyPermission &&
      canDelegateToClassifier(operation, target, this.#options, interceptorAskReason)
    ) {
      const classificationRequest: MutablePreflightClassificationRequest = {
        ...snapshot,
        cwd: this.#cwd,
        operation,
        reason,
        signal,
        approvalMode: effectiveApprovalMode
      }
      if (target) {
        classificationRequest.targetPath = target.canonical
        classificationRequest.protectionTier = target.protectionTier
        classificationRequest.isProtected = target.isProtected
        classificationRequest.isSensitiveCredential = target.isSensitiveCredential
      }
      if (operation.kind === 'command' && operation.intent !== undefined) {
        classificationRequest.intent = operation.intent
      }
      const effectiveSandbox = this.#options.activeSandbox ?? this.#options.sandboxPosture?.engine
      if (effectiveSandbox !== undefined) {
        classificationRequest.activeSandbox = effectiveSandbox
      }
      if (this.#options.sandboxPosture !== undefined) {
        classificationRequest.sandboxPosture = this.#options.sandboxPosture
      }
      if (operation.kind === 'mcp') {
        classificationRequest.mcp = operation.server
      }
      try {
        const verdict = await this.#options.classifyPermission(classificationRequest)
        signal.throwIfAborted()
        if (verdict?.decision === 'allow') {
          return {
            status: 'allow',
            snapshot,
            operation,
            prepared,
            decision: 'auto_approved'
          }
        }
        if (verdict?.decision === 'deny') {
          const denyReason = verdict.reason.trim()
          return {
            status: 'block',
            snapshot,
            reason: `Auto Mode blocked this action: ${denyReason}. Do not retry the identical call; choose a safer/narrower approach or explain what requires explicit user confirmation.`,
            errorKind: 'blocked'
          }
        }
        if (verdict?.decision === 'escalate') {
          const note = verdict.reason?.trim()
          const rationale = verdict.rationale?.trim() ?? note
          if (note) reason = `${reason} Classifier note: ${note}`
          classifierVerdict =
            rationale !== undefined ? { decision: 'escalate', rationale } : { decision: 'escalate' }
        }
      } catch (error) {
        if (signal.aborted) throw error
        // Fail closed: classifier errors escalate to interactive approval.
      }
    }

    if (effectiveApprovalMode === 'dont-ask') {
      return {
        status: 'block',
        snapshot,
        reason: `Permission required for ${snapshot.toolName}. Approval mode is dont-ask; the operation was not executed.`,
        errorKind: 'denied'
      }
    }

    const request: ToolApprovalRequest = {
      ...snapshot,
      cwd: this.#cwd,
      reason,
      approvalMode: effectiveApprovalMode
    }
    if (this.#options.sandboxPosture !== undefined) {
      request.sandboxMode = this.#options.sandboxPosture.mode
      const containment = toPreflightContainment(this.#options)
      if (containment !== undefined) request.containment = containment
    }
    if (classifierVerdict !== undefined) {
      request.classifierVerdict = classifierVerdict
    }
    if (operation.kind === 'mcp') {
      const digest = getMcpSchemaDigestForPreflight(operation)
      request.mcp = digest ? { ...operation.server, schemaDigest: digest } : operation.server
    }
    if (operation.kind === 'command' && operation.intent !== undefined) {
      request.intent = operation.intent
    }
    const suggestedRule = suggestSessionRule(
      snapshot,
      this.#cwd,
      operation,
      target,
      interceptorAskReason
    )
    if (suggestedRule !== undefined) {
      request.suggestedSessionRule = suggestedRule
    }
    const suggestedGrant = suggestApprovalGrant(
      snapshot,
      this.#cwd,
      operation,
      target,
      interceptorAskReason
    )
    if (suggestedGrant !== undefined) {
      request.suggestedGrant = suggestedGrant
    }
    if (
      operation.kind === 'command' ||
      operation.kind === 'file-write' ||
      operation.kind === 'mcp'
    ) {
      request.allowEditInput = true
    }

    return {
      status: 'needs_approval',
      snapshot,
      operation,
      prepared,
      request,
      reason
    }
  }

  get toolPromptDescriptors(): readonly ToolPromptDescriptor[] {
    return [...this.#tools.values()].map((tool) => {
      const descriptor: MutableToolPromptDescriptor = {
        name: tool.definition.name,
        description: tool.definition.description
      }
      if (tool.promptSnippet !== undefined) descriptor.promptSnippet = tool.promptSnippet
      if (tool.promptGuidelines !== undefined) descriptor.promptGuidelines = tool.promptGuidelines
      return descriptor
    })
  }

  /**
   * Returns a narrowed registry keeping only tools whose names appear in `names`,
   * preserving original registration order for prompt-cache stability.
   */
  withActiveTools(names: readonly string[]): ToolRegistry {
    const active = new Set(names)
    const filtered = [...this.#tools.values()].filter((tool) => active.has(tool.definition.name))
    return new ToolRegistry(this.#cwd, filtered, this.#options, this.#classifierDenials)
  }

  /**
   * Derives a monotonically attenuated child `ToolRegistry` for a subagent worker:
   * - Intersects tools strictly with `activeToolNames` (preserving parent order).
   * - Attenuates `permissionMode` via `attenuatePermissionMode` (never widens `'default'`).
   * - Isolates `SessionApprovalRules` and `rememberDenials(...)` per worker so worker approvals
   *   and denials never pollute the parent or sibling workers.
   * - Stamps worker-distinct attribution onto approval requests (`toolCallId` + reason prefix).
   * - Composes child `interceptors` after parent `interceptors` so parent blocks/asks are preserved.
   * - Supports `cwd` override (isolated worktrees) and fail-closed `dontAsk: true`.
   */
  createAttenuatedChild(
    activeToolNames: readonly string[],
    overrides: AttenuatedChildRegistryOptions = {}
  ): ToolRegistry {
    const active = new Set(activeToolNames)
    const overrideMap =
      overrides.toolOverrides && overrides.toolOverrides.length > 0
        ? new Map(overrides.toolOverrides.map((tool) => [tool.definition.name, tool]))
        : undefined
    const filtered = [...this.#tools.values()]
      .filter((tool) => active.has(tool.definition.name))
      .map((tool) => overrideMap?.get(tool.definition.name) ?? tool)
    return this.buildChildRegistry(filtered, overrides, true)
  }

  /**
   * Derives a companion registry carrying worker-bound tools (such as worker-scoped
   * `ReadToolResult`, `RunToolProgram`, or nested `DelegateTask`) while inheriting this
   * registry's `cwd`, interceptors, authorization audit hooks, and attenuated policy options.
   */
  createBoundRegistry(
    tools: readonly RegisteredAgentTool[],
    overrides: AttenuatedChildRegistryOptions = {}
  ): ToolRegistry {
    return this.buildChildRegistry([...tools], overrides, false)
  }

  private buildChildRegistry(
    tools: RegisteredAgentTool[],
    overrides: AttenuatedChildRegistryOptions,
    enforceChildIsolation: boolean
  ): ToolRegistry {
    const parentMode: PermissionMode = this.#options.permissionMode ?? 'default'
    const parentApprovalMode = resolveApprovalMode(this.#options)
    const requestedChildApprovalMode =
      overrides.dontAsk === true
        ? 'dont-ask'
        : overrides.approvalMode !== undefined
          ? overrides.approvalMode
          : overrides.permissionMode !== undefined
            ? fromLegacyPermissionMode(overrides.permissionMode).approvalMode
            : undefined
    const childApprovalMode =
      enforceChildIsolation || requestedChildApprovalMode !== undefined
        ? attenuateApprovalMode(parentApprovalMode, requestedChildApprovalMode)
        : parentApprovalMode

    const childSandboxPosture: SandboxPosture | undefined =
      this.#options.sandboxPosture !== undefined
        ? {
            ...this.#options.sandboxPosture,
            mode: attenuateSandboxMode(this.#options.sandboxPosture.mode, overrides.sandboxMode)
          }
        : undefined

    const baseChildMode: PermissionMode =
      enforceChildIsolation || overrides.permissionMode !== undefined
        ? attenuatePermissionMode(parentMode, overrides.permissionMode)
        : parentMode
    const hasOrthogonalConstraint =
      this.#options.approvalMode !== undefined ||
      this.#options.sandboxPosture !== undefined ||
      overrides.approvalMode !== undefined ||
      overrides.sandboxMode !== undefined ||
      overrides.dontAsk === true
    const childMode: PermissionMode = hasOrthogonalConstraint
      ? attenuatePermissionMode(
          baseChildMode,
          toLegacyPermissionMode({
            sandboxMode: childSandboxPosture?.mode ?? overrides.sandboxMode ?? 'workspace-write',
            approvalMode: childApprovalMode
          })
        )
      : baseChildMode

    const childCwd = overrides.cwd ?? this.#cwd
    const composedInterceptors = composeRegistryInterceptors(
      this.#options.interceptors,
      overrides.interceptors
    )

    const childOptions: ToolRegistryOptions = {
      ...this.#options,
      permissionMode: childMode
    }
    if (
      this.#options.approvalMode !== undefined ||
      overrides.approvalMode !== undefined ||
      overrides.dontAsk === true
    ) {
      childOptions.approvalMode = childApprovalMode
    }
    if (childSandboxPosture !== undefined) {
      childOptions.sandboxPosture = childSandboxPosture
    }
    if (composedInterceptors !== undefined) {
      childOptions.interceptors = composedInterceptors
    } else {
      delete childOptions.interceptors
    }

    const activeToolNames = new Set(tools.map((tool) => tool.definition.name))
    if (overrides.sessionRules !== undefined) {
      childOptions.sessionRules = overrides.sessionRules
    } else if (enforceChildIsolation) {
      childOptions.sessionRules =
        this.#options.sessionRules !== undefined
          ? createAttenuatedSessionRules(this.#options.sessionRules, {
              allowedTools: activeToolNames,
              cwdConstraint: childCwd,
              mcpGate: overrides.mcpGate
            })
          : new SessionApprovalRules()
    }

    if (this.#options.approvalGrants !== undefined && enforceChildIsolation) {
      childOptions.approvalGrants = createReadOnlyGrantView(this.#options.approvalGrants, {
        allowedTools: activeToolNames,
        cwdConstraint: childCwd,
        mcpGate: overrides.mcpGate
      })
    }

    if (overrides.disableAutoClassifier === true || overrides.dontAsk === true) {
      delete childOptions.classifyPermission
      delete childOptions.classifyPermissionTimeoutMs
    }

    if (overrides.dontAsk === true) {
      delete childOptions.requestApproval
      delete childOptions.childBaseRequestApproval
    } else if (
      enforceChildIsolation ||
      overrides.workerId !== undefined ||
      overrides.parentToolCallId !== undefined ||
      overrides.role !== undefined
    ) {
      const baseApprover = this.#options.childBaseRequestApproval ?? this.#options.requestApproval
      if (baseApprover) {
        childOptions.childBaseRequestApproval = baseApprover
        const attributedApprover: NonNullable<ToolPermissionOptions['requestApproval']> = (
          request,
          signal
        ) => {
          const attributedRequest: ToolApprovalRequest = {
            ...request,
            toolCallId: formatChildApprovalToolCallId(
              request.toolCallId,
              overrides.parentToolCallId,
              overrides.workerId
            ),
            reason: formatChildApprovalReason(request.reason, overrides.workerId, overrides.role)
          }
          return baseApprover(attributedRequest, signal)
        }
        childOptions.requestApproval = rememberDenials(attributedApprover)
      } else {
        delete childOptions.requestApproval
        delete childOptions.childBaseRequestApproval
      }
    }

    const childClassifierDenials = enforceChildIsolation
      ? new Map<string, string>()
      : this.#classifierDenials

    return new ToolRegistry(childCwd, tools, childOptions, childClassifierDenials)
  }

  async execute(
    call: ToolCall,
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    callbacks?: ToolExecutionCallbacks,
    executionOptions?: ToolRegistryExecuteOptions
  ): Promise<ToolExecution> {
    return this.executeCall(
      snapshotToolCall(call),
      signal,
      onOutputDelta,
      callbacks,
      undefined,
      executionOptions?.pauseTimer,
      executionOptions?.preApproved
    )
  }

  private async executeCall(
    call: ToolCall,
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    callbacks?: ToolExecutionCallbacks,
    preResolvedBefore?: ResolvedBeforeToolCall,
    pauseTimer?: (reason: string) => () => void,
    preApproved?: CodeModePreApprovedDecision
  ): Promise<ToolExecution> {
    const startedAt = Date.now()
    const startedPerf = performance.now()
    let approvalWaitMs = 0
    let approvalWaitStartedPerf: number | undefined
    const callOptions: ToolPermissionOptions = {
      ...this.#options,
      onApprovalWaitChange: (waiting) => {
        if (waiting) {
          approvalWaitStartedPerf = performance.now()
        } else if (approvalWaitStartedPerf !== undefined) {
          approvalWaitMs += Math.max(0, performance.now() - approvalWaitStartedPerf)
          approvalWaitStartedPerf = undefined
        }
        this.#options.onApprovalWaitChange?.(waiting)
      }
    }
    if (pauseTimer !== undefined) {
      callOptions.pauseTimer = pauseTimer
    }
    if (preApproved !== undefined) {
      // Replay after Worker teardown: fulfill interactive approval synchronously while
      // preserving all policy blocks, hooks, TOCTOU checks, modified-input validation, and audits.
      delete callOptions.classifyPermission
      callOptions.requestApproval = async () => preApproved
    }
    signal.throwIfAborted()
    const preparation = await this.prepareToolCall(
      call,
      signal,
      onOutputDelta,
      preResolvedBefore,
      callOptions,
      pauseTimer
    )
    const outcome = await this.executePrepared(call, preparation, signal, callbacks)
    return this.settleExecution(
      preparation.snapshot,
      outcome,
      signal,
      callbacks,
      startedAt,
      startedPerf,
      approvalWaitMs
    )
  }

  private async prepareToolCall(
    call: ToolCall,
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    preResolvedBefore?: ResolvedBeforeToolCall,
    permissionOptions: ToolPermissionOptions = this.#options,
    pauseTimer?: (reason: string) => () => void
  ): Promise<ToolPreparation> {
    let snapshot: ToolCall = { ...call }
    const tool = this.#tools.get(call.toolName)
    if (!tool) {
      return {
        snapshot,
        result: this.errorResult(call, `Tool "${call.toolName}" is unavailable.`),
        errorKind: 'not_found'
      }
    }

    const beforeDecision =
      preResolvedBefore ?? (await resolveBeforeToolCall(snapshot, this.#cwd, signal, this.#options))
    let interceptorAskReason: string | undefined
    if (beforeDecision.kind === 'block') {
      return {
        snapshot,
        result: this.errorResult(call, beforeDecision.reason),
        errorKind: 'blocked'
      }
    }
    if (beforeDecision.kind === 'modify') {
      const selectorViolation = preserveHookSelector(snapshot.input, beforeDecision.input)
      if (selectorViolation !== null) {
        return {
          snapshot,
          result: this.errorResult(call, selectorViolation),
          errorKind: 'blocked'
        }
      }
      snapshot = { ...call, input: beforeDecision.input }
      interceptorAskReason = beforeDecision.askReason
    } else if (beforeDecision.kind === 'ask') {
      interceptorAskReason = beforeDecision.reason
    }

    const prepareContext = {
      toolCallId: snapshot.toolCallId,
      cwd: this.#cwd,
      signal,
      onOutputDelta: (delta: { stream: 'stdout' | 'stderr' | 'preview'; delta: string }) => {
        for (let offset = 0; offset < delta.delta.length; offset += MAX_OUTPUT_DELTA_CHARS)
          onOutputDelta?.({
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            stream: delta.stream,
            delta: delta.delta.slice(offset, offset + MAX_OUTPUT_DELTA_CHARS)
          })
      }
    }

    try {
      const prepared = await tool.prepare(snapshot.input, prepareContext)
      try {
        const auth = await authorizeTool(
          snapshot,
          this.#cwd,
          signal,
          prepared.operation,
          permissionOptions,
          interceptorAskReason,
          this.#classifierDenials,
          pauseTimer
        )
        signal.throwIfAborted()
        if (auth.modifiedInput !== undefined) {
          const modifiedSnapshot = snapshotToolCall({ ...snapshot, input: auth.modifiedInput })
          const reBeforeDecision = await resolveBeforeToolCall(
            modifiedSnapshot,
            this.#cwd,
            signal,
            this.#options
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
            this.#cwd,
            rePrepared.operation,
            permissionOptions
          )
          signal.throwIfAborted()
          return { snapshot: modifiedSnapshot, prepared: rePrepared, interceptorAskReason }
        }
        return { snapshot, prepared, interceptorAskReason }
      } catch (error) {
        if (signal.aborted) throw error
        return {
          snapshot,
          result: this.errorResult(
            call,
            error instanceof Error ? error.message : 'Tool authorization failed.'
          ),
          errorKind: classifyError(error instanceof Error ? error : undefined, 'execution'),
          interceptorAskReason
        }
      }
    } catch (error) {
      if (signal.aborted) throw error
      return {
        snapshot,
        result: this.errorResult(
          call,
          error instanceof Error ? error.message : 'Tool validation failed.'
        ),
        errorKind: classifyError(error instanceof Error ? error : undefined, 'validation'),
        interceptorAskReason
      }
    }
  }

  private async executePrepared(
    call: ToolCall,
    preparation: ToolPreparation,
    signal: AbortSignal,
    callbacks?: ToolExecutionCallbacks
  ): Promise<ToolExecutionOutcome> {
    if (!preparation.prepared) {
      if (!preparation.result) throw new Error('Tool preparation produced no result.')
      return {
        result: preparation.result,
        details: preparation.details,
        errorKind: preparation.errorKind
      }
    }

    callbacks?.onExecutionStarted?.(preparation.snapshot, Date.now())
    try {
      const output = await preparation.prepared.execute()
      const outcome: ToolExecutionOutcome = {
        result: {
          type: 'tool-result',
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: output.output,
          isError: false
        },
        details: output.details
      }
      if (output.structuredContent !== undefined) {
        outcome.structuredContent = output.structuredContent
      }
      return outcome
    } catch (error) {
      // An interrupted side effect has no known result; leave its durable start unsettled.
      if (signal.aborted) throw error
      return {
        result: this.errorResult(
          call,
          error instanceof Error ? error.message : 'Tool execution failed.'
        ),
        errorKind: classifyError(error instanceof Error ? error : undefined, 'execution'),
        details: error instanceof ToolExecutionFailureError ? error.details : undefined
      }
    }
  }

  private async settleExecution(
    snapshot: ToolCall,
    outcome: ToolExecutionOutcome,
    signal: AbortSignal,
    callbacks: ToolExecutionCallbacks | undefined,
    startedAt: number,
    startedPerf: number,
    approvalWaitMs = 0
  ): Promise<ToolExecution> {
    let { result, details, errorKind } = outcome
    const interceptors = this.#options.interceptors
    if (interceptors?.afterToolCall && !signal.aborted) {
      const after = await applyAfterToolCall(
        snapshot,
        this.#cwd,
        signal,
        interceptors.afterToolCall,
        this.#options.hookTimeoutMs,
        { result, details, errorKind }
      )
      result = after.result
      details = after.details
      errorKind = after.errorKind
    }

    const trace: ToolExecutionTrace = {
      toolCallId: snapshot.toolCallId,
      toolName: snapshot.toolName,
      input: snapshot.input,
      output: result.output,
      isError: result.isError,
      startedAt,
      finishedAt: Date.now(),
      durationMs: Math.max(0, Math.round(performance.now() - startedPerf - approvalWaitMs))
    }
    if (details !== undefined) trace.details = details
    if (errorKind !== undefined) trace.errorKind = errorKind
    const execution: ToolExecution =
      outcome.structuredContent !== undefined
        ? { result, trace, structuredContent: outcome.structuredContent }
        : { result, trace }
    // Durability failures escape without becoming fabricated tool observations.
    callbacks?.onExecutionSettled?.(execution)
    return execution
  }

  /**
   * Executes calls in submission order. Consecutive concurrency-safe calls
   * merge into one parallel batch; a call classified unsafe (per its input,
   * fail-closed) breaks the run and executes alone, so the next call observes
   * its effects. Results always come back indexed by submission order.
   */
  async executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]>
  /** @deprecated Use the request-object form. Kept for direct registry consumers during migration. */
  async executeBatch(
    calls: readonly ToolCall[],
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    callbacks?: ToolExecutionCallbacks
  ): Promise<ToolExecution[]>
  async executeBatch(
    requestOrCalls: ToolBatchRequest | readonly ToolCall[],
    signal?: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    callbacks?: ToolExecutionCallbacks
  ): Promise<ToolExecution[]> {
    const request: ToolBatchRequest =
      'calls' in requestOrCalls
        ? requestOrCalls
        : { calls: requestOrCalls, signal: signal!, onOutputDelta, callbacks }
    const {
      calls,
      signal: requestSignal,
      onOutputDelta: requestOutputDelta,
      callbacks: requestCallbacks,
      pauseTimer: requestPauseTimer
    } = request
    return executeToolBatch(calls, requestSignal, {
      isConcurrencySafe: (call) =>
        this.#tools.get(call.toolName)?.isConcurrencySafe(call.input) ?? false,
      resolveBefore: this.#options.interceptors?.beforeToolCall
        ? (call) => resolveBeforeToolCall(call, this.#cwd, requestSignal, this.#options)
        : undefined,
      execute: (call, decision) =>
        this.executeCall(
          call,
          requestSignal,
          requestOutputDelta,
          requestCallbacks,
          decision,
          requestPauseTimer
        )
    })
  }

  private errorResult(call: ToolCall, output: string): ChatProviderToolResultPart {
    return {
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      output,
      isError: true,
      type: 'tool-result'
    }
  }
}

function classifyError(error: Error | undefined, fallback: ToolErrorKind): ToolErrorKind {
  if (error instanceof ToolValidationError) return error.errorKind
  if (error instanceof ToolPermissionDeniedError) return error.errorKind
  if (error instanceof ToolClassifierBlockedError) return error.errorKind
  if (error instanceof ToolInterceptorBlockedError) return error.errorKind
  if (error instanceof ToolExecutionFailureError) return error.errorKind
  return fallback
}

export {
  composeRegistryInterceptors,
  HOOK_SELECTOR_FIELDS,
  preserveHookSelector,
  ToolInterceptorBlockedError,
  ToolRegistry,
  type AttenuatedChildRegistryOptions,
  type PreparedToolCallHandle,
  type ToolPromptDescriptor,
  type ToolRegistryExecuteOptions,
  type ToolRegistryOptions,
  type ToolRegistryPreflightResult
}
export type {
  AfterToolCallContext,
  AfterToolCallModification,
  BeforeToolCallContext,
  BeforeToolCallDecision,
  ToolInterceptors
} from './execution/interceptors'
