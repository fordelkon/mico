import { describe, expect, it, vi } from 'vitest'

import {
  type ChatProviderMessage,
  createChatProvider,
  planAnthropicWireFraming,
  resolveOpenAIResponsesChain,
  transformMessages
} from '../../index'
import {
  collect,
  fetchCallRequestBody,
  readTool,
  streamDependencies,
  streamInput
} from '../test-helpers'

function openAiSseDone(): Response {
  return new Response('event: response.completed\ndata: {"response":{"id":"resp_next"}}\n\n', {
    headers: { 'content-type': 'text/event-stream' }
  })
}

function anthropicSseDone(): Response {
  return new Response('event: message_stop\ndata: {}\n\n', {
    headers: { 'content-type': 'text/event-stream' }
  })
}

describe('resolveOpenAIResponsesChain', () => {
  it('user switches models and switches back when continuing a thread, then planner skips mismatched anchor and matches wire payload', async () => {
    const messages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Step 1' }] },
      {
        role: 'assistant',
        provider: 'openai-responses',
        modelId: 'gpt-5',
        replay: { provider: 'openai-responses', responseId: 'resp_1' },
        parts: [{ type: 'text', text: 'Reply from gpt-5' }]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Step 2' }] },
      {
        role: 'assistant',
        provider: 'openai-responses',
        modelId: 'gpt-4.1',
        replay: { provider: 'openai-responses', responseId: 'resp_2' },
        parts: [{ type: 'text', text: 'Reply from gpt-4.1' }]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Step 3' }] }
    ]

    const plan = resolveOpenAIResponsesChain(messages, 'gpt-5')
    expect(plan).toEqual({
      previousResponseId: 'resp_1',
      anchorIndex: 1,
      deltaStartIndex: 2,
      strippedAnchors: [
        {
          index: 3,
          responseId: 'resp_2',
          provider: 'openai-responses',
          modelId: 'gpt-4.1'
        }
      ]
    })

    // Exact parity with transformMessages followed by live OpenAI Responses adapter request.
    const transformed = transformMessages(messages, {
      targetProvider: 'openai-responses',
      targetModelId: 'gpt-5'
    })
    expect(resolveOpenAIResponsesChain(transformed, 'gpt-5')).toEqual({
      previousResponseId: 'resp_1',
      anchorIndex: 1,
      deltaStartIndex: 2,
      strippedAnchors: []
    })

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => openAiSseDone())
    const provider = createChatProvider(
      {
        provider: 'openai-responses',
        baseUrl: 'https://api.openai.com/v1',
        modelId: 'gpt-5'
      },
      streamDependencies(fetchMock)
    )
    await collect(await provider.stream(streamInput('Step 3', { messages })))

    expect(await fetchCallRequestBody(fetchMock, 0)).toMatchObject({
      model: 'gpt-5',
      previous_response_id: 'resp_1',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'Step 2' }] },
        { role: 'assistant', content: [{ type: 'output_text', text: 'Reply from gpt-4.1' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'Step 3' }] }
      ]
    })
  })

  it('user has only mismatched anchors when resolving Responses chain, then previousResponseId is null and all stripped anchors are listed', () => {
    const messages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'First' }] },
      {
        role: 'assistant',
        provider: 'openai-compatible',
        modelId: 'gpt-5',
        replay: { provider: 'openai-responses', responseId: 'resp_wrong_provider' },
        parts: [{ type: 'text', text: 'Wrong provider' }]
      },
      {
        role: 'assistant',
        provider: 'openai-responses',
        modelId: 'gpt-4.1',
        replay: { provider: 'openai-responses', responseId: 'resp_wrong_model' },
        parts: [{ type: 'text', text: 'Wrong model' }]
      }
    ]

    expect(resolveOpenAIResponsesChain(messages, 'gpt-5')).toEqual({
      previousResponseId: null,
      strippedAnchors: [
        {
          index: 2,
          responseId: 'resp_wrong_model',
          provider: 'openai-responses',
          modelId: 'gpt-4.1'
        },
        {
          index: 1,
          responseId: 'resp_wrong_provider',
          provider: 'openai-compatible',
          modelId: 'gpt-5'
        }
      ]
    })
  })
})

