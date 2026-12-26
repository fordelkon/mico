import type { IpcResult, SerializedIpcError } from '../ipc-result'
import type { CodeModeExecutionEvent } from './code-mode'
import type { JsonValue } from './json'
import type { PermissionResponse, ToolPermissionData } from './permissions'
import type { TurnSteerRequest } from './session'
import type { SubagentControlCommand, SubagentStreamEvent } from './subagent'
import type { TurnStartRequest, TurnStreamEvent } from './turn'

const AGENT_HOST_PROTOCOL_VERSION = 1 as const

type AgentHostProtocolVersion = typeof AGENT_HOST_PROTOCOL_VERSION

/** Bidirectional commands sent from a desktop/CLI client to an AgentHost process. */
type AgentHostCommand =
  | { type: 'ping'; id: string }
  | { type: 'turn.start'; id: string; payload: TurnStartRequest }
  | { type: 'turn.cancel'; id: string; sessionId: string; requestId: string }
  | { type: 'turn.steer'; id: string; payload: TurnSteerRequest }
  | { type: 'permission.respond'; id: string; payload: PermissionResponse }
  | { type: 'subagent.control'; id: string; payload: SubagentControlCommand }
  | { type: 'shutdown'; id: string; reason?: string }

/** Bidirectional events emitted from an AgentHost process back to its client. */
type AgentHostEvent =
  | { type: 'ready'; protocolVersion: AgentHostProtocolVersion }
  | { type: 'pong'; id: string }
  | { type: 'command.result'; id: string; result: IpcResult<JsonValue> }
  | { type: 'turn.event'; sessionId: string; event: TurnStreamEvent }
  | { type: 'permission.request'; sessionId: string; requestId: string; data: ToolPermissionData }
  | { type: 'subagent.event'; sessionId: string; event: SubagentStreamEvent }
  | { type: 'code_mode.event'; sessionId: string; event: CodeModeExecutionEvent }
  | { type: 'host.error'; error: SerializedIpcError; fatal?: boolean }

export type { AgentHostCommand, AgentHostEvent, AgentHostProtocolVersion }
export { AGENT_HOST_PROTOCOL_VERSION }
