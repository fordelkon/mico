import { describe, expect, it, vi } from 'vitest'

import { ProviderError } from '../contracts/errors'
import type { ChatProviderMessage } from '../contracts/messages'
import type { ChatProviderStreamInput } from '../contracts/provider'
import {
  isProviderFinish,
  type ProviderPerformanceMetrics,
  type ProviderStreamPart
} from '../contracts/stream'
import {
  createFauxChatProvider,
  type FauxResponseFactory,
  fauxError,
  fauxInvalidToolCall,
  fauxResponse,
  fauxText,
  fauxThinking,
  fauxToolCall
} from '../faux-provider'
import { collectProtocol, readTool } from './test-helpers'

function createStreamInput(
  text = 'Hello',
  overrides: Partial<ChatProviderStreamInput> = {}
): ChatProviderStreamInput {
  return {
    messages: [{ role: 'user', parts: [{ type: 'text', text }] }],
    thinkingEffort: 'none',
    signal: new AbortController().signal,
    ...overrides
  }
}

describe('faux chat provider', () => {
  it('user streams a static text response when calling faux provider, then receives spec chunks and stop finish', async () => {
    const onMetrics = vi.fn<(metrics: ProviderPerformanceMetrics) => void>()
    const provider = createFauxChatProvider({
      capabilities: {
        availability: 'supported',
        selectableEfforts: ['none', 'medium', 'high'],
        defaultEffort: 'medium'
      },
      responses: [
        fauxResponse('Hello world', {
          chunkSize: 5,
          usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
          continuation: { provider: 'openai-responses', responseId: 'resp-1' }
        })
      ]
    })

    await expect(provider.getModelCapabilities()).resolves.toEqual({
      availability: 'supported',
      selectableEfforts: ['none', 'medium', 'high'],
      defaultEffort: 'medium'
    })

    const parts = await collectProtocol(
      await provider.stream(createStreamInput('Hi', { onPerformanceMetrics: onMetrics }))
    )

    expect(parts).toEqual([
      { type: 'text-start', id: 'faux-text-1' },
      { type: 'text-delta', id: 'faux-text-1', delta: 'Hello' },
      { type: 'text-delta', id: 'faux-text-1', delta: ' worl' },
      { type: 'text-delta', id: 'faux-text-1', delta: 'd' },
      { type: 'text-end', id: 'faux-text-1' },
      {
        type: 'provider-finish',
        reason: 'stop',
        continuation: { provider: 'openai-responses', responseId: 'resp-1' },
        usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 }
      }
    ])
    expect(onMetrics).toHaveBeenCalledWith({ outputTokens: 3 })
  })

  it('user streams thinking and tool calls when scripted with parts, then chunks arrive in protocol order', async () => {
    const provider = createFauxChatProvider({
      defaultChunkSize: 8,
      responses: [
        fauxResponse([
          fauxThinking('Plan step', { signature: 'sig-1' }),
          fauxThinking('', { redacted: true, signature: 'sig-redacted' }),
          fauxThinking(''),
          fauxText(''),
          fauxText('Calling tool.'),
          fauxToolCall('read', { path: 'a.ts' }),
          fauxToolCall('read', { path: 'b.ts' }, 'call-custom')
        ])
      ]
    })

    const parts = await collectProtocol(await provider.stream(createStreamInput('Inspect files')))

    expect(parts).toEqual([
      { type: 'reasoning-start', id: 'faux-reasoning-1' },
      { type: 'reasoning-delta', id: 'faux-reasoning-1', delta: 'Plan ste' },
      { type: 'reasoning-delta', id: 'faux-reasoning-1', delta: 'p' },
      {
        type: 'reasoning-end',
        id: 'faux-reasoning-1',
        providerMetadata: { faux: { signature: 'sig-1' } }
      },
      { type: 'reasoning-start', id: 'faux-reasoning-2' },
      {
        type: 'reasoning-end',
        id: 'faux-reasoning-2',
        providerMetadata: { faux: { signature: 'sig-redacted', redacted: true } }
      },
      { type: 'text-start', id: 'faux-text-3' },
      { type: 'text-delta', id: 'faux-text-3', delta: 'Calling ' },
      { type: 'text-delta', id: 'faux-text-3', delta: 'tool.' },
      { type: 'text-end', id: 'faux-text-3' },
      { type: 'tool-input-start', toolCallId: 'faux-call-1', toolName: 'read' },
      { type: 'tool-input-delta', toolCallId: 'faux-call-1', inputTextDelta: '{"path":' },
      { type: 'tool-input-delta', toolCallId: 'faux-call-1', inputTextDelta: '"a.ts"}' },
      {
        type: 'tool-input-available',
        toolCallId: 'faux-call-1',
        toolName: 'read',
        input: { path: 'a.ts' }
      },
      { type: 'tool-input-start', toolCallId: 'call-custom', toolName: 'read' },
      { type: 'tool-input-delta', toolCallId: 'call-custom', inputTextDelta: '{"path":' },
      { type: 'tool-input-delta', toolCallId: 'call-custom', inputTextDelta: '"b.ts"}' },
      {
        type: 'tool-input-available',
        toolCallId: 'call-custom',
        toolName: 'read',
        input: { path: 'b.ts' }
      },
      { type: 'provider-finish', reason: 'tool-calls' }
    ])
  })

  it('user streams an invalid tool call when scripted with malformed arguments, then receives tool-input-error', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse(
          [
            fauxThinking('Plain thought'),
            fauxInvalidToolCall('write', '{broken', 'Malformed JSON arguments.', 'call-bad')
          ],
          { finishReason: 'length' }
        )
      ]
    })

    const parts = await collectProtocol(await provider.stream(createStreamInput('Write file')))

    expect(parts).toEqual([
      { type: 'reasoning-start', id: 'faux-reasoning-1' },
      { type: 'reasoning-delta', id: 'faux-reasoning-1', delta: 'Plain thought' },
      { type: 'reasoning-end', id: 'faux-reasoning-1' },
      { type: 'tool-input-start', toolCallId: 'call-bad', toolName: 'write' },
      { type: 'tool-input-delta', toolCallId: 'call-bad', inputTextDelta: '{broken' },
      {
        type: 'tool-input-error',
        toolCallId: 'call-bad',
        toolName: 'write',
        input: '{broken',
        errorText: 'Malformed JSON arguments.'
      },
      { type: 'provider-finish', reason: 'length' }
    ])
  })

  it('user runs dynamic factories when responding to state, then replies adapt and snapshots resist mutation', async () => {
    const provider = createFauxChatProvider({
      responses: [
        (input, state) =>
          fauxResponse(
            `call=${state.callCount} pending=${state.pendingCount} effort=${input.thinkingEffort} session=${input.sessionId}`
          ),
        fauxResponse('second')
      ]
    })

    const messages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'First' }] },
      {
        role: 'assistant',
        parts: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'read', argumentsJson: '{}' }]
      },
      {
        role: 'tool',
        parts: [
          { type: 'tool-result', toolCallId: 'c1', toolName: 'read', output: 'ok', isError: false }
        ]
      }
    ]
    const tools = [readTool]

    const firstParts = await collectProtocol(
      await provider.stream({
        messages,
        tools,
        thinkingEffort: 'high',
        cacheRetention: 'long',
        sessionId: 'sess-1',
        signal: new AbortController().signal
      })
    )

    messages.push({ role: 'user', parts: [{ type: 'text', text: 'Mutated later' }] })
    messages[0]?.parts.push({ type: 'text', text: 'Mutated part' })
    tools.pop()

    expect(firstParts).toContainEqual({
      type: 'text-delta',
      id: 'faux-text-1',
      delta: 'call=1 pending=1 effort=high session=sess-1'
    })

    const state = provider.getState()
    expect(state.callCount).toBe(1)
    expect(state.pendingCount).toBe(1)
    expect(state.requests).toHaveLength(1)
    expect(state.requests[0]?.messages).toHaveLength(3)
    expect(state.requests[0]?.messages[0]?.parts).toHaveLength(1)
    expect(state.requests[0]?.tools).toEqual([readTool])
    expect(state.requests[0]?.cacheRetention).toBe('long')
    expect(state.requests[0]?.sessionId).toBe('sess-1')
  })

  it('user exhausts or mutates the queue when driving multi-turn tests, then lifecycle controls behave deterministically', async () => {
    const provider = createFauxChatProvider({
      responses: [fauxResponse('initial')]
    })

    await expect(provider.getModelCapabilities()).resolves.toBeNull()
    await collectProtocol(await provider.stream(createStreamInput('turn 1')))

    await expect(provider.stream(createStreamInput('turn 2'))).rejects.toMatchObject({
      name: 'ProviderError',
      kind: 'provider'
    })

    provider.setResponses([fauxResponse('replaced')])
    provider.appendResponses([fauxResponse('appended')])
    expect(provider.getState().pendingCount).toBe(2)

    const replaced = await collectProtocol(await provider.stream(createStreamInput('turn 3')))
    expect(replaced).toContainEqual({ type: 'text-delta', id: 'faux-text-2', delta: 'replaced' })

    provider.reset()
    expect(provider.getState()).toEqual({ callCount: 0, requests: [], pendingCount: 1 })

    const replayed = await collectProtocol(await provider.stream(createStreamInput('turn 1 again')))
    expect(replayed).toContainEqual({ type: 'text-delta', id: 'faux-text-1', delta: 'initial' })
  })

  it('user encounters a recursive factory loop when resolving steps, then receives a provider error', async () => {
    const loopingFactory: FauxResponseFactory = () => loopingFactory
    const provider = createFauxChatProvider({ responses: [loopingFactory] })

    await expect(provider.stream(createStreamInput('loop'))).rejects.toMatchObject({
      name: 'ProviderError',
      kind: 'provider'
    })
  })

  it('user triggers pre-stream and mid-stream faux errors when streaming, then failures occur at the configured boundary', async () => {
    const preStreamError = new ProviderError('rate_limit', { status: 429, retryAfterMs: 2000 })
    const midStreamSyntheticError = new ProviderError('incomplete_stream')
    const midStreamContentError = new Error('connection dropped')

    const provider = createFauxChatProvider({
      responses: [
        fauxError(preStreamError),
        fauxError(midStreamSyntheticError, { afterChunks: 2 }),
        fauxError(midStreamContentError, { afterChunks: 2, content: 'abcdef', chunkSize: 2 })
      ]
    })

    await expect(provider.stream(createStreamInput('first'))).rejects.toBe(preStreamError)

    const syntheticStream = await provider.stream(createStreamInput('second'))
    const syntheticReceived: ProviderStreamPart[] = []
    const syntheticCaught = await (async () => {
      try {
        for await (const part of syntheticStream) syntheticReceived.push(part)
        return undefined
      } catch (cause) {
        return cause
      }
    })()

    expect(syntheticReceived).toHaveLength(2)
    expect(syntheticCaught).toBe(midStreamSyntheticError)

    const contentStream = await provider.stream(createStreamInput('third'))
    const contentReceived: ProviderStreamPart[] = []
    const contentCaught = await (async () => {
      try {
        for await (const part of contentStream) contentReceived.push(part)
        return undefined
      } catch (cause) {
        return cause
      }
    })()

    expect(contentReceived).toEqual([
      { type: 'text-start', id: 'faux-text-2' },
      { type: 'text-delta', id: 'faux-text-2', delta: 'ab' }
    ])
    expect(contentCaught).toBe(midStreamContentError)
  })

  it('user aborts before or during a faux stream when consuming chunks, then AbortError stops emission immediately', async () => {
    const preAborted = new AbortController()
    preAborted.abort()

    const provider = createFauxChatProvider({
      responses: [fauxResponse('abcdefgh', { chunkSize: 2 })]
    })

    await expect(
      provider.stream(createStreamInput('cancelled early', { signal: preAborted.signal }))
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(provider.getState()).toEqual({ callCount: 0, requests: [], pendingCount: 1 })

    const midController = new AbortController()
    const stream = await provider.stream(
      createStreamInput('cancel mid', { signal: midController.signal })
    )
    const received: ProviderStreamPart[] = []
    const caught = await (async () => {
      try {
        for await (const part of stream) {
          received.push(part)
          if (received.length === 2) midController.abort()
        }
        return undefined
      } catch (cause) {
        return cause
      }
    })()

    expect(received).toEqual([
      { type: 'text-start', id: 'faux-text-1' },
      { type: 'text-delta', id: 'faux-text-1', delta: 'ab' }
    ])
    expect(caught).toMatchObject({ name: 'AbortError' })
  })

  it('user enables prompt cache simulation when streaming across turns, then prefix hits and misses compute usage', async () => {
    const provider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse([fauxToolCall('read', { path: 'a.ts' })]),
        fauxResponse([fauxText('Follow-up answer with additional output.')]),
        fauxResponse([fauxInvalidToolCall('write', '{bad', 'invalid')]),
        fauxResponse('Different session response'),
        fauxResponse('Uncached turn response'),
        fauxResponse('Explicit usage response', {
          usage: { inputTokens: 99, cachedInputTokens: 50, outputTokens: 7, totalTokens: 106 }
        })
      ]
    })

    const baseMessages: ChatProviderMessage[] = [
      { role: 'system', parts: [{ type: 'text', text: 'You are a careful coding assistant.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Inspect the repository structure.' }] }
    ]

    const finishUsage = (parts: ProviderStreamPart[]) => {
      const finish = parts.find(isProviderFinish)
      return finish?.usage
    }

    const expectTokenAccounting = (usage: ReturnType<typeof finishUsage>) => {
      expect(usage).toBeDefined()
      expect(
        (usage?.inputTokens ?? 0) +
          (usage?.cachedInputTokens ?? 0) +
          (usage?.cacheWriteTokens ?? 0) +
          (usage?.outputTokens ?? 0)
      ).toBe(usage?.totalTokens)
    }

    const turn1Usage = finishUsage(
      await collectProtocol(
        await provider.stream(
          createStreamInput('ignored', {
            messages: baseMessages,
            tools: [readTool],
            sessionId: 'session-a'
          })
        )
      )
    )
    expectTokenAccounting(turn1Usage)
    expect(turn1Usage).toMatchObject({ inputTokens: 0, cachedInputTokens: 0 })
    expect(turn1Usage?.cacheWriteTokens).toBeGreaterThan(0)

    const extendedMessages: ChatProviderMessage[] = [
      ...baseMessages,
      { role: 'assistant', parts: [{ type: 'text', text: 'I read the files.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'Now summarize the architecture.' }] }
    ]
    const turn2Usage = finishUsage(
      await collectProtocol(
        await provider.stream(
          createStreamInput('ignored', {
            messages: extendedMessages,
            tools: [readTool],
            sessionId: 'session-a'
          })
        )
      )
    )
    expectTokenAccounting(turn2Usage)
    expect(turn2Usage?.inputTokens).toBe(0)
    expect(turn2Usage?.cachedInputTokens).toBeGreaterThan(0)
    expect(turn2Usage?.cacheWriteTokens).toBeGreaterThan(0)
    const extendedPromptTokens =
      (turn2Usage?.cachedInputTokens ?? 0) + (turn2Usage?.cacheWriteTokens ?? 0)

    const exactHitUsage = finishUsage(
      await collectProtocol(
        await provider.stream(
          createStreamInput('ignored', {
            messages: extendedMessages,
            tools: [readTool],
            sessionId: 'session-a'
          })
        )
      )
    )
    expectTokenAccounting(exactHitUsage)
    expect(exactHitUsage?.inputTokens).toBe(0)
    expect(exactHitUsage?.cachedInputTokens).toBe(extendedPromptTokens)
    expect(exactHitUsage?.cacheWriteTokens).toBe(0)

    const otherSessionUsage = finishUsage(
      await collectProtocol(
        await provider.stream(
          createStreamInput('ignored', {
            messages: extendedMessages,
            tools: [readTool],
            sessionId: 'session-b'
          })
        )
      )
    )
    expectTokenAccounting(otherSessionUsage)
    expect(otherSessionUsage?.inputTokens).toBe(0)
    expect(otherSessionUsage?.cachedInputTokens).toBe(0)
    expect(otherSessionUsage?.cacheWriteTokens).toBe(extendedPromptTokens)

    const noCacheUsage = finishUsage(
      await collectProtocol(
        await provider.stream(
          createStreamInput('ignored', {
            messages: extendedMessages,
            tools: [readTool],
            cacheRetention: 'none'
          })
        )
      )
    )
    expectTokenAccounting(noCacheUsage)
    expect(noCacheUsage?.inputTokens).toBe(extendedPromptTokens)
    expect(noCacheUsage?.cachedInputTokens).toBe(0)
    expect(noCacheUsage?.cacheWriteTokens).toBe(0)

    const explicitUsage = finishUsage(
      await collectProtocol(await provider.stream(createStreamInput('override')))
    )
    expect(explicitUsage).toEqual({
      inputTokens: 99,
      cachedInputTokens: 50,
      outputTokens: 7,
      totalTokens: 106
    })
  })
})
