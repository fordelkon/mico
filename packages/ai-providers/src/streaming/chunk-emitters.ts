import type { ProviderMetadata, ProviderStreamChunk } from '@mico/protocol'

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

type TextChunkEmitter = {
  emitDelta: (delta: string) => ProviderStreamChunk[]
  finish: () => ProviderStreamChunk[]
}

function createTextChunkEmitter(createId: () => string): TextChunkEmitter {
  let id: string | undefined

  return {
    emitDelta: (delta) => {
      if (!delta) return []

      if (!id) {
        id = createId()
        return [
          { type: 'text-start', id },
          { type: 'text-delta', id, delta }
        ]
      }

      return [{ type: 'text-delta', id, delta }]
    },
    finish: () => {
      if (!id) return []
      const closingId = id
      id = undefined
      return [{ type: 'text-end', id: closingId }]
    }
  }
}

/**
 * Pairs the reasoning and text emitters for linear protocols and owns their one
 * ordering invariant: reasoning closes before text opens. Adapters report
 * reasoning and answer text without knowing about start/end chunk lifecycles.
 */
type StreamSequencer = {
  emitReasoning: (delta: string, providerMetadata?: ProviderMetadata) => ProviderStreamChunk[]
  emitText: (delta: string) => ProviderStreamChunk[]
  finish: (providerMetadata?: ProviderMetadata) => ProviderStreamChunk[]
}

function createStreamSequencer(createId: () => string): StreamSequencer {
  const reasoning = createReasoningChunkEmitter(createId)
  const text = createTextChunkEmitter(createId)
  let finished = false
  return {
    emitReasoning: (delta, providerMetadata) => reasoning.emitDelta(delta, providerMetadata),
    emitText: (delta) => [...reasoning.finish(), ...text.emitDelta(delta)],
    finish: (providerMetadata) => {
      if (finished) return []
      finished = true
      return [...reasoning.finish(providerMetadata), ...text.finish()]
    }
  }
}

export type { ReasoningChunkEmitter }
export { createReasoningChunkEmitter, createStreamSequencer, createTextChunkEmitter }
