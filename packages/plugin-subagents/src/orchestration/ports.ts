import { createHash } from 'node:crypto'
import type {
  ToolBatchRequest,
  ToolCall,
  ToolErrorKind,
  ToolExecution,
  ToolExecutionCallbacks,
  ToolOutputDelta
} from '@mico/agent-core'
import {
  type BashCommandAnalyzer,
  type CodeModePreApprovedDecision,
  type CodeModeToolDescriptor,
  composeToolInterceptors,
  estimatePreparedContextTokens,
  type McpStubToolDescriptor,
  type ObservationStoreMeta,
  type RegisteredAgentTool,
  type ToolExecutionContext,
  ToolExecutionFailureError,
  type ToolInput,
  type ToolInterceptors
} from '@mico/coding-agent/primitives'
import type {
  ChatProviderMessage,
  ChatProviderStreamInput,
  ChatProviderTool,
  JsonObject,
  ThinkingSelection
} from '@mico/ai-providers'
import {
  type ApprovalGrantRequest,
  type ApprovalMode,
  attenuateApprovalMode,
  type IfcTaintFlags,
  type OsSandboxBackend,
  type PermissionSessionRule,
  type SandboxMode,
  type SandboxNetworkPolicy,
  type ToolPermissionData
} from '@mico/protocol'

/**
 * Local workspace observation tools whose tool results may be inherited in a forked
 * parent prefix and require independent verification on assigned targets.
 */
const LOCAL_OBSERVATION_TOOLS: ReadonlySet<string> = new Set([
  'Read',
  'Glob',
  'Grep',
  'Bash',
  'RunCode',
  'RunToolProgram'
])

/**
 * Blocked-by-interceptor error extending `@mico/coding-agent/primitives`'s
 * `ToolExecutionFailureError` with `errorKind: 'blocked'` so host tool registries
 * classify delegation hook rejections identically without cross-package class coupling.
 */
