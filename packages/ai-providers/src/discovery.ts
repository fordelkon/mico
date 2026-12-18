import { providerDescriptors } from './provider-registry'
import { safeProviderFetch, throwNormalizedTransportError } from './transport/provider-error'
import type { DiscoveredModel, ModelDiscoveryDependencies, ModelDiscoveryInput } from './contracts'

function normalizeModels(
  candidates: { modelId?: string; displayName?: string }[]
): DiscoveredModel[] {
  const seen = new Set<string>()
  return candidates.flatMap(({ modelId, displayName }) => {
    if (!modelId || seen.has(modelId)) return []
    seen.add(modelId)
    return [{ modelId, displayName: displayName ?? modelId }]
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
