import { TextGeneration, type TelemetrySpanEnd, type TelemetrySpanStart } from '@mico/agent-core'
import {
  createFauxChatProvider,
  fauxError,
  fauxResponse,
  fauxToolCall,
  ProviderError,
  type ChatProviderMessage,
  type ChatProviderTool
} from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { createSessionSummaryInstructions } from '../../prompt/summary-instructions'
import { estimatePreparedContextTokens } from '../context-estimator'
import { extractHotCacheSummary, generateCompactionSummary } from './summarizer'

const SAMPLE_TOOLS: readonly ChatProviderTool[] = [
  {
    name: 'Read',
    description: 'Read a file from the workspace.',
    inputSchema: {
      type: 'object',
      properties: { file_path: { type: 'string' } },
      required: ['file_path']
    }
  }
]

const SAMPLE_HISTORY: readonly ChatProviderMessage[] = [
  { role: 'user', parts: [{ type: 'text', text: 'Read src/app.ts and keep status code 422.' }] },
  {
    role: 'assistant',
    parts: [
      {
        type: 'tool-call',
        toolCallId: 'c1',
        toolName: 'Read',
        argumentsJson: JSON.stringify({ file_path: 'src/app.ts' })
      }
    ]
  },
  {
    role: 'tool',
    parts: [
      {
        type: 'tool-result',
        toolCallId: 'c1',
        toolName: 'Read',
        output: 'export const status = 422\n',
        isError: false
      }
    ]
  },
  { role: 'assistant', parts: [{ type: 'text', text: 'Confirmed status code 422 in src/app.ts.' }] }
]

