import type { JsonObject, JsonValue, ProviderMetadata } from './json'
import type { ToolOutputDeltaData } from './tool-output'

/** Closed union of incremental stream chunks emitted by Layer 0 (`@mico/ai-providers`). */
type ProviderStreamChunk =
  | { type: 'text-start'; id: string; providerMetadata?: ProviderMetadata }
  | { type: 'text-delta'; id: string; delta: string; providerMetadata?: ProviderMetadata }
  | { type: 'text-end'; id: string; providerMetadata?: ProviderMetadata }
  | { type: 'reasoning-start'; id: string; providerMetadata?: ProviderMetadata }
  | { type: 'reasoning-delta'; id: string; delta: string; providerMetadata?: ProviderMetadata }
  | { type: 'reasoning-end'; id: string; providerMetadata?: ProviderMetadata }
  | { type: 'tool-input-start'; toolCallId: string; toolName: string; dynamic?: boolean }
  | { type: 'tool-input-delta'; toolCallId: string; inputTextDelta: string }
  | {
      type: 'tool-input-available'
      toolCallId: string
      toolName: string
      input: JsonObject
      dynamic?: boolean
    }
  | {
      type: 'tool-input-error'
      toolCallId: string
      toolName: string
      input: JsonValue
      errorText: string
      dynamic?: boolean
    }

/** Stream chunks emitted by Layer 1 (`@mico/agent-core`), extending provider chunks with tool settlements. */
type AgentStreamChunk =
  | ProviderStreamChunk
  | { type: 'tool-output-available'; toolCallId: string; output: string; dynamic?: boolean }
  | { type: 'tool-output-error'; toolCallId: string; errorText: string; dynamic?: boolean }
  | { type: 'data-tool-output-delta'; id?: string; transient?: boolean; data: ToolOutputDeltaData }

/** Full turn stream chunk union delivered over desktop IPC (`TurnStreamEvent`). */
type TurnStreamChunk =
  | AgentStreamChunk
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

export type { AgentStreamChunk, ProviderStreamChunk, TurnStreamChunk }
