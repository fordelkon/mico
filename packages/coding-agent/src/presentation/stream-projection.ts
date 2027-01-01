import type { AgentEvent } from '@mico/agent-core'
import type { TurnStreamChunk } from '@mico/protocol'

/** Projects protocol-neutral Layer 1 `AgentEvent` updates into UI wire `TurnStreamChunk` frames. */
function projectAgentEventToTurnChunk(event: AgentEvent): TurnStreamChunk | null {
  const metadata =
    'providerMetadata' in event && event.providerMetadata !== undefined
      ? { providerMetadata: event.providerMetadata }
      : undefined
  switch (event.type) {
    case 'text_start':
      return { type: 'text-start', id: event.id, ...metadata }
    case 'text_delta':
      return { type: 'text-delta', id: event.id, delta: event.delta, ...metadata }
    case 'text_end':
      return { type: 'text-end', id: event.id, ...metadata }
    case 'thinking_start':
      return { type: 'reasoning-start', id: event.id, ...metadata }
    case 'thinking_delta':
      return { type: 'reasoning-delta', id: event.id, delta: event.delta, ...metadata }
    case 'thinking_end':
      return { type: 'reasoning-end', id: event.id, ...metadata }
    case 'tool_input_start':
      return {
        type: 'tool-input-start',
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        dynamic: true
      }
    case 'tool_input_delta':
      return {
        type: 'tool-input-delta',
        toolCallId: event.toolCallId,
        inputTextDelta: event.delta
      }
    case 'tool_call':
      return {
        type: 'tool-input-available',
        toolCallId: event.call.toolCallId,
        toolName: event.call.toolName,
        input: event.call.input,
        dynamic: true
      }
    case 'tool_call_error':
      return {
        type: 'tool-input-error',
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.input,
        errorText: event.errorText,
        dynamic: true
      }
    case 'tool_execution_update':
      return {
        type: 'data-tool-output-delta',
        data: event.delta
      }
    case 'tool_execution_end': {
      const { result } = event.execution
      if (result.isError) {
        return {
          type: 'tool-output-error',
          toolCallId: result.toolCallId,
          errorText: result.output,
          dynamic: true
        }
      }
      return {
        type: 'tool-output-available',
        toolCallId: result.toolCallId,
        output: result.output,
        dynamic: true
      }
    }
    default:
      return null
  }
}

export { projectAgentEventToTurnChunk }
