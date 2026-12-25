import { providerDescriptors, type ModelCandidate } from './provider-registry'
import { safeProviderFetch, throwNormalizedTransportError } from './transport/provider-error'
import type { DiscoveredModel, ModelDiscoveryDependencies, ModelDiscoveryInput } from './contracts'

function normalizeModels(candidates: ModelCandidate[]): DiscoveredModel[] {
  const seen = new Set<string>()
  return candidates.flatMap((candidate) => {
    const { modelId, displayName, contextWindow, maxTokens, capabilities, pricing } = candidate
    if (!modelId || seen.has(modelId)) return []
    seen.add(modelId)
    const model: DiscoveredModel = { modelId, displayName: displayName ?? modelId }
    if (contextWindow !== undefined) model.contextWindow = contextWindow
    if (maxTokens !== undefined) model.maxTokens = maxTokens
    if (capabilities && Object.keys(capabilities).length > 0) model.capabilities = capabilities
    if (pricing && Object.keys(pricing).length > 0) model.pricing = pricing
    return [model]
  })
}

function createRequestInit(headers: Headers, signal?: AbortSignal): RequestInit {
  const init: RequestInit = { headers }
  if (signal) init.signal = signal
  return init
}

function discardResponseBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined)
}

async function discoverModels(
  input: ModelDiscoveryInput,
  dependencies: ModelDiscoveryDependencies = {}
): Promise<DiscoveredModel[]> {
  input.signal?.throwIfAborted()
  const descriptor = providerDescriptors[input.provider]
  const plan = descriptor.planModelDiscovery(input)
  const requestFetch = safeProviderFetch(dependencies.fetch ?? fetch)
  let response = await requestFetch(plan.url, createRequestInit(plan.headers, input.signal))
  if (plan.retryHeaders && response.status === 401) {
    discardResponseBody(response)
    input.signal?.throwIfAborted()
    response = await requestFetch(plan.url, createRequestInit(plan.retryHeaders, input.signal))
  }
  if (!response.ok) {
    discardResponseBody(response)
    throw new Error(
      `${descriptor.displayName} model discovery failed (${response.status} ${response.statusText}).`
    )
  }
  try {
    return normalizeModels(await descriptor.parseModels(response))
  } catch (error) {
    throwNormalizedTransportError(error)
  }
}

export { discoverModels }
