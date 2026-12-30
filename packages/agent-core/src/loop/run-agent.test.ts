import { ProviderError } from '@mico/ai-providers'
import {
  createFauxChatProvider,
  fauxError,
  fauxResponse,
  fauxToolCall
} from '@mico/ai-providers/testing'
import { describe, expect, it, vi } from 'vitest'
import { generateText, runAgent, type AgentEvent, type AgentTool, type RetryEvent } from '../index'

describe('runAgent minimal Layer 1 interface', () => {
  it('user runs a one-tool agent when using prompt and tools shorthand, then receives structured AgentRunResult', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('get_weather', { city: 'Tokyo' }, 'call-1')]),
        fauxResponse('Tokyo is sunny and 22°C.')
      ]
    })

    const weatherTool: AgentTool = {
      name: 'get_weather',
      description: 'Get current weather for a city',
      inputSchema: {
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city']
      },
      execute: async (input) => {
        const boxed = input.city === null ? null : Object(input.city)
        const city = boxed instanceof String ? boxed.valueOf() : 'unknown'
        return {
          content: `Sunny, 22°C in ${city}`,
          details: { temperatureC: 22 }
        }
      }
    }

    const events: AgentEvent['type'][] = []
    const result = await runAgent({
      provider,
      system: 'Be concise.',
      prompt: 'What is the weather in Tokyo?',
      tools: [weatherTool],
      onEvent: (event) => events.push(event.type)
    })

    expect(result.text).toBe('Tokyo is sunny and 22°C.')
    expect(result.aborted).toBe(false)
    expect(result.stopReason).toBe('completed')
    expect(result.steps).toHaveLength(2)
    expect(result.toolTraces).toHaveLength(1)
    expect(result.toolTraces[0]?.details).toEqual({ temperatureC: 22 })
    expect(result.messages[0]).toEqual({
      role: 'system',
      parts: [{ type: 'text', text: 'Be concise.' }]
    })
    expect(events).toContain('agent_start')
    expect(events).toContain('tool_execution_end')
    expect(events).toContain('agent_end')
  })

  it('user supplies an async prepareStep hook when running multi-step work, then Step 1 and Step 2 both run asynchronously', async () => {
    const provider = createFauxChatProvider({
      responses: [fauxResponse([fauxToolCall('ping', {}, 'p1')]), fauxResponse('pong')]
    })
    const seenSteps: number[] = []
    const result = await runAgent({
      provider,
      prompt: 'Ping',
      tools: [
        {
          name: 'ping',
          description: 'Ping',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => ({ content: 'ok' })
        }
      ],
      prepareStep: async (history, toolsAllowed, ctx) => {
        await Promise.resolve()
        seenSteps.push(ctx.step)
        return {
          messages: [...history],
          tools: toolsAllowed
            ? [
                {
                  name: 'ping',
                  description: 'Ping',
                  inputSchema: { type: 'object', properties: {} }
                }
              ]
            : undefined
        }
      }
    })

    expect(seenSteps).toEqual([1, 2])
    expect(result.text).toBe('pong')
  })

  it('user disables failureGuard when tools fail repeatedly, then tools are not withdrawn', async () => {
    const provider = createFauxChatProvider({
      responses: [
        ...Array.from({ length: 6 }, (_, index) =>
          fauxResponse([fauxToolCall('flaky', { n: 1 }, `f-${index}`)])
        ),
        fauxResponse('recovered')
      ]
    })
    let calls = 0
    const result = await runAgent({
      provider,
      prompt: 'Try until done',
      failureGuard: false,
      tools: [
        {
          name: 'flaky',
          description: 'Flaky tool',
          inputSchema: { type: 'object', properties: { n: { type: 'number' } } },
          execute: async () => {
            calls += 1
            return { content: 'temporary error', isError: true }
          }
        }
      ]
    })

    expect(calls).toBe(6)
    expect(result.text).toBe('recovered')
  })

  it('user enables retries when generateText hits a transient transport error, then ModelStepRetry recovers', async () => {
    const provider = createFauxChatProvider({
      responses: [fauxError(new ProviderError('transport')), fauxResponse('Recovered title')]
    })
    const onRetry = vi.fn<(event: RetryEvent) => void>()

    const text = await generateText({
      provider,
      request: { messages: [{ role: 'user', parts: [{ type: 'text', text: 'Title?' }] }] },
      maxOutputChars: 100,
      maxAttempts: 2,
      retryDelayMs: 0,
      onRetry
    })

    expect(text).toBe('Recovered title')
    expect(onRetry).toHaveBeenCalledTimes(1)
  })
})
