import { AsyncLocalStorage } from 'node:async_hooks'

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

export function createTrialProviderFactory(createChatProvider, config, transport = fetch) {
  if (config.provider !== 'anthropic-compatible') {
    return (attempts) => createObservedProvider(createChatProvider, config, attempts, transport)
  }

  // One CLI target owns a fixed endpoint, credential and model. Reuse its
  // negotiated capabilities, but keep concurrent retries on their original trial.
  const evidence = new AsyncLocalStorage()
  const provider = observeRequests(
    createChatProvider,
    { ...config },
    (attempt) => evidence.getStore().push(attempt),
    transport
  )
  return (attempts) => ({
    ...provider,
    stream: (input) => evidence.run(attempts, () => provider.stream(input))
  })
}

export function createObservedProvider(createChatProvider, config, attempts, transport = fetch) {
  return observeRequests(createChatProvider, config, (attempt) => attempts.push(attempt), transport)
}

function observeRequests(createChatProvider, config, recordAttempt, transport) {
  return createChatProvider(config, {
    createId: () => crypto.randomUUID(),
    fetch: async (input, init) => {
      const attempt = readAttempt(init, config)
      // Record in send order, including attempts that never receive an HTTP response.
      if (attempt) recordAttempt(attempt)
      const signal = init?.signal
      let settled = false
      let cancelStream
      const markAborted = () => {
        if (attempt && !settled) attempt.aborted = true
        cancelStream?.()
      }
      const detach = () => {
        settled = true
        cancelStream = undefined
        signal?.removeEventListener('abort', markAborted)
      }
      if (signal) {
        if (signal.aborted) markAborted()
        else signal.addEventListener('abort', markAborted, { once: true })
      }
      let response
      try {
        response = await transport(input, init)
      } catch (error) {
        if (signal?.aborted) markAborted()
        detach()
        throw error
      }
      if (attempt) attempt.status = response.status
      if (signal?.aborted) {
        markAborted()
        detach()
        return response
      }
      if (!response.ok || !response.body || !signal) {
        detach()
        return response
      }
      const reader = response.body.getReader()
      cancelStream = () => {
        void reader.cancel(signal.reason).catch(() => undefined)
      }
      const body = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read()
            if (done) {
              if (signal.aborted) {
                markAborted()
                detach()
                controller.error(signal.reason)
                return
              }
              detach()
              controller.close()
              return
            }
            controller.enqueue(value)
          } catch (error) {
            if (signal.aborted) markAborted()
            detach()
            controller.error(error)
          }
        },
        cancel(reason) {
          if (signal.aborted) markAborted()
          detach()
          return reader.cancel(reason)
        }
      })
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers
      })
    }
  })
}
