import {
  isProviderFinish,
  type ChatProvider,
  type ChatProviderConfiguration,
  type ChatProviderDependencies,
  type ProviderStreamPart
} from './provider/contracts'
import {
  ProviderError,
  safeProviderFetch,
  throwNormalizedTransportError
} from './transport/provider-error'
import { providerDescriptors, type ChatProviderDescriptor } from './provider-registry'
import {
  applyReasoningCapabilityOverrides,
  normalizeReasoningLevels,
  snapReasoningLevel
} from './reasoning'
import { transformMessages } from './replay/transform-messages'
import { mergeHeaderRecords } from './transport/request-context'

const defaultDependencies: ChatProviderDependencies = {
  fetch,
  createId: () => crypto.randomUUID()
}

function createChatProvider(
  configuration: ChatProviderConfiguration,
  dependencies: ChatProviderDependencies = defaultDependencies
): ChatProvider {
  // SAFETY: the descriptor table is keyed by the same discriminator as the
  // configuration union, so the entry matches configuration's provider; the
  // wide descriptor type is the correlated-union access TS cannot infer.
  const descriptor = providerDescriptors[configuration.provider] as ChatProviderDescriptor
  const adapter = descriptor.createProvider(configuration, {
    ...dependencies,
    fetch: safeProviderFetch(dependencies.fetch)
  })
  const { provider } = configuration
  const defaults = configuration.parameters
  const configuredLevels = normalizeReasoningLevels(defaults?.reasoningLevels)

  return {
    ...adapter,
    provider,
    modelId: configuration.modelId,
    async getModelCapabilities(signal) {
      if (defaults?.reasoningEnabled === false) return null
      const base = await adapter.getModelCapabilities(signal)
      return applyReasoningCapabilityOverrides(base, defaults)
    },
    async stream(input) {
      // Normalize once before the adapter selects a continuation or negotiates a request.
      const messages = transformMessages(input.messages, {
        targetProvider: provider,
        targetModelId: configuration.modelId,
        normalizeToolCallId: descriptor.normalizeToolCallId
      })
      const request = {
        ...input,
        messages,
        thinkingEffort: input.thinkingEffort ?? 'none',
        signal: input.signal ?? new AbortController().signal
      }
      if (defaults) {
        if (defaults.maxTokens !== undefined) request.maxTokens ??= defaults.maxTokens
        if (defaults.temperature !== undefined) request.temperature ??= defaults.temperature
        if (defaults.topP !== undefined) request.topP ??= defaults.topP
        if (defaults.topK !== undefined) request.topK ??= defaults.topK
        if (defaults.frequencyPenalty !== undefined)
          request.frequencyPenalty ??= defaults.frequencyPenalty
        if (defaults.presencePenalty !== undefined)
          request.presencePenalty ??= defaults.presencePenalty
        if (defaults.stopSequences?.length) request.stopSequences ??= [...defaults.stopSequences]
        if (defaults.seed !== undefined) request.seed ??= defaults.seed
        if (defaults.useMaxCompletionTokens !== undefined)
          request.useMaxCompletionTokens ??= defaults.useMaxCompletionTokens
        if (defaults.thinkingBudget !== undefined)
          request.thinkingBudget ??= defaults.thinkingBudget
        if (defaults.customHeaders)
          request.customHeaders = mergeHeaderRecords(defaults.customHeaders, request.customHeaders)
        if (defaults.extraBody) request.extraBody = { ...defaults.extraBody, ...request.extraBody }
        if (defaults.reasoningEnabled === false) {
          request.thinkingEffort = 'default'
        } else if (
          configuredLevels &&
          request.thinkingEffort !== 'default' &&
          request.thinkingEffort !== 'none' &&
          request.thinkingEffort !== 'auto'
        ) {
          request.thinkingEffort = snapReasoningLevel(request.thinkingEffort, configuredLevels)
        }
      }
      return withProviderFinish(await adapter.stream(request))
    }
  }
}

async function* withProviderFinish(
  stream: AsyncIterable<ProviderStreamPart>
): AsyncIterable<ProviderStreamPart> {
  let receivedFinish = false
  try {
    for await (const part of stream) {
      if (isProviderFinish(part)) receivedFinish = true
      yield part
    }
  } catch (error) {
    throwNormalizedTransportError(error)
  }
  if (!receivedFinish) throw new ProviderError('incomplete_stream')
}

export { createChatProvider }
