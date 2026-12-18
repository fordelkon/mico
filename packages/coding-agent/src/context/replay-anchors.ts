import { createHash } from 'node:crypto'
import type { ChatProviderMessage, ChatProviderTool } from '@mico/ai-providers'

const MAX_INVALIDATED_RESPONSE_IDS = 2_048

const messageDigestCache = new WeakMap<ChatProviderMessage, string>()

function computeMessageDigest(message: ChatProviderMessage): string {
  const cached = messageDigestCache.get(message)
  if (cached !== undefined) return cached
  const normalized =
    message.role === 'assistant' && message.replay !== undefined
      ? {
          role: message.role,
          parts: message.parts,
          providerMetadata: message.providerMetadata
        }
      : message
  const digest = createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 24)
  messageDigestCache.set(message, digest)
  return digest
}

function computeToolsDigest(tools: readonly ChatProviderTool[] | undefined): string {
  if (!tools?.length) return ''
  return createHash('sha256').update(JSON.stringify(tools)).digest('hex').slice(0, 24)
}

/** Tracks the sent projection across steps. Only mutate outgoing messages, never journal history. */
class ReplayAnchors {
  private previous?: { digests: string[]; toolsKey: string }
  private readonly invalidated = new Set<string>()

  reconcile(
    messages: ChatProviderMessage[],
    tools: readonly ChatProviderTool[] | undefined,
    hasExternalContext: boolean
  ): void {
    const currentToolsKey = computeToolsDigest(tools)
    const currentDigests = messages.map(computeMessageDigest)
    const prevDigests = this.previous?.digests
    const prevToolsKey = this.previous?.toolsKey
    const invalidated = this.invalidated
    let firstDivergence: number | undefined
    if (prevDigests === undefined) {
      if (hasExternalContext) {
        firstDivergence = 0
      }
    } else if (prevToolsKey !== currentToolsKey) {
      firstDivergence = 0
    } else {
      const overlap = Math.min(currentDigests.length, prevDigests.length)
      for (let i = 0; i < overlap; i += 1) {
        if (currentDigests[i] !== prevDigests[i]) {
          firstDivergence = i
          break
        }
      }
      if (firstDivergence === undefined && currentDigests.length < prevDigests.length) {
        firstDivergence = currentDigests.length
      }
    }

    for (let i = 0; i < messages.length; i += 1) {
      const message = messages[i]
      if (message.role !== 'assistant' || message.replay?.provider !== 'openai-responses') {
        continue
      }
      const responseId = message.replay.responseId
      if ((firstDivergence !== undefined && i >= firstDivergence) || invalidated.has(responseId)) {
        if (invalidated.size >= MAX_INVALIDATED_RESPONSE_IDS && !invalidated.has(responseId)) {
          const oldest = invalidated.values().next().value
          if (oldest !== undefined) invalidated.delete(oldest)
        }
        invalidated.add(responseId)
        const { replay: _replay, ...explicit } = message
        messages[i] = explicit
      }
    }

    this.previous = { digests: currentDigests, toolsKey: currentToolsKey }
  }
}

export { ReplayAnchors }
