import type { ChatUserMessage, ThinkingSelection } from './chat'
import type { CodeModeExecutionEvent } from './code-mode'
import type { ContextMeasurement } from './context-measurement'
import type { ApprovalMode, SandboxMode } from './permissions'
import type { SteeringReceipt } from './session'
import type { TurnStreamChunk } from './stream'
import type { SubagentStreamEvent } from './subagent'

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

type TurnStartRequest = {
  requestId: string
  sessionId: string
  userMessage: ChatUserMessage
  thinkingEffort?: ThinkingSelection
  sandboxMode?: SandboxMode
  approvalMode?: ApprovalMode
  source?: TurnSource
}

type TurnSource =
  { kind: 'new' } | { kind: 'queued'; itemId: string } | { kind: 'retry'; runId: string }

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

export { matchesTurnSource, queuedTurnRequestId }
export {
  decodeToolOutputDeltaData,
  MAX_TOOL_OUTPUT_DELTA_CHARS,
  type ToolOutputDeltaData,
  type ToolOutputNestedCall
} from './tool-output'
export type { TurnSource, TurnStartRequest, TurnStreamEvent, TurnTerminalEvent }
