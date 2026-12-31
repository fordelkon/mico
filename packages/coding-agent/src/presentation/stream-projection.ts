import type { AgentEvent } from '@mico/agent-core'
import type { TurnStreamChunk } from '@mico/protocol'

/** Projects protocol-neutral Layer 1 `AgentEvent` updates into UI wire `TurnStreamChunk` frames. */
function projectAgentEventToTurnChunk(event: AgentEvent): TurnStreamChunk | null {
  switch (event.type) {
    case 'text_start':
      return event.providerMetadata !== undefined
        ? { type: 'text-start', id: event.id, providerMetadata: event.providerMetadata }
        : { type: 'text-start', id: event.id }
    case 'text_delta':
      return event.providerMetadata !== undefined
        ? {
            type: 'text-delta',
            id: event.id,
            delta: event.delta,
            providerMetadata: event.providerMetadata
          }
        : { type: 'text-delta', id: event.id, delta: event.delta }
    case 'text_end':
      return event.providerMetadata !== undefined
        ? { type: 'text-end', id: event.id, providerMetadata: event.providerMetadata }
        : { type: 'text-end', id: event.id }
    case 'thinking_start':
      return event.providerMetadata !== undefined
        ? { type: 'reasoning-start', id: event.id, providerMetadata: event.providerMetadata }
        : { type: 'reasoning-start', id: event.id }
    case 'thinking_delta':
      return event.providerMetadata !== undefined
        ? {
            type: 'reasoning-delta',
            id: event.id,
            delta: event.delta,
            providerMetadata: event.providerMetadata
          }
        : { type: 'reasoning-delta', id: event.id, delta: event.delta }
    case 'thinking_end':
      return event.providerMetadata !== undefined
        ? { type: 'reasoning-end', id: event.id, providerMetadata: event.providerMetadata }
        : { type: 'reasoning-end', id: event.id }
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
