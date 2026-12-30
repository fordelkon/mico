import type { TelemetryContext, ToolErrorKind, ToolOutputDelta } from '@mico/agent-core'
import type {
  CodeModeMcpDescriptorMeta,
  CodeModePreApprovedDecision,
  CodeModeToolDescriptor,
  ToolExecutionContext,
  ToolInput
} from '@mico/coding-agent/primitives'
import type { JsonValue } from '@mico/ai-providers'
import type {
  ApprovalGrantRequest,
  CodeModeNamespace,
  PermissionSessionRule,
  ToolPermissionData
} from '@mico/protocol'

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

export {
  type CodeModeApprovalPreflight,
  type CodeModeApprovalPromptDecision,
  type CodeModeApprovalPromptHost,
  type CodeModeApprovalPromptOutcome,
  type CodeModeMcpDescriptorMeta,
  type CodeModePreApprovedDecision,
  type CodeModePreflightApprovalRequest,
  type CodeModeToolDescriptor,
  type CodeModeToolSearchOptions,
  type NestedToolCallRequest,
  type NestedToolCallResult,
  type NestedToolCallRunner
}
