import type { ChatProviderMessage } from '@mico/ai-providers'
import { redactSecrets } from '@mico/coding-agent'
import type { SubagentTranscriptPart } from '@shared/ipc/schemas/agents'

/** User-role messages also contain private harness instructions. Only replay confirmed sends. */
function subagentTranscript(
  messages: readonly ChatProviderMessage[],
  sent: readonly string[] = []
): SubagentTranscriptPart[] {
  const parts: SubagentTranscriptPart[] = []
  const instructions = sent.map((text) => redactSecrets(text).text)
  let remaining = 128 * 1024
  for (let i = messages.length - 1; i >= 0 && parts.length < 200 && remaining > 0; i--) {
    const message = messages[i]
    if (message.role === 'system') continue
    if (message.role === 'user') {
      // Match only a complete, single-part send. The rendered string comes from the event.
      const part = message.parts[0]
      if (!instructions.length || message.parts.length !== 1 || part?.type !== 'text') continue
      const index = instructions.lastIndexOf(redactSecrets(part.text).text)
      if (index < 0) continue
      const [instruction] = instructions.splice(index, 1)
      const text = instruction.slice(0, Math.min(remaining, 4_096))
      parts.push({ kind: 'instruction', text })
      remaining -= text.length
      continue
    }
    for (const part of message.parts.toReversed()) {
      if (parts.length >= 200 || remaining <= 0) break
      if (part.type === 'tool-call') continue
      if (
        part.type === 'reasoning' &&
        (part.redacted ||
          Object.values(part.providerMetadata ?? {}).some(
            (metadata) => metadata.redacted || metadata.redactedData
          ))
      ) {
        continue
      }
      const source = part.type === 'tool-result' ? part.toolName : part.text
      if (!source?.trim()) continue
      const cleaned = redactSecrets(source).text
      const limit = Math.min(remaining, 32_768)
      const text = cleaned.length > limit ? cleaned.slice(0, limit - 1) + '…' : cleaned
      remaining -= text.length
      parts.push(
        part.type === 'tool-result'
          ? { kind: 'tool', text, isError: part.isError, toolCallId: part.toolCallId }
          : { kind: part.type, text }
      )
    }
  }
  return parts.reverse()
}

export { subagentTranscript }
