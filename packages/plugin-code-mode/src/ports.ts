import type { TelemetryContext, ToolErrorKind, ToolOutputDelta } from '@mico/agent-core'
import type {
  CodeModeMcpDescriptorMeta,
  CodeModePreApprovedDecision,
  CodeModeToolDescriptor,
  ToolExecutionContext,
  ToolInput
} from '@mico/coding-agent/primitives'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import type {
  ApprovalGrantRequest,
  CodeModeEpochPhase,
  CodeModeNamespace,
  PermissionSessionRule,
  ToolPermissionData
} from '@mico/protocol'

const MAX_CODE_MODE_STORE_KEY_BYTES = 64 * 1024
const MAX_CODE_MODE_STORE_KEYS = 64
const MAX_CODE_MODE_STORE_TOTAL_BYTES = 512 * 1024

type CodeModePreflightApprovalRequest = Pick<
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

type CodeModeApprovalPromptDecision =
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

type CodeModeApprovalPromptOutcome = boolean | CodeModeApprovalPromptDecision

/**
 * Structural host interface matching `ToolRegistry.promptApproval` so `RunCode`
 * stays decoupled from any concrete tool registry implementation.
 */
interface CodeModeApprovalPromptHost {
  readonly cwd: string
  promptApproval(
    request: CodeModePreflightApprovalRequest,
    signal: AbortSignal,
    wait?: ToolExecutionContext['approvalWait']
  ): Promise<CodeModeApprovalPromptOutcome | null>
}

/** Pure read-only authorization check performed before tearing down or resuming a Code Mode worker. */
type CodeModeApprovalPreflight =
  | {
      readonly status: 'allow'
      readonly decision?: string
      readonly reason?: string
      readonly modifiedInput?: ToolInput
    }
  | {
      readonly status: 'block'
      readonly reason: string
      readonly errorKind: ToolErrorKind
    }
  | {
      readonly status: 'needs_approval'
      readonly reason: string
      readonly toolName: string
      readonly input: ToolInput
      readonly request?: CodeModePreflightApprovalRequest
      readonly hardline?: boolean
    }

type NestedToolCallRequest = {
  readonly parentToolCallId: string
  readonly toolCallId?: string
  readonly toolName: string
  readonly input: ToolInput
  readonly signal: AbortSignal
  readonly preApproved?: CodeModePreApprovedDecision
  readonly onOutputDelta?: (delta: ToolOutputDelta) => void
  readonly telemetry?: TelemetryContext
  readonly seq?: number
  readonly namespace?: CodeModeNamespace
  readonly method?: string
}

type NestedToolCallResult = {
  readonly toolCallId: string
  readonly toolName: string
  readonly output: string
  readonly structuredContent?: JsonValue
  readonly details?: JsonValue
  readonly isError: boolean
  readonly errorKind?: ToolErrorKind
  readonly durationMs: number
  readonly rawBytes: number
  readonly effectiveInput?: ToolInput
}

type CodeModeToolSearchOptions = {
  readonly namespace?: CodeModeNamespace
  readonly serverName?: string
  readonly readOnly?: boolean
  readonly limit?: number
}

/**
 * Leaf runner interface decoupling Code Mode scripts and `NestedToolCallRunner`
 * implementations from concrete `ToolRegistry` internals.
 */
interface NestedToolCallRunner {
  listDescriptors(): readonly CodeModeToolDescriptor[] | Promise<readonly CodeModeToolDescriptor[]>
  /** Search the invoking script's binding snapshot. Invocation still revalidates permissions. */
  searchTools(
    query?: string,
    options?: CodeModeToolSearchOptions,
    catalog?: readonly CodeModeToolDescriptor[]
  ): readonly CodeModeToolDescriptor[] | Promise<readonly CodeModeToolDescriptor[]>
  describeTool(
    nameOrRef: string,
    catalog?: readonly CodeModeToolDescriptor[]
  ): CodeModeToolDescriptor | undefined | Promise<CodeModeToolDescriptor | undefined>
  preflight(request: NestedToolCallRequest): Promise<CodeModeApprovalPreflight>
  invoke(request: NestedToolCallRequest): Promise<NestedToolCallResult>
}

type CodeModeStoreMutation =
  | { readonly op: 'set'; readonly key: string; readonly value: JsonValue }
  | { readonly op: 'delete'; readonly key: string }

/**
 * Branch-scoped persistent key-value store port for Code Mode scripts.
 * Enforces bounded storage: max 64 KiB per key, max 64 keys, and max 512 KiB per branch.
 * Mutations are buffered per invocation and committed atomically via `applyBatch` on success only.
 */
interface CodeModeStorePort {
  get(key: string): JsonValue | undefined | Promise<JsonValue | undefined>
  set(key: string, value: JsonValue): void | Promise<void>
  delete(key: string): boolean | Promise<boolean>
  keys(prefix?: string): readonly string[] | Promise<readonly string[]>
  snapshot(): Readonly<Record<string, JsonValue>> | Promise<Readonly<Record<string, JsonValue>>>
  applyBatch(mutations: readonly CodeModeStoreMutation[]): void | Promise<void>
}

type CodeModeStoredReplayEntry = {
  readonly seq: number
  /** Legacy records only have request order (seq). New records retain reply order as well. */
  readonly deliverySeq?: number
  readonly requestDigest: string
  readonly requestJson: JsonObject
  readonly value: JsonValue
  readonly isError: boolean
}

type CodeModeStoredReplayRecord = {
  readonly runId: string
  readonly phase: CodeModeEpochPhase
  readonly epoch: number
  readonly fingerprint: string
  readonly seed: number
  readonly baseEpochMs: number
  readonly entries: readonly CodeModeStoredReplayEntry[]
  readonly taint: {
    readonly privateRead: boolean
    readonly untrustedIngested: boolean
  }
  readonly updatedAt: number
}

/** Durable persistence port for Code Mode `cm_log` replay state across crash recovery. */
interface CodeModeReplayStorePort {
  load(
    runId: string
  ): CodeModeStoredReplayRecord | null | Promise<CodeModeStoredReplayRecord | null>
  save(record: CodeModeStoredReplayRecord): void | Promise<void>
  delete(runId: string): void | Promise<void>
}

export {
  type CodeModeApprovalPreflight,
  type CodeModeApprovalPromptDecision,
  type CodeModeApprovalPromptHost,
  type CodeModeApprovalPromptOutcome,
  type CodeModeMcpDescriptorMeta,
  type CodeModePreApprovedDecision,
  type CodeModePreflightApprovalRequest,
  type CodeModeReplayStorePort,
  type CodeModeStoredReplayEntry,
  type CodeModeStoredReplayRecord,
  type CodeModeStoreMutation,
  type CodeModeStorePort,
  type CodeModeToolDescriptor,
  type CodeModeToolSearchOptions,
  MAX_CODE_MODE_STORE_KEY_BYTES,
  MAX_CODE_MODE_STORE_KEYS,
  MAX_CODE_MODE_STORE_TOTAL_BYTES,
  type NestedToolCallRequest,
  type NestedToolCallResult,
  type NestedToolCallRunner
}
