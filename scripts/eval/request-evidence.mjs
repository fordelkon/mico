const efforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const thinkingTypes = new Set(['disabled', 'enabled', 'adaptive'])

// Only the negotiated request fields are observable here. HTTP acceptance cannot
// establish how much reasoning the model performed.
function readAttempt(init, config) {
  if (init?.method !== 'POST' || !init.body) return null
  let body
  try {
    body = JSON.parse(init.body)
  } catch {
    return null
  }
  if (body?.stream !== true || !Array.isArray(body.messages)) return null

  const anthropic = config.provider === 'anthropic-compatible'
  const effort = anthropic ? body.output_config?.effort : body.reasoning_effort
  const thinking = anthropic ? body.thinking : undefined
  const budget = thinking?.budget_tokens
  return {
    status: null,
    model: body.model === config.modelId ? config.modelId : null,
    effort: efforts.has(effort) ? effort : null,
    thinkingType: thinkingTypes.has(thinking?.type) ? thinking.type : null,
    budgetTokens: Number.isSafeInteger(budget) && budget > 0 ? budget : null
  }
}

export function createObservedProvider(createChatProvider, config, attempts, transport = fetch) {
  return createChatProvider(config, {
    createId: () => crypto.randomUUID(),
    fetch: async (input, init) => {
      const attempt = readAttempt(init, config)
      // Record in send order, including attempts that never receive an HTTP response.
      if (attempt) attempts.push(attempt)
      const response = await transport(input, init)
      if (attempt) attempt.status = response.status
      return response
    }
  })
}
