import type { JsonObject, ProviderMetadata, ProviderStreamChunk } from '@mico/protocol'
import type { FauxContentPart } from './script'

type ChunkIdGenerator = {
  nextPartId: (prefix: string) => string
  nextToolCallId: () => string
}

function splitText(text: string, chunkSize?: number): string[] {
  if (!text) return []
  if (chunkSize === undefined || !Number.isFinite(chunkSize) || chunkSize < 1) return [text]
  const step = Math.floor(chunkSize)
  const slices: string[] = []
  for (let index = 0; index < text.length; index += step) {
    slices.push(text.slice(index, index + step))
  }
  return slices
}

function buildContentChunks(
  content: readonly FauxContentPart[],
  ids: ChunkIdGenerator,
  chunkSize?: number
): ProviderStreamChunk[] {
  const chunks: ProviderStreamChunk[] = []
  for (const part of content) {
    if (part.type === 'text') {
      if (!part.text) continue
      const id = ids.nextPartId('text')
      chunks.push({ type: 'text-start', id })
      for (const delta of splitText(part.text, chunkSize)) {
        chunks.push({ type: 'text-delta', id, delta })
      }
      chunks.push({ type: 'text-end', id })
      continue
    }

    if (part.type === 'thinking') {
      let providerMetadata: ProviderMetadata | undefined
      if (part.signature !== undefined || part.redacted !== undefined) {
        const fauxMeta: JsonObject = {}
        if (part.signature !== undefined) fauxMeta.signature = part.signature
        if (part.redacted !== undefined) fauxMeta.redacted = part.redacted
        providerMetadata = { faux: fauxMeta }
      }
      if (!part.text && !providerMetadata) continue
      const id = ids.nextPartId('reasoning')
      chunks.push({ type: 'reasoning-start', id })
      for (const delta of splitText(part.text, chunkSize)) {
        chunks.push({ type: 'reasoning-delta', id, delta })
      }
      chunks.push(
        providerMetadata
          ? { type: 'reasoning-end', id, providerMetadata }
          : { type: 'reasoning-end', id }
      )
      continue
    }

    if (part.type === 'tool-call') {
      const toolCallId = part.toolCallId ?? ids.nextToolCallId()
      const argumentsJson = JSON.stringify(part.input)
      chunks.push({ type: 'tool-input-start', toolCallId, toolName: part.toolName })
      for (const inputTextDelta of splitText(argumentsJson, chunkSize)) {
        chunks.push({ type: 'tool-input-delta', toolCallId, inputTextDelta })
      }
      chunks.push({
        type: 'tool-input-available',
        toolCallId,
        toolName: part.toolName,
        input: part.input
      })
      continue
    }

    const toolCallId = part.toolCallId ?? ids.nextToolCallId()
    chunks.push({ type: 'tool-input-start', toolCallId, toolName: part.toolName })
    for (const inputTextDelta of splitText(part.rawInput, chunkSize)) {
      chunks.push({ type: 'tool-input-delta', toolCallId, inputTextDelta })
    }
    chunks.push({
      type: 'tool-input-error',
      toolCallId,
      toolName: part.toolName,
      input: part.rawInput,
      errorText: part.errorText
    })
  }
  return chunks
}

export type { ChunkIdGenerator }
export { buildContentChunks, splitText }
