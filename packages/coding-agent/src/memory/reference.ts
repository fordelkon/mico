import type { ChatProviderMessage } from '@mico/ai-providers'
import { MemoryVersionSchema } from './schema'

function version(text: string) {
  try {
    const { scope, key, revision } = MemoryVersionSchema.parse(JSON.parse(text))
    return { id: `${scope}/${key}`, revision }
  } catch {
    // Older hosts may supply unstructured context or historical tool results.
    return undefined
  }
}

/** Avoid reasserting a captured summary after the agent has replaced or deleted it. */
function currentMemoryReference(index: string, history: readonly ChatProviderMessage[]): string {
  if (!index) return ''
  const committed = new Map<string, number>()
  for (const message of history) {
    if (message.role !== 'tool') continue
    for (const result of message.parts) {
      if (
        result.isError ||
        (result.toolName !== 'RememberMemory' && result.toolName !== 'ForgetMemory')
      )
        continue
      const receipt = version(result.output)
      if (receipt)
        committed.set(receipt.id, Math.max(committed.get(receipt.id) ?? 0, receipt.revision))
    }
  }
  if (!committed.size) return index
  return index
    .split('\n')
    .filter((line) => {
      const summary = version(line)
      return !summary || summary.revision >= (committed.get(summary.id) ?? 0)
    })
    .join('\n')
}

export { currentMemoryReference }