class ToolInterceptorBlockedError extends ToolExecutionFailureError {
  constructor(message: string) {
    super(message, { errorKind: 'blocked' })
    this.name = 'ToolInterceptorBlockedError'
  }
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

type SubagentSandboxPosture = {
  engine: OsSandboxBackend
  unavailableBackend?: Exclude<OsSandboxBackend, 'none'> | 'auto'
  mode: SandboxMode
  networkPolicy: SandboxNetworkPolicy
  failClosed: boolean
  allowlistDomains: readonly string[]
  inWorktree: boolean
}

/** Structural MCP tool descriptor satisfied directly by host MCP tool entries. */
type SubagentMcpTool = McpStubToolDescriptor

/**
 * Structural shell analyzer port satisfied directly by host shell analyzers
 * plus optional zero-local-read and verification-command hooks.
 */
interface SubagentShellAnalyzer extends BashCommandAnalyzer {
  /** Optional predicate distinguishing Bash commands that read no local files for IFC taint. */
  readonly isZeroLocalRead?: (command: string) => boolean
  /** Optional predicate identifying successful Bash verification inputs that clear edit reminders. */
  readonly isVerificationInput?: (input: JsonObject) => boolean
}

interface SubagentPrepareTurnToolContext {
  readonly observations?: SubagentObservationStore
  readonly definitions: readonly ChatProviderTool[]
  readonly historyBudgets: ReadonlyMap<string, number>
}

interface SubagentPrepareTurnInputRequest {
  readonly history: readonly ChatProviderMessage[]
  readonly prepareMessages: (
    history: readonly ChatProviderMessage[],
    mapHistoryIndex?: (originalIndex: number) => number
  ) => ChatProviderMessage[]
  readonly toolContext?: SubagentPrepareTurnToolContext
  readonly toolsAllowed?: boolean
  readonly applicationInputBudgetTokens?: number | false
  readonly thinkingEffort: ThinkingSelection
  readonly signal: AbortSignal
}

interface SubagentPrepareTurnInputResult {
  readonly request: ChatProviderStreamInput
  readonly measurement: {
    readonly estimatedInputTokens: number
  }
}

type SubagentPrepareTurnInput = (
  input: SubagentPrepareTurnInputRequest
) => SubagentPrepareTurnInputResult

/**
 * Structural observation store port satisfied directly by host observation stores.
 * Hosts wiring `createObservationStore` may also bind worker-local
 * `createReadToolResultTool` and `prepareTurnInput` closures so concrete observation
 * projection and `ReadToolResult` retrieval work without type assertions.
 */
interface SubagentObservationStore {
  storeExternal(text: string, meta?: ObservationStoreMeta): string
  get?(handle: string): string | undefined
  has?(handle: string): boolean
  createReadToolResultTool?(): RegisteredAgentTool
  prepareTurnInput?(request: SubagentPrepareTurnInputRequest): SubagentPrepareTurnInputResult
}

function computeSubagentObservationHandle(text: string): string {
  return createHash('sha256').update(text, 'utf16le').digest('hex').slice(0, 24)
}

/**
 * Minimal in-memory `SubagentObservationStore` used when no host `createObservationStore`
 * callback is provided (e.g., standalone subagents execution).
 */
function createInMemorySubagentObservationStore(): SubagentObservationStore {
  const outputs = new Map<string, string>()
  return {
    storeExternal(text: string): string {
      const handle = computeSubagentObservationHandle(text)
      if (!outputs.has(handle)) {
        outputs.set(handle, text)
      }
      return handle
    },
    get(handle: string): string | undefined {
      return outputs.get(handle)
    },
    has(handle: string): boolean {
      return outputs.has(handle)
    }
  }
}

/**
 * Minimal kernel-only fallback turn-input projector used when neither a host
 * `prepareTurnInput` callback nor a store-bound `prepareTurnInput` is supplied.
 */
function defaultPrepareSubagentTurnInput(
  input: SubagentPrepareTurnInputRequest
): SubagentPrepareTurnInputResult {
  input.signal.throwIfAborted()
  const messages = input.prepareMessages(input.history)
  const request: ChatProviderStreamInput = {
    messages,
    thinkingEffort: input.thinkingEffort,
    signal: input.signal
  }
  if (input.toolContext && input.toolsAllowed !== false) {
    request.tools = input.toolContext.definitions
  }
  const measurement = estimatePreparedContextTokens(request.messages, request.tools)
  return { request, measurement }
}

type SubagentAttenuatedChildRegistryOptions = {
  readonly executionBlock?: () => string | undefined
  readonly cwd?: string
  readonly approvalMode?: ApprovalMode
  readonly sandboxMode?: SandboxMode
  readonly mcpGate?: (serverId: string, toolName: string) => boolean
  readonly subagentRunId?: string
  readonly workerId?: string
  readonly role?: string
  readonly parentToolCallId?: string
  readonly interceptors?: ToolInterceptors
  readonly toolOverrides?: readonly RegisteredAgentTool[]
  readonly dontAsk?: boolean
  readonly disableAutoClassifier?: boolean
}

type SubagentBoundRegistryOptions = SubagentAttenuatedChildRegistryOptions & {
  readonly activeToolNames?: readonly string[]
}

type SubagentToolApprovalRequest = Pick<
  ToolPermissionData,
  | 'toolCallId'
  | 'toolName'
  | 'cwd'
  | 'reason'
  | 'input'
  | 'intent'
  | 'suggestedSessionRule'
  | 'suggestedGrant'
  | 'allowEditInput'
  | 'mcp'
  | 'sandboxMode'
  | 'approvalMode'
  | 'containment'
  | 'classifierVerdict'
>

type SubagentToolApprovalDecision =
  | {
      readonly approved: true
      readonly modifiedInput?: ToolInput
      readonly sessionRule?: PermissionSessionRule
      readonly grant?: ApprovalGrantRequest
    }
  | {
      readonly approved: false
      readonly feedback?: string
    }

type SubagentToolApprovalOutcome = boolean | SubagentToolApprovalDecision

type SubagentToolPreflightResult =
  | {
      readonly status: 'allow'
      readonly snapshot: ToolCall
      readonly decision: string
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
      readonly request: SubagentToolApprovalRequest
      readonly reason: string
    }

type SubagentToolExecuteOptions = {
  readonly preApproved?: CodeModePreApprovedDecision
  readonly pauseTimer?: (reason: string) => () => void
}

/**
 * Structural tool registry port satisfied directly by concrete host `ToolRegistry`
 * implementations with zero adapter boilerplate.
 */
interface SubagentToolRegistry {
  readonly cwd: string
  readonly deniedReadPaths?: readonly string[]
  readonly approvalMode: ApprovalMode
  readonly sandboxPosture?: SubagentSandboxPosture
  readonly definitions: readonly ChatProviderTool[]
  readonly codeModeDescriptors?: readonly CodeModeToolDescriptor[]
  withAdditionalDeniedReadPaths(paths: readonly string[] | undefined): SubagentToolRegistry
  withActiveTools?(
    names: readonly string[],
    toolOverrides?: readonly RegisteredAgentTool[]
  ): SubagentToolRegistry
  createAttenuatedChild(
    activeToolNames: readonly string[],
    overrides?: SubagentAttenuatedChildRegistryOptions
  ): SubagentToolRegistry
  createBoundRegistry(
    tools: readonly RegisteredAgentTool[],
    overrides?: SubagentBoundRegistryOptions
  ): SubagentToolRegistry
  executeBatch(request: ToolBatchRequest): Promise<ToolExecution[]>
  isConcurrencySafe?(call: Pick<ToolCall, 'toolName' | 'input'>): boolean
  preflight?(call: ToolCall, signal: AbortSignal): Promise<SubagentToolPreflightResult>
  execute?(
    call: ToolCall,
    signal: AbortSignal,
    onOutputDelta?: (delta: ToolOutputDelta) => void,
    callbacks?: ToolExecutionCallbacks,
    executionOptions?: SubagentToolExecuteOptions
  ): Promise<ToolExecution>
  promptApproval?(
    request: SubagentToolApprovalRequest,
    signal: AbortSignal,
    wait?: ToolExecutionContext['approvalWait']
  ): Promise<SubagentToolApprovalOutcome | null>
}

interface SubagentChildRunCodeBuildContext {
  readonly innerRegistry: SubagentToolRegistry
  readonly allowedTools: readonly string[]
  readonly mcpToolCatalog?: readonly SubagentMcpTool[]
  readonly mcpGatePredicate?: (serverId: string, toolName: string) => boolean
  readonly dontAsk?: boolean
  readonly getWorkerTaint: () => IfcTaintFlags
  readonly observeWorkerTaint: (summary: IfcTaintFlags) => void
  readonly onSpillObservation: (fullOutput: string) => { readonly handle?: string } | undefined
}

type SubagentChildRunCodeToolFactory = (
  context: SubagentChildRunCodeBuildContext
) => RegisteredAgentTool | undefined

export {
  composeRegistryInterceptors,
  createInMemorySubagentObservationStore,
  defaultPrepareSubagentTurnInput,
  LOCAL_OBSERVATION_TOOLS,
  resolveChildApprovalMode,
  ToolInterceptorBlockedError
}
export type {
  SubagentAttenuatedChildRegistryOptions,
  SubagentBoundRegistryOptions,
  SubagentChildRunCodeBuildContext,
  SubagentChildRunCodeToolFactory,
  SubagentMcpTool,
  SubagentObservationStore,
  SubagentPrepareTurnInput,
  SubagentPrepareTurnInputRequest,
  SubagentPrepareTurnInputResult,
  SubagentPrepareTurnToolContext,
  SubagentSandboxPosture,
  SubagentShellAnalyzer,
  SubagentToolApprovalDecision,
  SubagentToolApprovalOutcome,
  SubagentToolApprovalRequest,
  SubagentToolExecuteOptions,
  SubagentToolPreflightResult,
  SubagentToolRegistry
}
