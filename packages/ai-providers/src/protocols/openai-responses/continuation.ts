import type { ChatProviderMessage } from '../../contracts/messages'
import { isSameModel } from '../../replay/transform-messages'

export interface OpenAIResponsesStrippedAnchor {
  readonly index: number
  readonly responseId: string
  readonly provider?: string
  readonly modelId?: string
}

export interface OpenAIResponsesChainPlan {
  readonly previousResponseId: string | null
  readonly anchorIndex?: number
  readonly deltaStartIndex?: number
  readonly strippedAnchors: readonly OpenAIResponsesStrippedAnchor[]
}

export interface OpenAIResponsesPreviousAnchor {
  readonly historyStart: number
  readonly responseId: string
}

function getOpenAIResponsesAnchorId(message: ChatProviderMessage | undefined): string | undefined {
  if (
    message?.role === 'assistant' &&
    message.replay?.provider === 'openai-responses' &&
    message.replay.responseId
  ) {
    return message.replay.responseId
  }
  return undefined
}

function createStrippedAnchor(
  index: number,
  responseId: string,
  provider: string | undefined,
  modelId: string | undefined
): OpenAIResponsesStrippedAnchor {
  if (provider !== undefined && modelId !== undefined) {
    return { index, responseId, provider, modelId }
  }
  if (provider !== undefined) return { index, responseId, provider }
  if (modelId !== undefined) return { index, responseId, modelId }
  return { index, responseId }
}

/**
 * Resolves the effective OpenAI Responses `previous_response_id` continuation chain using
 * the exact `isSameModel` compatibility predicate enforced by `transformMessages`.
 * Incompatible anchors from other providers/models are recorded in `strippedAnchors` while
 * scanning continues backward to find the latest compatible anchor.
 */
export function resolveOpenAIResponsesChain(
  messages: readonly ChatProviderMessage[],
  targetModelId?: string
): OpenAIResponsesChainPlan {
  const strippedAnchors: OpenAIResponsesStrippedAnchor[] = []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    const responseId = getOpenAIResponsesAnchorId(message)
    if (responseId === undefined || message?.role !== 'assistant') continue
    if (!isSameModel(message, { targetProvider: 'openai-responses', targetModelId })) {
      strippedAnchors.push(
        createStrippedAnchor(index, responseId, message.provider, message.modelId)
      )
      continue
    }
    return {
      previousResponseId: responseId,
      anchorIndex: index,
      deltaStartIndex: index + 1,
      strippedAnchors
    }
  }
  return {
    previousResponseId: null,
    strippedAnchors
  }
}

export function getPreviousResponse(
  messages: readonly ChatProviderMessage[],
  targetModelId?: string
): OpenAIResponsesPreviousAnchor | undefined {
  const plan = resolveOpenAIResponsesChain(messages, targetModelId)
  if (plan.previousResponseId === null || plan.deltaStartIndex === undefined) {
    return undefined
  }
  return {
    historyStart: plan.deltaStartIndex,
    responseId: plan.previousResponseId
  }
}
