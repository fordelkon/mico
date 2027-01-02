import type { JsonObject, JsonValue, ProviderMetadata } from '../primitives/json'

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

export type { ProviderStreamChunk }
