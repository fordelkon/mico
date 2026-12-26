import type { UIMessageChunk } from 'ai'
import type { ChatUserMessage, ThinkingSelection } from './chat'
import type { CodeModeExecutionEvent } from './code-mode'
import type { ContextMeasurement } from './context-measurement'
import type { ApprovalMode, PermissionMode, SandboxMode } from './permissions'
import type { SteeringReceipt } from './session'
import type { SubagentStreamEvent } from './subagent'

type TurnTerminalEvent =
  | { type: 'cancelled'; requestId: string }
  | { type: 'error'; requestId: string; message: string; admissionRejected?: true }
  | { type: 'finish'; requestId: string }

type ToolOutputNestedCall = {
  toolCallId: string
  toolName: string
  phase: 'start' | 'delta' | 'end' | 'paused_approval'
  isError?: boolean
  durationMs?: number
  summary?: string
}

/** Ephemeral output emitted while a workspace tool is still executing. */
type ToolOutputDeltaData = {
  toolCallId: string
  toolName: string
  stream: 'preview' | 'stderr' | 'stdout'
  delta: string
  parentToolCallId?: string
  nestedCall?: ToolOutputNestedCall
}

type TurnStreamEvent =
  | { type: 'chunk'; requestId: string; chunk: UIMessageChunk }
  | { type: 'steering'; requestId: string; receipt: SteeringReceipt }
  | { type: 'context-measurement'; requestId: string; measurement: ContextMeasurement }
  | { type: 'code-mode'; requestId: string; event: CodeModeExecutionEvent }
  | { type: 'subagent'; requestId: string; event: SubagentStreamEvent }
  | {
      type: 'retry'
      requestId: string
      attempt: number
      maxAttempts: number
      retryDelayMs: number
    }
  | TurnTerminalEvent

type TurnStartRequest = {
  requestId: string
  sessionId: string
  userMessage: ChatUserMessage
  thinkingEffort?: ThinkingSelection
  permissionMode?: PermissionMode
  sandboxMode?: SandboxMode
  approvalMode?: ApprovalMode
  retry?: boolean
  retryRunId?: string
}

export type {
  ToolOutputDeltaData,
  ToolOutputNestedCall,
  TurnStartRequest,
  TurnStreamEvent,
  TurnTerminalEvent
}
