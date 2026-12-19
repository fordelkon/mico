type OpenAIRequestHeadersInput = {
  apiKey?: string
  headers?: Record<string, string>
  sessionId?: string
}

/** Builds the shared JSON, bearer-auth and session-affinity headers for OpenAI-style requests. */
function createOpenAIRequestHeaders({
  apiKey,
  headers: customHeaders,
  sessionId
}: OpenAIRequestHeadersInput): Headers {
  const headers = new Headers({ 'content-type': 'application/json', ...customHeaders })
  if (apiKey && !headers.has('authorization')) headers.set('authorization', `Bearer ${apiKey}`)
  if (sessionId && !headers.has('x-session-id')) headers.set('x-session-id', sessionId)
  return headers
}

export { createOpenAIRequestHeaders }
export type { OpenAIRequestHeadersInput }
