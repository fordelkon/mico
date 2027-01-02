import type { ContextMeasurement } from '../context/measurement'
import type { ApprovalMode, SandboxMode } from '../permissions/permissions'
import type { SubagentStreamEvent } from '../subagents/records'
import type { CodeModeExecutionEvent } from '../tools/code-mode'
import type { ToolOutputDeltaData } from '../tools/output'
import type { ThinkingSelection } from '../reasoning/reasoning'
import type { ChatUserMessage } from './chat'
import type { ProviderStreamChunk } from './provider-stream'

/**
 * The failure vocabulary for a chat turn, shared by the processes that
 * classify, persist, and present it. `process_interrupted` is the literal
 * persisted by recovery; the others are written by the turn orchestration.
 */
const TURN_FAILURE_CODES = [
  'provider_error',
  'step_limit',
  'token_limit',
  'aborted',
  'no_model',
  'process_interrupted'
] as const

type TurnFailureCode = (typeof TURN_FAILURE_CODES)[number]

type TurnFailure = {
  code: TurnFailureCode
  message: string
}

const MAX_STEERING_LENGTH = 8_192
const MAX_STEERING_UPDATES = 32
const STEERING_RECEIPT_STATUSES = ['pending', 'applied', 'expired'] as const

type SteeringReceiptStatus = (typeof STEERING_RECEIPT_STATUSES)[number]

type TurnSteerRequest = {
  sessionId: string
  requestId: string
  id: string
  text: string
}

interface SteeringReceipt extends TurnSteerRequest {
  turnId: string
  turnOrdinal: number
  status: SteeringReceiptStatus
}

/** Full turn stream chunk union delivered over desktop IPC (`TurnStreamEvent`). */
type TurnStreamChunk =
  | ProviderStreamChunk
  | { type: 'tool-output-available'; toolCallId: string; output: string; dynamic?: boolean }
  | { type: 'tool-output-error'; toolCallId: string; errorText: string; dynamic?: boolean }
  | { type: 'data-tool-output-delta'; id?: string; transient?: boolean; data: ToolOutputDeltaData }
  | { type: 'tool-output-denied'; toolCallId: string }
  | { type: 'start'; messageId?: string }
  | {
      type: 'finish'
      finishReason?: 'stop' | 'length' | 'content-filter' | 'tool-calls' | 'error' | 'other'
    }
  | { type: 'error'; errorText: string }
  | { type: 'message-metadata'; messageMetadata: unknown }
  | { type: 'data-tool-permission'; id?: string; transient?: boolean; data: unknown }
  | { type: 'data-steering'; id?: string; transient?: boolean; data: string }

type TurnTerminalEvent =
  | { type: 'cancelled'; requestId: string }
  | { type: 'error'; requestId: string; message: string; admissionRejected?: true }
  | { type: 'finish'; requestId: string }

type TurnStreamEvent =
  | { type: 'chunk'; requestId: string; chunk: TurnStreamChunk }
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

type TurnSource =
  { kind: 'new' } | { kind: 'queued'; itemId: string } | { kind: 'retry'; runId: string }

type TurnStartRequest = {
  requestId: string
  sessionId: string
  userMessage: ChatUserMessage
  thinkingEffort?: ThinkingSelection
  sandboxMode?: SandboxMode
  approvalMode?: ApprovalMode
  source?: TurnSource
}

// A queued item's request ID also deduplicates adds after the row is consumed.
const FOLLOW_UP_PREFIX = 'follow-up:'

function queuedTurnRequestId(itemId: string): string {
  return FOLLOW_UP_PREFIX + itemId
}

/** Reserve queued request IDs for the exact item whose consumption they record. */
function matchesTurnSource({
  requestId,
  source
}: Pick<TurnStartRequest, 'requestId' | 'source'>): boolean {
  return source?.kind === 'queued'
    ? requestId === queuedTurnRequestId(source.itemId)
    : !requestId.startsWith(FOLLOW_UP_PREFIX)
}

export type {
  SteeringReceipt,
  TurnFailure,
  TurnFailureCode,
  TurnSource,
  TurnStartRequest,
  TurnSteerRequest,
  TurnStreamChunk,
  TurnStreamEvent,
  TurnTerminalEvent
}
export {
  MAX_STEERING_LENGTH,
  MAX_STEERING_UPDATES,
  matchesTurnSource,
  queuedTurnRequestId,
  STEERING_RECEIPT_STATUSES,
  TURN_FAILURE_CODES
}