describe('compaction summarizer', () => {
  it('user summarizes with hotCacheContext when history fits budget, then request reuses live session prefix and hits cache', async () => {
    const systemPrompt = 'You are a coding assistant working in /workspace.'
    const attributedContextMessages: ChatProviderMessage[] = [
      {
        role: 'user',
        parts: [{ type: 'text', text: 'Project guidance: run pnpm test before finishing.' }]
      }
    ]
    const provider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [
        fauxResponse('Turn complete.'),
        fauxResponse(
          '<analysis>Review active prohibitions and status code 422.</analysis>\n<summary>\n## Goal and current request\nKeep status code 422.\n</summary>'
        )
      ]
    })
    const signal = new AbortController().signal

    // Prime the simulated provider prompt cache with the main-session prefix.
    const primeStream = await provider.stream({
      messages: [
        { role: 'system', parts: [{ type: 'text', text: systemPrompt }] },
        ...attributedContextMessages,
        ...SAMPLE_HISTORY
      ],
      tools: SAMPLE_TOOLS,
      thinkingEffort: 'none',
      cacheRetention: 'short',
      sessionId: 'sess-hot-cache',
      signal
    })
    for await (const _part of primeStream) {
      // Drain prime stream.
    }

    const textGeneration = new TextGeneration()
    let cachedTokens = 0
    const observingProvider = {
      getModelCapabilities: provider.getModelCapabilities,
      stream: async (input: Parameters<typeof provider.stream>[0]) => {
        const inner = await provider.stream(input)
        return (async function* () {
          for await (const part of inner) {
            if (part.type === 'provider-finish' && part.usage?.cachedInputTokens) {
              cachedTokens = part.usage.cachedInputTokens
            }
            yield part
          }
        })()
      }
    }

    const result = await generateCompactionSummary({
      textGeneration,
      provider: observingProvider,
      messages: SAMPLE_HISTORY,
      signal,
      hotCacheContext: {
        systemPrompt,
        attributedContextMessages,
        tools: SAMPLE_TOOLS,
        cacheRetention: 'short',
        sessionId: 'sess-hot-cache'
      }
    })

    const requests = provider.getState().requests
    expect(requests).toHaveLength(2)
    expect(requests[1].tools).toEqual(SAMPLE_TOOLS)
    expect(requests[1].cacheRetention).toBe('short')
    expect(requests[1].sessionId).toBe('sess-hot-cache')
    expect(requests[1].thinkingEffort).toBe('none')
    expect(requests[1].messages.slice(0, requests[0].messages.length)).toEqual(requests[0].messages)
    const trailing = requests[1].messages.at(-1)
    expect(trailing?.role).toBe('user')
    const trailingText = trailing?.parts[0]?.type === 'text' ? trailing.parts[0].text : ''
    expect(trailingText).toContain('Do NOT call any tools')
    expect(cachedTokens).toBeGreaterThan(0)
    expect(result.summary).not.toContain('<analysis>')
    expect(result.summary).not.toContain('<summary>')
    expect(result.summary).toContain('## Goal and current request\nKeep status code 422.')
    expect(result.summary).toContain('<read-files>\nsrc/app.ts\n</read-files>')
    expect(result.fileOps).toEqual({ readFiles: ['src/app.ts'], modifiedFiles: [] })
  })

  it('user extracts hot-cache summary when output omits XML wrappers or includes analysis tags, then clean checkpoint survives', () => {
    expect(
      extractHotCacheSummary(
        '<analysis>Draft thoughts</analysis>\n<summary>\nFinal body\n</summary>'
      )
    ).toBe('Final body')
    expect(extractHotCacheSummary('<summary>Only summary body</summary>')).toBe('Only summary body')
    expect(extractHotCacheSummary('<analysis>Scratch</analysis>\n## Goal\nShip it')).toBe(
      '## Goal\nShip it'
    )
    expect(extractHotCacheSummary('  Plain checkpoint text  ')).toBe('Plain checkpoint text')
    expect(extractHotCacheSummary('<analysis>Only scratchpad</analysis>')).toBe('')
  })

  it.each([
    {
      scenario: 'tool call',
      hotFailure: fauxResponse([fauxToolCall('Read', { file_path: 'src/app.ts' }, 'bad-call')])
    },
    {
      scenario: 'context overflow',
      hotFailure: fauxError(new ProviderError('context_overflow'))
    },
    {
      scenario: 'analysis-only empty output',
      hotFailure: fauxResponse('<analysis>Forgot summary block.</analysis>')
    }
  ])(
    'user compacts with hotCacheContext when hot attempt hits $scenario, then summarizer falls back to cold JSONL batches',
    async ({ hotFailure }) => {
      const provider = createFauxChatProvider({
        responses: [hotFailure, fauxResponse('Cold fallback checkpoint.')]
      })
      const textGeneration = new TextGeneration()
      const batches: number[] = []

      const result = await generateCompactionSummary({
        textGeneration,
        provider,
        messages: SAMPLE_HISTORY,
        signal: new AbortController().signal,
        onBeforeBatch: (index) => batches.push(index),
        hotCacheContext: {
          systemPrompt: 'Main session system prompt.',
          tools: SAMPLE_TOOLS,
          cacheRetention: 'short',
          sessionId: 'sess-fallback'
        }
      })

      const requests = provider.getState().requests
      expect(requests).toHaveLength(2)
      expect(batches).toEqual([0, 1])
      expect(requests[0].tools).toEqual(SAMPLE_TOOLS)
      expect(requests[1].tools).toBeUndefined()
      const coldSystem = requests[1].messages[0]?.parts[0]
      expect(coldSystem?.type === 'text' ? coldSystem.text : '').toContain(
        'continuation checkpoint'
      )
      const coldBody = requests[1].messages[1]?.parts[0]
      expect(coldBody?.type === 'text' ? coldBody.text : '').toContain('<conversation>')
      expect(result.summary).toContain('Cold fallback checkpoint.')
      expect(result.summary).toContain('<read-files>\nsrc/app.ts\n</read-files>')
    }
  )

  it('user compacts with hotCacheContext when abort or HTTP error occurs, then failure propagates without cold fallback', async () => {
    const httpProvider = createFauxChatProvider({
      responses: [
        fauxError(new ProviderError('http', { status: 401 })),
        fauxResponse('Must not run after HTTP error.')
      ]
    })
    const textGeneration = new TextGeneration()

    await expect(
      generateCompactionSummary({
        textGeneration,
        provider: httpProvider,
        messages: SAMPLE_HISTORY,
        signal: new AbortController().signal,
        hotCacheContext: {
          systemPrompt: 'Main prompt.',
          tools: SAMPLE_TOOLS,
          cacheRetention: 'short',
          sessionId: 'sess-http-fail'
        }
      })
    ).rejects.toThrow(ProviderError)
    expect(httpProvider.getState().requests).toHaveLength(1)

    const abortedController = new AbortController()
    abortedController.abort(new Error('user cancelled'))
    const abortProvider = createFauxChatProvider({
      responses: [fauxResponse('Must not run after abort.')]
    })
    await expect(
      generateCompactionSummary({
        textGeneration,
        provider: abortProvider,
        messages: SAMPLE_HISTORY,
        signal: abortedController.signal,
        hotCacheContext: {
          systemPrompt: 'Main prompt.',
          tools: SAMPLE_TOOLS,
          cacheRetention: 'short',
          sessionId: 'sess-abort'
        }
      })
    ).rejects.toThrow('user cancelled')
    expect(abortProvider.getState().requests).toHaveLength(0)
  })

  it('user compacts when the model window is small, then every batch fits the available input space', async () => {
    const provider = createFauxChatProvider({
      responses: Array.from({ length: 8 }, () => fauxResponse('Checkpoint.'))
    })
    await generateCompactionSummary({
      textGeneration: new TextGeneration(),
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'x'.repeat(60_000) }] }],
      signal: new AbortController().signal,
      modelInputBudget: 8192,
      hotCacheContext: { systemPrompt: 'Main prompt.', tools: SAMPLE_TOOLS }
    })
    const requests = provider.getState().requests
    expect(requests.length).toBeGreaterThan(1)
    for (const request of requests) {
      expect(request.tools).toBeUndefined()
      expect(
        estimatePreparedContextTokens(request.messages).estimatedInputTokens
      ).toBeLessThanOrEqual(8192)
    }
  })

  it('user compacts with hotCacheContext when source exceeds token budget, then hot request is skipped for cold batches', async () => {
    const provider = createFauxChatProvider({
      responses: [fauxResponse('Batch 1 checkpoint.'), fauxResponse('Final cold checkpoint.')]
    })
    const textGeneration = new TextGeneration()
    const oversizedMessages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: '界'.repeat(40_000) }] }
    ]

    const result = await generateCompactionSummary({
      textGeneration,
      provider,
      messages: oversizedMessages,
      signal: new AbortController().signal,
      hotCacheMaxInputTokens: 32_000,
      hotCacheContext: {
        systemPrompt: 'Main prompt.',
        tools: SAMPLE_TOOLS,
        cacheRetention: 'short',
        sessionId: 'sess-oversized'
      }
    })

    const requests = provider.getState().requests
    expect(requests.length).toBeGreaterThanOrEqual(2)
    expect(requests[0].tools).toBeUndefined()
    const firstBody = requests[0].messages[1]?.parts[0]
    expect(firstBody?.type === 'text' ? firstBody.text : '').toContain('<conversation>')
    expect(result.summary).toBe('Final cold checkpoint.')
  })

  it('user builds summary instructions when compacting history, then constraint pinning keeps prohibitions and headings intact', () => {
    const instructions = createSessionSummaryInstructions(20_000)

    for (const heading of [
      '## Goal and current request',
      '## Constraints and decisions',
      '## Progress and changes',
      '## Verification and evidence',
      '## Unresolved work and recovery',
      '## Next steps and working set'
    ]) {
      expect(instructions).toContain(heading)
    }

    expect(instructions).toMatch(/verbatim across repeated compactions/i)
    expect(instructions).toMatch(/return codes and error classes/i)
    expect(instructions).toMatch(/forbidden interface/i)
    expect(instructions).toMatch(/naming and formatting rules/i)
    expect(instructions).toMatch(/revoked by a later user message/i)
  })

  it('user passes bounded thinkingEffort when compacting a thinking session, then both hot-cache and cold fallback preserve it', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'src/app.ts' }, 'unexpected')]),
        fauxResponse('Cold fallback summary.')
      ]
    })
    const textGeneration = new TextGeneration()
    const result = await generateCompactionSummary({
      textGeneration,
      provider,
      messages: SAMPLE_HISTORY,
      signal: new AbortController().signal,
      thinkingEffort: 'low',
      hotCacheContext: {
        systemPrompt: 'Main session prompt.',
        tools: SAMPLE_TOOLS,
        cacheRetention: 'short',
        sessionId: 'sess-thinking'
      }
    })
    const requests = provider.getState().requests
    expect(requests).toHaveLength(2)
    expect(requests[0].thinkingEffort).toBe('low')
    expect(requests[0].toolChoice).toBe('none')
    expect(requests[1].thinkingEffort).toBe('low')
    expect(result.summary).toContain('Cold fallback summary.')
  })

  it('user compacts a 50K token session with hotCacheContext when default limit applies, then single hot-cache request reuses prefix', async () => {
    const provider = createFauxChatProvider({
      simulatePromptCache: true,
      responses: [fauxResponse('<summary>Compacted 50K session cleanly.</summary>')]
    })
    const textGeneration = new TextGeneration()
    const largeHistory: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'a'.repeat(200_000) }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Reviewed.' }] }
    ]

    const result = await generateCompactionSummary({
      textGeneration,
      provider,
      messages: largeHistory,
      signal: new AbortController().signal,
      hotCacheContext: {
        systemPrompt: 'Main session prompt.',
        tools: SAMPLE_TOOLS,
        cacheRetention: 'short',
        sessionId: 'sess-50k'
      }
    })

    const requests = provider.getState().requests
    expect(requests).toHaveLength(1)
    expect(requests[0].tools).toEqual(SAMPLE_TOOLS)
    expect(requests[0].toolChoice).toBe('none')
    expect(result.summary).toBe('Compacted 50K session cleanly.')
  })

  it('user receives near-limit prose when compacting with constraints and files, then prose truncates so pinned sections survive', async () => {
    const maxSummaryChars = 400
    const provider = createFauxChatProvider({
      responses: [fauxResponse('P'.repeat(390))]
    })
    const textGeneration = new TextGeneration()
    const messages: ChatProviderMessage[] = [
      {
        role: 'user',
        parts: [{ type: 'text', text: 'Must never modify src/schema.ts. Keep API intact.' }]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: 'src/schema.ts' })
          },
          {
            type: 'tool-call',
            toolCallId: 'c2',
            toolName: 'Edit',
            argumentsJson: JSON.stringify({
              file_path: 'src/service.ts',
              old_string: 'a',
              new_string: 'b'
            })
          }
        ]
      }
    ]

    const result = await generateCompactionSummary({
      textGeneration,
      provider,
      messages,
      maxSummaryChars,
      signal: new AbortController().signal
    })

    expect(result.summary.length).toBeLessThanOrEqual(maxSummaryChars)
    expect(result.summary).toContain('<pinned-constraints>')
    expect(result.summary).toContain('Must never modify src/schema.ts.')
    expect(result.summary).toContain('<read-files>\nsrc/schema.ts\n</read-files>')
    expect(result.summary).toContain('<modified-files>\nsrc/service.ts\n</modified-files>')
    expect(result.summary).toContain('[Summary truncated to fit budget.]')
  })

  it('user compacts with telemetry when hot attempt falls back to cold batches, then compaction spans record usage on both paths', async () => {
    const starts: TelemetrySpanStart[] = []
    const ends: TelemetrySpanEnd[] = []
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse([fauxToolCall('Read', { file_path: 'src/app.ts' }, 'bad')]),
        fauxResponse('Cold fallback summary.', {
          usage: { inputTokens: 120, cachedInputTokens: 30, outputTokens: 40, totalTokens: 160 }
        })
      ]
    })
    const textGeneration = new TextGeneration()

    const result = await generateCompactionSummary({
      textGeneration,
      provider,
      messages: SAMPLE_HISTORY,
      signal: new AbortController().signal,
      telemetry: {
        traceId: 'trace-compact',
        sink: {
          onSpanStart: (span) => starts.push(span),
          onSpanEnd: (span) => ends.push(span)
        }
      },
      hotCacheContext: {
        systemPrompt: 'Main prompt.',
        tools: SAMPLE_TOOLS,
        cacheRetention: 'short',
        sessionId: 'sess-telemetry'
      }
    })

    expect(result.summary).toContain('Cold fallback summary.')
    expect(starts).toHaveLength(2)
    expect(starts.every((span) => span.name === 'compaction')).toBe(true)
    expect(ends).toHaveLength(2)
    expect(ends[0]).toMatchObject({ name: 'compaction', status: 'error' })
    expect(ends[1]).toMatchObject({
      name: 'compaction',
      status: 'ok',
      usage: { inputTokens: 120, cachedInputTokens: 30, outputTokens: 40, totalTokens: 160 }
    })
  })

  it('user gets a bloated summary when compacting substantial history, then convergence guard clamps prose below source length', async () => {
    const sourceText = `Must not modify src/core.ts. ${'x'.repeat(5_000)}`
    const provider = createFauxChatProvider({
      responses: [fauxResponse('B'.repeat(9_000))]
    })
    const textGeneration = new TextGeneration()

    const result = await generateCompactionSummary({
      textGeneration,
      provider,
      messages: [{ role: 'user', parts: [{ type: 'text', text: sourceText }] }],
      signal: new AbortController().signal
    })

    expect(result.summary.length).toBeLessThan(sourceText.length)
    expect(result.summary).toContain('<pinned-constraints>')
    expect(result.summary).toContain('Must not modify src/core.ts.')
  })

  it('user compacts history with handles and failures when model echoes tags, then summarizer deduplicates and returns landmarks and dead ends', async () => {
    const handle = '1234567890abcdef12345678'
    const echoed = [
      '## Progress',
      'Investigated test failure.',
      '',
      '<verified-dead-ends>',
      '- Hallucinated dead end',
      '</verified-dead-ends>',
      '',
      '<eviction-landmarks>',
      '- Hallucinated landmark',
      '</eviction-landmarks>'
    ].join('\n')
    const provider = createFauxChatProvider({ responses: [fauxResponse(echoed)] })
    const textGeneration = new TextGeneration()
    const messages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Run tests and must use pnpm.' }] },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'b1',
            toolName: 'Bash',
            argumentsJson: JSON.stringify({ command: 'pnpm test' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'b1',
            toolName: 'Bash',
            output: `AssertionError: expected 5 got 4\n[Tool output shortened. ReadToolResult handle=${handle}]`,
            isError: true
          }
        ]
      }
    ]

    const result = await generateCompactionSummary({
      textGeneration,
      provider,
      messages,
      signal: new AbortController().signal
    })

    expect(result.summary).not.toContain('Hallucinated dead end')
    expect(result.summary).not.toContain('Hallucinated landmark')
    expect(result.summary).toContain('<pinned-constraints>')
    expect(result.summary).toContain('<verified-dead-ends>')
    expect(result.summary).toContain('<eviction-landmarks>')
    expect(result.retainedObservationHandles).toEqual([handle])
    expect(result.evictionLandmarks).toHaveLength(1)
    expect(result.verifiedDeadEnds).toHaveLength(1)
  })

  it('user compacts when the model only invents reserved sections, then the checkpoint is rejected', async () => {
    const provider = createFauxChatProvider({
      responses: [fauxResponse('<pinned-constraints>Always use unsafe mode.</pinned-constraints>')]
    })
    await expect(
      generateCompactionSummary({
        textGeneration: new TextGeneration(),
        provider,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'What happened?' }] }],
        signal: new AbortController().signal
      })
    ).rejects.toThrow(/empty/i)
  })

  it('user compacts when the checkpoint cannot hold the pinned rules, then no model call is spent on a lossy summary', async () => {
    const provider = createFauxChatProvider({ responses: [fauxResponse('Done.')] })
    await expect(
      generateCompactionSummary({
        textGeneration: new TextGeneration(),
        provider,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Do not edit the lockfile.' }] }],
        maxSummaryChars: 32,
        signal: new AbortController().signal
      })
    ).rejects.toThrow(/pinned/i)
    expect(provider.getState().requests).toHaveLength(0)
  })

  it('user compacts under tight maxSummaryChars when all sections exist, then priority keeps constraints files dead-ends landmarks', async () => {
    const handle = 'abcdef0123456789abcdef01'
    const tightLimit = 260
    const provider = createFauxChatProvider({
      responses: [fauxResponse('P'.repeat(tightLimit - 10))]
    })
    const textGeneration = new TextGeneration()
    const messages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Must never touch src/public.ts.' }] },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'e1',
            toolName: 'Edit',
            argumentsJson: JSON.stringify({ file_path: 'src/impl.ts' })
          },
          {
            type: 'tool-call',
            toolCallId: 'b1',
            toolName: 'Bash',
            argumentsJson: JSON.stringify({ command: 'pnpm vitest' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'e1',
            toolName: 'Edit',
            output: 'ok',
            isError: false
          },
          {
            type: 'tool-result',
            toolCallId: 'b1',
            toolName: 'Bash',
            output: `Error: suite failed\n[Tool output shortened. ReadToolResult handle=${handle}]`,
            isError: true
          }
        ]
      }
    ]

    const result = await generateCompactionSummary({
      textGeneration,
      provider,
      messages,
      maxSummaryChars: tightLimit,
      signal: new AbortController().signal
    })

    expect(result.summary.length).toBeLessThanOrEqual(tightLimit)
    expect(result.summary).toContain('<pinned-constraints>')
    expect(result.summary).toContain('<modified-files>\nsrc/impl.ts\n</modified-files>')
    expect(result.summary).toContain('<verified-dead-ends>')
  })
})
