import { isAbsolute, relative } from 'node:path'
import {
  type ToolBatchRequest,
  type ToolCall,
  type ToolErrorKind,
  type ToolExecution,
  type ToolExecutionCallbacks,
  type ToolExecutionTrace,
  type ToolOutputDelta
} from '@mico/agent-core'
import type { ChatProviderTool, ChatProviderToolResultPart, JsonValue } from '@mico/ai-providers'

import {
  type ApprovalGrantMatcherKind,
  type ApprovalMode,
  attenuateApprovalMode,
  attenuateSandboxMode,
  type SandboxMode
} from '@mico/protocol'
import * as z from 'zod'
import {
  type AuthorizationDecisionKind,
  authorizeTool,
  buildToolApprovalRequest,
  canAutoApprove,
  createAttenuatedSessionRules,
  createReadOnlyGrantView,
  getMcpSchemaDigest,
  rememberDenials,
  requiresPerCallApproval,
  resolveApprovalMode,
  reviewToolPermission,
  SessionApprovalRules,
  type ToolApprovalOutcome,
  type ToolApprovalRequest,
  ToolClassifierBlockedError,
  ToolPermissionDeniedError,
  type ToolPermissionOptions,
  toolPolicyBlockReason,
  validateModifiedToolOperation
} from '../governance/policy'
import type {
  CachedClassifierVerdict,
  ClassifierVerdictCache
} from '../governance/policy/classifier-gate'
import { resolveCanonicalDirectory } from '../governance/policy/session-rules'
import type { SandboxPosture } from '../governance/sandbox'
import { toCamelCaseMethodName } from '../governance/sandbox/code-mode/sdk-generator'
import { analyzeShellCommand } from '../governance/shell'
import type {
  CodeModePreApprovedDecision,
  CodeModeToolDescriptor,
  FindApprovalGrantPortInput
} from '../ports'
import { resolveWorkspacePath, type WorkspacePath } from '../workspace/fs/path-policy'
import {
  type RegisteredAgentTool,
  type ToolExecutionContext,
  ToolExecutionFailureError,
  type ToolExecutionGrant,
  type ToolInput,
  type ToolOperation,
  ToolValidationError
} from './contract'
import { executeToolBatch } from './execution/batch'
import {
  type AfterToolCallContext,
  type AfterToolCallModification,
  applyAfterToolCall,
  type BeforeToolCallDecision,
  HOOK_SELECTOR_FIELDS,
  jsonValuesEqual,
  preserveHookSelector,
  type ResolvedBeforeToolCall,
  resolveBeforeToolCall,
  snapshotToolCall,
  type ToolHookOptions,
  type ToolInterceptors
} from './execution/interceptors'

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
    /** Nested calls do not enter the outer model loop's execution journal. */
    onNestedExecutionSettled?: ToolExecutionCallbacks['onExecutionSettled']
    nestedApprovalId?: (toolCallId: string) => string
    /**
     * Optional unwrapped approval callback preserved alongside a parent's `rememberDenials(...)`
     * wrapper so `createAttenuatedChild()` wraps each child worker with its own isolated denial cache.
     */
    childBaseRequestApproval?: ToolPermissionOptions['requestApproval']
  }