describe('planAnthropicWireFraming', () => {
  it('user sends tool, system, and user messages in sequence when framing for Anthropic, then runs merge and cache breakpoints match wire body', async () => {
    const messages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Initial request' }] },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'call_1',
            toolName: 'read',
            argumentsJson: '{"path":"src/a.ts"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'call_1',
            toolName: 'read',
            output: 'export const x = 1',
            isError: false
          }
        ]
      },
      { role: 'system', parts: [{ type: 'text', text: 'System instructions' }] },
      { role: 'user', parts: [{ type: 'text', text: '[Runtime meter: step 4/10]' }] }
    ]

    const plan = planAnthropicWireFraming(messages, [readTool], 'short')
    expect(plan).toEqual({
      hasSystem: true,
      hasTools: true,
      cacheBreakpointSourceIndices: [0, 4],
      mergedUserSourceRuns: [[2, 4]]
    })

    // Verify exact parity with the real Anthropic wire serializer.
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => anthropicSseDone())
    const provider = createChatProvider(
      {
        provider: 'anthropic-compatible',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'key',
        modelId: 'claude-sonnet-4-5'
      },
      streamDependencies(fetchMock)
    )
    await collect(
      await provider.stream(
        streamInput('ignored', {
          messages,
          tools: [readTool],
          cacheRetention: 'short'
        })
      )
    )

    expect(await fetchCallRequestBody(fetchMock, 0)).toMatchObject({
      system: [{ type: 'text', text: 'System instructions', cache_control: { type: 'ephemeral' } }],
      tools: [{ name: 'read', cache_control: { type: 'ephemeral' } }],
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Initial request', cache_control: { type: 'ephemeral' } }]
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'call_1', name: 'read', input: { path: 'src/a.ts' } }]
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_1',
              content: 'export const x = 1',
              is_error: false
            },
            {
              type: 'text',
              text: '[Runtime meter: step 4/10]',
              cache_control: { type: 'ephemeral' }
            }
          ]
        }
      ]
    })
  })

  it('user sends an unsigned reasoning-only assistant turn when framing Anthropic, then adjacent user turns merge and match wire body', async () => {
    const messages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'First prompt' }] },
      {
        role: 'assistant',
        parts: [{ type: 'reasoning', text: 'Unsigned thought dropped on wire' }]
      },
      { role: 'user', parts: [{ type: 'text', text: 'Follow-up prompt' }] }
    ]

    const plan = planAnthropicWireFraming(messages, undefined, 'long')
    expect(plan).toEqual({
      hasSystem: false,
      hasTools: false,
      cacheBreakpointSourceIndices: [2],
      mergedUserSourceRuns: [[0, 2]]
    })

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => anthropicSseDone())
    const provider = createChatProvider(
      {
        provider: 'anthropic-compatible',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'key',
        modelId: 'claude-sonnet-4-5'
      },
      streamDependencies(fetchMock)
    )
    await collect(
      await provider.stream(
        streamInput('ignored', {
          messages,
          cacheRetention: 'long'
        })
      )
    )

    expect(await fetchCallRequestBody(fetchMock, 0)).toMatchObject({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'First prompt' },
            {
              type: 'text',
              text: 'Follow-up prompt',
              cache_control: { type: 'ephemeral', ttl: '1h' }
            }
          ]
        }
      ]
    })
  })

  it('user disables cache retention when planning Anthropic framing, then breakpoints are omitted while merged runs remain reported', () => {
    const messages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'A' }] },
      { role: 'user', parts: [{ type: 'text', text: 'B' }] }
    ]

    expect(planAnthropicWireFraming(messages, undefined, 'none')).toEqual({
      hasSystem: false,
      hasTools: false,
      mergedUserSourceRuns: [[0, 1]]
    })
    expect(planAnthropicWireFraming(messages, undefined, undefined)).toEqual({
      hasSystem: false,
      hasTools: false,
      mergedUserSourceRuns: [[0, 1]]
    })
  })
})
