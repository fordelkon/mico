import type {
  DiscoveredModel,
  ModelDiscoveryDependencies,
  ModelDiscoveryInput
} from '../contracts/discovery'
import type { DiscoverableProviderId } from '../contracts/provider'
import { createAnthropicHeaders } from '../protocols/anthropic/headers'
import {
  assertProviderResponse,
  safeProviderFetch,
  throwNormalizedTransportError
} from '../transport/http-errors'
import { createBearerHeaders } from '../transport/request-context'
import { getNativeApiUrl, getVersionedSiblingApiUrl } from '../transport/url'
import {
  type ModelCandidate,
  normalizeModels,
  parseOllamaModels,
  parseOpenAIModels
} from './parse-models'

type ModelDiscoveryPlan = {
  url: string
  headers: Headers
  retryHeaders: Headers | null
  parseModels: (response: Response) => Promise<ModelCandidate[]>
}

const discoveryPlanners = {
  'openai-responses': (input: ModelDiscoveryInput): ModelDiscoveryPlan => ({
    url: getVersionedSiblingApiUrl(input.baseUrl, 'responses', 'models'),
    headers: createBearerHeaders(input.apiKey, input.headers),
    retryHeaders: null,
    parseModels: parseOpenAIModels
  }),
  'openai-compatible': (input: ModelDiscoveryInput): ModelDiscoveryPlan => ({
    url: getVersionedSiblingApiUrl(input.baseUrl, 'chat/completions', 'models'),
    headers: createBearerHeaders(input.apiKey, input.headers),
    retryHeaders: null,
    parseModels: parseOpenAIModels
  }),
  'anthropic-compatible': (input: ModelDiscoveryInput): ModelDiscoveryPlan => ({
    url: getVersionedSiblingApiUrl(input.baseUrl, 'messages', 'models'),
    headers: createAnthropicHeaders(input.apiKey, input.headers),
    // A gateway that accepts x-api-key can also accept bearer; discovery
    // retries once with bearer authentication after a 401.
    retryHeaders: input.apiKey
      ? createAnthropicHeaders(input.apiKey, input.headers, 'bearer')
      : null,
    parseModels: parseOpenAIModels
  }),
  ollama: (input: ModelDiscoveryInput): ModelDiscoveryPlan => ({
    url: getNativeApiUrl(input.baseUrl, 'api/tags'),
    headers: createBearerHeaders(input.apiKey, input.headers),
    retryHeaders: null,
    parseModels: parseOllamaModels
  })
} satisfies Record<DiscoverableProviderId, (input: ModelDiscoveryInput) => ModelDiscoveryPlan>

function planModelDiscovery(input: ModelDiscoveryInput): ModelDiscoveryPlan {
  return discoveryPlanners[input.provider](input)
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
  const plan = planModelDiscovery(input)
  const requestFetch = safeProviderFetch(dependencies.fetch ?? fetch)
  let response = await requestFetch(plan.url, createRequestInit(plan.headers, input.signal))
  if (plan.retryHeaders && response.status === 401) {
    discardResponseBody(response)
    input.signal?.throwIfAborted()
    response = await requestFetch(plan.url, createRequestInit(plan.retryHeaders, input.signal))
  }
  if (!response.ok) {
    await assertProviderResponse(response, input.signal)
  }
  try {
    return normalizeModels(await plan.parseModels(response))
  } catch (error) {
    throwNormalizedTransportError(error)
  }
}

export { discoverModels }
