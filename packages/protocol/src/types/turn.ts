import type { UIMessageChunk } from 'ai'
import type { ChatUserMessage, ThinkingSelection } from './chat'
import type { ContextMeasurement } from './context-measurement'
import type { PermissionMode } from './permissions'
import type { SteeringReceipt } from './session'

type TurnTerminalEvent =
  | { type: 'cancelled'; requestId: string }
  | { type: 'error'; requestId: string; message: string; admissionRejected?: true }
  | { type: 'finish'; requestId: string }

/** Ephemeral output emitted while a workspace tool is still executing. */
type ToolOutputDeltaData = {
  toolCallId: string
  toolName: string
  stream: 'preview' | 'stderr' | 'stdout'
  delta: string
}

type TurnStreamEvent =
  | { type: 'chunk'; requestId: string; chunk: UIMessageChunk }
  | { type: 'steering'; requestId: string; receipt: SteeringReceipt }
  | { type: 'context-measurement'; requestId: string; measurement: ContextMeasurement }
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
  retry?: boolean
  retryRunId?: string
}

export type { ToolOutputDeltaData, TurnStartRequest, TurnStreamEvent, TurnTerminalEvent }
