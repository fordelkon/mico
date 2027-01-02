import type { ChatProviderTool } from '../contracts/messages'
import type { CacheRetention } from '../contracts/provider'
import { clampPromptCacheKey, mergeHeaderRecords } from '../transport/request-context'

export interface OpenAIFunctionTool {
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly description: string
    readonly parameters: ChatProviderTool['inputSchema']
  }
}

export interface OpenAIRequestHeadersInput {
  apiKey?: string
  headers?: Record<string, string>
  customHeaders?: Record<string, string>
  sessionId?: string
  cacheRetention?: CacheRetention
}

/** Maps tool definitions into the OpenAI-style function tool wire format. */
export function toOpenAIFunctionTools(
  tools?: readonly ChatProviderTool[]
): readonly OpenAIFunctionTool[] | undefined {
  if (!tools?.length) return undefined
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema
    }
  }))
}

/** Clamps a session identifier into a prompt-cache / session-affinity key unless caching is disabled. */
export function resolveSessionAffinityKey(
  sessionId?: string,
  cacheRetention?: CacheRetention
): string | undefined {
  return sessionId && cacheRetention !== 'none' ? clampPromptCacheKey(sessionId) : undefined
}

/** Builds the shared JSON, bearer-auth and session-affinity headers for OpenAI-style requests. */
export function createOpenAIRequestHeaders({
  apiKey,
  headers,
  customHeaders,
  sessionId,
  cacheRetention
}: OpenAIRequestHeadersInput): Record<string, string> {
  const defaults: Record<string, string> = {}
  defaults['content-type'] = 'application/json'
  if (apiKey) defaults.authorization = `Bearer ${apiKey}`
  const affinityKey = resolveSessionAffinityKey(sessionId, cacheRetention)
  if (affinityKey) defaults['x-session-id'] = affinityKey
  const overrides = mergeHeaderRecords(headers, customHeaders)
  return mergeHeaderRecords(defaults, overrides) ?? defaults
}
