import {
  type ToolBatchRequest,
  type ToolCall,
  type ToolExecution,
  type ToolExecutionCallbacks,
  type ToolOutputDelta
} from '@mico/agent-core'
import {
  type CodeModePreApprovedDecision,
  type CodeModeToolDescriptor,
  toCamelCaseMethodName
} from '@mico/code-mode'
import type { ToolInterceptors } from '../../ports/tool-contract'
import type { RegisteredAgentTool, ToolExecutionContext } from './contract'
import {
  type PreparedToolCallHandle,
  ToolCallPreparer,
  ToolInterceptorBlockedError,
  type ToolRegistryPreflightResult
} from '../execution/preparation'
import { executePrepared, settleExecution } from '../execution/settlement'
import { executeToolBatch, type ToolBatchDispatch, ToolBatchScheduler } from '../execution/batch'
import { composeToolInterceptors } from '../execution/compose'
import {
  HOOK_SELECTOR_FIELDS,
  preserveHookSelector,
  type ResolvedBeforeToolCall,
  resolveBeforeToolCall,
  snapshotToolCall,
  type ToolHookOptions
} from '../execution/interceptors'
import type { ChatProviderTool } from '@mico/ai-providers'
import {
  type ApprovalMode,
  attenuateApprovalMode,
  attenuateSandboxMode,
  type SandboxMode
} from '@mico/protocol'
import {
  type CachedClassifierVerdict,
  type ClassifierVerdictCache,
  createAttenuatedSessionRules,
  createReadOnlyGrantView,
  rememberDenials,
  resolveApprovalMode,
  SessionApprovalRules,
  type ToolApprovalOutcome,
  type ToolApprovalRequest,
  type ToolPermissionOptions
} from '../../governance/authorization'
import type { SandboxPosture } from '../../governance/sandbox/sandbox-posture'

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
    /** Recheck the caller's lifetime after asynchronous review and before starting effects. */
    executionBlock?: () => string | undefined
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
  readonly executionBlock?: ToolRegistryOptions['executionBlock']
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

function composeRegistryInterceptors(
  parent: ToolInterceptors | undefined,
  child: ToolInterceptors | undefined
): ToolInterceptors | undefined {
  return child ? composeToolInterceptors(parent, child) : parent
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

class ToolRegistry {
  #nestedScheduler?: ToolBatchScheduler
  readonly #tools: Map<string, RegisteredAgentTool>
  readonly #cwd: string
  readonly #options: ToolRegistryOptions
  readonly #classifierDenials: Map<string, string>
  readonly #classifierVerdicts: ClassifierVerdictCache
  readonly #preparer: ToolCallPreparer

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
    this.#preparer = new ToolCallPreparer({
      tools: this.#tools,
      cwd,
      options,
      classifierDenials,
      classifierVerdicts
    })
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
  preflight(call: ToolCall, signal: AbortSignal): Promise<ToolRegistryPreflightResult> {
    return this.#preparer.preflight(call, signal)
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
    if (overrides.executionBlock) {
      const parentBlock = this.#options.executionBlock
      const childBlock = overrides.executionBlock
      childOptions.executionBlock = parentBlock ? () => parentBlock() ?? childBlock() : childBlock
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

  /** Share one admission queue across the RPCs of this nested registry. */
  executeNested(
    call: ToolCall,
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    preApproved?: CodeModePreApprovedDecision
  ): Promise<ToolExecution> {
    this.#nestedScheduler ??= new ToolBatchScheduler()
    return this.#nestedScheduler.executeNext(
      call,
      signal,
      this.dispatch({ signal, onOutputDelta }, preApproved)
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
    const preparation = await this.#preparer.prepare(
      call,
      signal,
      onOutputDelta,
      preResolvedBefore,
      callOptions,
      preApproved?.expectedInput
    )
    const outcome = await executePrepared(
      preparation,
      signal,
      callbacks,
      this.#options.executionBlock
    )
    const execution = await settleExecution(
      this.#cwd,
      this.#options,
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
    return executeToolBatch(request.calls, request.signal, this.dispatch(request))
  }

  private dispatch(
    { signal, onOutputDelta, callbacks, pauseTimer }: Omit<ToolBatchRequest, 'calls'>,
    preApproved?: CodeModePreApprovedDecision
  ): ToolBatchDispatch {
    return {
      isConcurrencySafe: (call) =>
        preApproved?.modifiedInput === undefined && this.isConcurrencySafe(call),
      resolveBefore: this.#options.interceptors?.beforeToolCall
        ? (call) => resolveBeforeToolCall(call, this.#cwd, signal, this.#options)
        : undefined,
      execute: (call, decision) =>
        this.executeCall(call, signal, onOutputDelta, callbacks, decision, pauseTimer, preApproved)
    }
  }
}

export type {
  AfterToolCallContext,
  AfterToolCallModification,
  BeforeToolCallContext,
  BeforeToolCallDecision,
  ToolInterceptors
} from '../../ports/tool-contract'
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