type AttenuatedChildRegistryOptions = {
  /** Optional per-worker working directory (e.g., an isolated git worktree). Defaults to parent's cwd. */
  readonly cwd?: string
  /** Requested child approval mode; monotonically attenuated against parent's approvalMode (never widened). */
  readonly approvalMode?: ApprovalMode
  /** Requested child sandbox mode; monotonically attenuated against parent's sandboxPosture.mode (never widened). */
  readonly sandboxMode?: SandboxMode
  /** Optional MCP gate restricting which inherited `mcp_tool` grants are visible to this child. */
  readonly mcpGate?: (serverId: string, toolName: string) => boolean
  /** Orchestrator identity for routing approval events to the requesting worker. */
  readonly subagentRunId?: string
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

function resolveChildApprovalMode(
  parent: ApprovalMode,
  requested?: ApprovalMode,
  dontAsk?: boolean
): ApprovalMode {
  // Disabling prompts must preserve plan mode's per-call review requirement.
  const mode = attenuateApprovalMode(parent, requested)
  return dontAsk ? attenuateApprovalMode(mode, 'dont-ask') : mode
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
  executionContext?: ToolExecutionContext
  executionGrant?: ToolExecutionGrant
  result?: ChatProviderToolResultPart
  details?: JsonValue
  errorKind?: ToolErrorKind
  interceptorAskReason?: string
}

function deriveExecutionGrant(
  operation: ToolOperation,
  options: ToolPermissionOptions
): ToolExecutionGrant | undefined {
  if (
    operation.kind === 'command' &&
    (operation.gitWriteScope === 'metadata' || operation.gitWriteScope === 'config') &&
    options.sandboxPosture?.mode !== 'read-only'
  ) {
    return { gitWriteAccess: operation.gitWriteScope }
  }
  return undefined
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
  readOnly?: boolean
}

type ToolRegistryExecuteOptions = {
  readonly preApproved?: CodeModePreApprovedDecision
  readonly pauseTimer?: (reason: string) => () => void
}

const NonEmptyStringSchema = z.string().min(1)
const MAX_PREFLIGHT_APPROVAL_ENTRIES = 64
const PREFLIGHT_APPROVAL_TTL_MS = 30_000

type PreflightApprovedEntry = {
  readonly snapshotInput: ToolInput
  readonly interceptorAskReason: string | undefined
  readonly deniedReadPaths: readonly string[] | undefined
  readonly prepared: PreparedToolCallHandle
  readonly target: WorkspacePath | undefined
  readonly createdAtPerf: number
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
    if (
      operation.intent === 'dangerous' ||
      operation.gitWriteScope === 'config' ||
      operation.gitRemote === true
    ) {
      return false
    }
    const parsedCommand = NonEmptyStringSchema.safeParse(call.input.command)
    if (!parsedCommand.success) return false
    const analyzed = analyzeShellCommand(parsedCommand.data)
    if (
      analyzed.intentResult.intent === 'dangerous' ||
      analyzed.isDestructive ||
      analyzed.gitAccess.writeScope === 'config' ||
      analyzed.gitAccess.isRemote
    ) {
      return false
    }
    const normalizedPrefix = analyzed.normalizedGrantPrefix
    if (!normalizedPrefix) return false
    matcherKind = 'bash_prefix'
    matcherValue = normalizedPrefix
    canonicalCwd = await resolveCanonicalDirectory(cwd)
  } else if (operation.kind === 'file-write') {
    if (!target || target.isProtected || target.isSensitiveCredential || target.isDeniedRead) {
      return false
    }
    canonicalCwd = await resolveCanonicalDirectory(cwd)
    const relTarget = relative(canonicalCwd, target.canonical).replaceAll('\\', '/')
    if (!relTarget || relTarget.startsWith('..') || isAbsolute(relTarget)) return false
    matcherKind = 'file_dir'
    matcherValue = relTarget
  } else if (operation.kind === 'mcp') {
    const parsedTool = NonEmptyStringSchema.safeParse(call.input.tool)
    const mcpToolName = parsedTool.success ? parsedTool.data : call.toolName
    matcherKind = 'mcp_tool'
    matcherValue = `${operation.server.serverId}:${mcpToolName}`
    schemaDigest = getMcpSchemaDigest(operation) ?? ''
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
  readonly #classifierVerdicts: ClassifierVerdictCache
  readonly #preflightApprovals = new Map<string, PreflightApprovedEntry>()

  constructor(
    cwd: string,
    tools: RegisteredAgentTool[],
    options: ToolRegistryOptions = {},
    classifierDenials: Map<string, string> = new Map(),
    classifierVerdicts: ClassifierVerdictCache = new Map()
  ) {
    this.#cwd = cwd
    this.#tools = new Map(tools.map((tool) => [tool.definition.name, tool]))
    this.#options = options
    this.#classifierDenials = classifierDenials
    this.#classifierVerdicts = classifierVerdicts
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
    toolCallId: string,
    snapshotInput: ToolInput,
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
    if (entry.deniedReadPaths !== this.#options.deniedReadPaths) {
      return undefined
    }
    if (!jsonValuesEqual(snapshotInput, entry.snapshotInput)) {
      return undefined
    }
    return entry
  }

  get cwd(): string {
    return this.#cwd
  }

  get deniedReadPaths(): readonly string[] | undefined {
    return this.#options.deniedReadPaths
  }

  /** Keep inherited restrictions when attaching the worker's relocated path denials. */
  withAdditionalDeniedReadPaths(paths: readonly string[] | undefined): ToolRegistry {
    if (!paths?.length) return this
    const deniedReadPaths = [...new Set([...(this.deniedReadPaths ?? []), ...paths])]
    return new ToolRegistry(
      this.#cwd,
      [...this.#tools.values()],
      { ...this.#options, deniedReadPaths },
      this.#classifierDenials,
      this.#classifierVerdicts
    )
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
      if (tool.codeMode?.readOnly !== undefined) descriptor.readOnly = tool.codeMode.readOnly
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
    signal: AbortSignal,
    wait: ToolExecutionContext['approvalWait'] = this.#options
  ): Promise<ToolApprovalOutcome | null> {
    if (resolveApprovalMode(this.#options) === 'dont-ask' || !this.#options.requestApproval) {
      return null
    }
    const resume = wait.pauseTimer?.('approval')
    try {
      wait.onApprovalWaitChange?.(true)
      try {
        return await this.#options.requestApproval(request, signal)
      } finally {
        wait.onApprovalWaitChange?.(false)
      }
    } finally {
      resume?.()
    }
  }

  /**
   * Check a nested call without prompting, executing or granting permissions.
   * Denials are remembered across preflight and direct calls in the same scope.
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
        deniedReadPaths: this.#options.deniedReadPaths,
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

    const blocked = toolPolicyBlockReason(snapshot.toolName, operation, target, this.#options)
    if (blocked) return { status: 'block', snapshot, reason: blocked, errorKind: 'denied' }

    const cacheAllowedPreflight = (): void => {
      this.recordPreflightApproval(call.toolCallId, {
        snapshotInput: snapshot.input,
        interceptorAskReason,
        deniedReadPaths: this.#options.deniedReadPaths,
        prepared,
        target,
        createdAtPerf: performance.now()
      })
    }

    if (canAutoApprove(operation, target, this.#options, interceptorAskReason)) {
      cacheAllowedPreflight()
      return {
        status: 'allow',
        snapshot,
        operation,
        prepared,
        decision: 'auto_approved'
      }
    }

    const canReuse = !requiresPerCallApproval(operation, this.#options, interceptorAskReason)
    if (canReuse && this.#options.sessionRules) {
      const matchedRule = await this.#options.sessionRules.matches(
        snapshot,
        this.#cwd,
        operation,
        target
      )
      if (matchedRule) {
        cacheAllowedPreflight()
        return {
          status: 'allow',
          snapshot,
          operation,
          prepared,
          decision: 'session_rule_approved'
        }
      }
    }

    if (canReuse && this.#options.approvalGrants) {
      const matchedGrant = await hasMatchingDurableGrantReadOnly(
        snapshot,
        this.#cwd,
        operation,
        target,
        this.#options
      )
      if (matchedGrant) {
        cacheAllowedPreflight()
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
    let review
    try {
      review = await reviewToolPermission({
        call: snapshot,
        cwd: this.#cwd,
        signal,
        operation,
        target,
        // A preview is not an execution decision. Only dispatch writes an audit record.
        options: { ...this.#options, onAuthorizationDecision: undefined },
        hookAskReason: interceptorAskReason,
        fallbackClassifierDenials: this.#classifierDenials,
        fallbackClassifierVerdicts: this.#classifierVerdicts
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
      cwd: this.#cwd,
      operation,
      target,
      options: this.#options,
      reason,
      classifierVerdict,
      canReuse
    })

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
  withActiveTools(
    names: readonly string[],
    toolOverrides?: readonly RegisteredAgentTool[]
  ): ToolRegistry {
    const filtered = this.selectTools(names, toolOverrides)
    return new ToolRegistry(
      this.#cwd,
      filtered,
      this.#options,
      this.#classifierDenials,
      this.#classifierVerdicts
    )
  }

  private selectTools(
    names: readonly string[],
    toolOverrides?: readonly RegisteredAgentTool[]
  ): RegisteredAgentTool[] {
    const active = new Set(names)
    const replacements = toolOverrides?.length
      ? new Map(toolOverrides.map((tool) => [tool.definition.name, tool]))
      : undefined
    return [...this.#tools.values()]
      .filter((tool) => active.has(tool.definition.name))
      .map((tool) => replacements?.get(tool.definition.name) ?? tool)
  }

  /**
   * Derives a monotonically attenuated child `ToolRegistry` for a subagent worker:
   * - Intersects tools strictly with `activeToolNames` (preserving parent order).
   * - Attenuates approval and sandbox modes independently.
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
    const filtered = this.selectTools(activeToolNames, overrides.toolOverrides)
    return this.buildChildRegistry(filtered, overrides, true)
  }

  /**
   * Binds worker implementations to this approval scope. When an active set is
   * supplied, keep matching inherited tools and let worker bindings replace them.
   */
  createBoundRegistry(
    tools: readonly RegisteredAgentTool[],
    overrides: AttenuatedChildRegistryOptions & {
      readonly activeToolNames?: readonly string[]
    } = {}
  ): ToolRegistry {
    const active = overrides.activeToolNames
    const bound = active
      ? [
          ...this.selectTools(active),
          ...tools.filter((tool) => active.includes(tool.definition.name))
        ]
      : [...tools]
    return this.buildChildRegistry(bound, overrides, false)
  }

  private buildChildRegistry(
    tools: RegisteredAgentTool[],
    overrides: AttenuatedChildRegistryOptions,
    enforceChildIsolation: boolean
  ): ToolRegistry {
    const childApprovalMode = resolveChildApprovalMode(
      this.approvalMode,
      overrides.approvalMode,
      overrides.dontAsk
    )
    const childSandboxPosture: SandboxPosture | undefined =
      this.#options.sandboxPosture !== undefined
        ? {
            ...this.#options.sandboxPosture,
            mode: attenuateSandboxMode(this.#options.sandboxPosture.mode, overrides.sandboxMode)
          }
        : undefined

    const childCwd = overrides.cwd ?? this.#cwd
    const composedInterceptors = composeRegistryInterceptors(
      this.#options.interceptors,
      overrides.interceptors
    )

    const childOptions: ToolRegistryOptions = {
      ...this.#options,
      approvalMode: childApprovalMode
    }
    if (overrides.workerId || overrides.parentToolCallId) {
      childOptions.nestedApprovalId = (id) =>
        formatChildApprovalToolCallId(id, overrides.parentToolCallId, overrides.workerId)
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
    if (enforceChildIsolation) childOptions.allowGrantSuggestions = false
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
            toolCallId: childOptions.nestedApprovalId?.(request.toolCallId) ?? request.toolCallId
          }
          if (overrides.subagentRunId && overrides.workerId && overrides.role) {
            attributedRequest.sourceSubagent = {
              subagentRunId: overrides.subagentRunId,
              workerId: overrides.workerId,
              role: overrides.role
            }
          } else {
            attributedRequest.reason = formatChildApprovalReason(
              request.reason,
              overrides.workerId,
              overrides.role
            )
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
    const childClassifierVerdicts = enforceChildIsolation
      ? new Map<string, CachedClassifierVerdict>()
      : this.#classifierVerdicts

    return new ToolRegistry(
      childCwd,
      tools,
      childOptions,
      childClassifierDenials,
      childClassifierVerdicts
    )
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
    const nestedId = this.#options.nestedApprovalId?.(call.toolCallId)
    const audit = this.#options.onAuthorizationDecision
    if (nestedId && audit) {
      callOptions.onAuthorizationDecision = (record) => audit({ ...record, toolCallId: nestedId })
    }
    if (pauseTimer !== undefined) {
      callOptions.pauseTimer = pauseTimer
    }
    if (preApproved !== undefined) {
      // Replay after Worker teardown: fulfill interactive approval synchronously while
      // preserving all policy blocks, hooks, TOCTOU checks, modified-input validation, and audits.
      delete callOptions.classifyPermission
      delete callOptions.pauseTimer
      delete callOptions.onApprovalWaitChange
      callOptions.requestApproval = async () => preApproved
    }
    signal.throwIfAborted()
    const preparation = await this.prepareToolCall(
      call,
      signal,
      onOutputDelta,
      preResolvedBefore,
      callOptions,
      preApproved?.expectedInput
    )
    const outcome = await this.executePrepared(call, preparation, signal, callbacks)
    const execution = await this.settleExecution(
      preparation.snapshot,
      outcome,
      signal,
      callbacks,
      startedAt,
      startedPerf,
      approvalWaitMs
    )
    if (nestedId && this.#options.onNestedExecutionSettled) {
      this.#options.onNestedExecutionSettled({
        result: { ...execution.result, toolCallId: nestedId },
        trace: { ...execution.trace, toolCallId: nestedId }
      })
    }
    return execution
  }

  private async prepareToolCall(
    call: ToolCall,
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    preResolvedBefore?: ResolvedBeforeToolCall,
    permissionOptions: ToolPermissionOptions = this.#options,
    approvedInput?: ToolInput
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

    if (approvedInput !== undefined && !jsonValuesEqual(snapshot.input, approvedInput)) {
      return {
        snapshot,
        result: this.errorResult(
          call,
          'The tool input changed after approval. The operation was not executed.'
        ),
        errorKind: 'blocked'
      }
    }

    const prepareContext = {
      toolCallId: snapshot.toolCallId,
      cwd: this.#cwd,
      deniedReadPaths: this.#options.deniedReadPaths,
      approvalWait: {
        pauseTimer: permissionOptions.pauseTimer,
        onApprovalWaitChange: permissionOptions.onApprovalWaitChange
      },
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
      const preflightEntry =
        approvedInput === undefined
          ? this.consumePreflightApproval(call.toolCallId, snapshot.input, interceptorAskReason)
          : undefined
      const prepared =
        preflightEntry !== undefined
          ? preflightEntry.prepared
          : await tool.prepare(snapshot.input, prepareContext)
      try {
        if (preflightEntry?.target !== undefined) {
          try {
            await preflightEntry.target.revalidate()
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
          this.#cwd,
          signal,
          prepared.operation,
          permissionOptions,
          interceptorAskReason,
          this.#classifierDenials,
          undefined,
          this.#classifierVerdicts,
          preflightEntry?.target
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
          const executionGrant = deriveExecutionGrant(rePrepared.operation, permissionOptions)
          const modifiedPreparation: ToolPreparation = {
            snapshot: modifiedSnapshot,
            prepared: rePrepared,
            executionContext: prepareContext,
            interceptorAskReason
          }
          if (executionGrant !== undefined) modifiedPreparation.executionGrant = executionGrant
          return modifiedPreparation
        }
        const executionGrant = deriveExecutionGrant(prepared.operation, permissionOptions)
        const preparation: ToolPreparation = {
          snapshot,
          prepared,
          executionContext: prepareContext,
          interceptorAskReason
        }
        if (executionGrant !== undefined) preparation.executionGrant = executionGrant
        return preparation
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
      const output = await preparation.prepared.execute(
        preparation.executionGrant,
        preparation.executionContext
      )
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

export type {
  AfterToolCallContext,
  AfterToolCallModification,
  BeforeToolCallContext,
  BeforeToolCallDecision,
  ToolInterceptors
} from './execution/interceptors'
export {
  type AttenuatedChildRegistryOptions,
  composeRegistryInterceptors,
  HOOK_SELECTOR_FIELDS,
  type PreparedToolCallHandle,
  preserveHookSelector,
  resolveChildApprovalMode,
  ToolInterceptorBlockedError,
  type ToolPromptDescriptor,
  ToolRegistry,
  type ToolRegistryExecuteOptions,
  type ToolRegistryOptions,
  type ToolRegistryPreflightResult
}
