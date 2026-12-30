import type { ProviderMetadata, ProviderStreamChunk } from '../provider/contracts'

type ReasoningChunkEmitter = {
  emitDelta: (delta: string, providerMetadata?: ProviderMetadata) => ProviderStreamChunk[]
  finish: (providerMetadata?: ProviderMetadata) => ProviderStreamChunk[]
}

function createReasoningChunkEmitter(createId: () => string): ReasoningChunkEmitter {
  let id: string | undefined
  let metadata: ProviderMetadata | undefined

  const mergeMetadata = (next: ProviderMetadata | undefined): void => {
    // Some providers stream replay metadata (for example, Anthropic signatures)
    // after reasoning text, so it belongs on the eventual end chunk.
    if (next) metadata = { ...metadata, ...next }
  }

  return {
    emitDelta: (delta, providerMetadata) => {
      mergeMetadata(providerMetadata)
      if (!delta) return []

      if (!id) {
        id = createId()
        return [
          { type: 'reasoning-start', id },
          { type: 'reasoning-delta', id, delta }
        ]
      }

      return [{ type: 'reasoning-delta', id, delta }]
    },
    finish: (providerMetadata) => {
      mergeMetadata(providerMetadata)
      if (!id) {
        metadata = undefined
        return []
      }
      const closingId = id
      const closingMetadata = metadata
      id = undefined
      metadata = undefined
      return closingMetadata
        ? [{ type: 'reasoning-end', id: closingId, providerMetadata: closingMetadata }]
        : [{ type: 'reasoning-end', id: closingId }]
    }
  }
}

export { createReasoningChunkEmitter }
export type { ReasoningChunkEmitter }
