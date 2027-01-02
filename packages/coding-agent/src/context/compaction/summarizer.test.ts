import { TextGeneration, type TelemetrySpanEnd, type TelemetrySpanStart } from '@mico/agent-core'
import { ProviderError, type ChatProviderMessage, type ChatProviderTool } from '@mico/ai-providers'
import {
  createFauxChatProvider,
  fauxError,
  fauxResponse,
  fauxToolCall
} from '@mico/ai-providers/testing'
import { describe, expect, it } from 'vitest'
import { estimatePreparedContextTokens } from '../budget/estimator'
import { toProviderCheckpointContext } from '../assembly/provider-messages'
import { generateCompactionSummary, validateCompactionSummary } from './summarizer'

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

function userText(text: string): ChatProviderMessage {
  return { role: 'user', parts: [{ type: 'text', text }] }
}

describe('compaction summarizer', () => {
  it('user compacts distinct notes when the input window is small, then the checkpoint fits without an extra summary call', async () => {
    const provider = createFauxChatProvider({
      responses: Array.from({ length: 4 }, () => fauxResponse('Current work: review stage 199.'))
    })
    const notes = Array.from({ length: 200 }, (_, i) => `Stage ${i} pending.`).join('\n')
    await generateCompactionSummary({
      provider,
      textGeneration: new TextGeneration(),
      signal: new AbortController().signal,
      modelInputBudget: 1800,
      messages: [
        userText('Do not change src/view.ts.'),
        { role: 'assistant', parts: [{ type: 'text', text: notes }] }
      ]
    })
    const requests = provider.getState().requests
    expect(requests).toHaveLength(1)
    expect(
      estimatePreparedContextTokens(requests[0].messages).estimatedInputTokens
    ).toBeLessThanOrEqual(1800)
    expect(JSON.stringify(requests[0].messages)).toContain('Stage 199 pending.')
  })

  it('user corrects a release ID when history spans batches, then no stale ID enters the next summary or replay', async () => {
    const provider = createFauxChatProvider({
      responses: Array.from({ length: 8 }, () =>
        fauxResponse(
          [
            'Release ID: L-183. Rollback ticket: K-463.',
            'Latest identifiers (per user correction, superseding L-183): release ID **R-729**, rollback ticket **K-463**.',
            '- constraint: Use release ID R-729 (explicit user correction replacing the earlier ID L-183).',
            '- None reported. L-183 is obsolete; use R-729 in the handoff and any future references.'
          ].join('\n')
        )
      )
    })
    const result = await generateCompactionSummary({
      provider,
      textGeneration: new TextGeneration(),
      signal: new AbortController().signal,
      modelInputBudget: 6144,
      messages: [
        userText(
          'Track the rollout for a later handoff. Initial release ID is L-183. Do not change src/ledger.ts.'
        ),
        userText(
          'Correction: replace the earlier release ID with R-729. The rollback ticket is K-463.'
        ),
        {
          role: 'assistant',
          parts: [
            {
              type: 'text',
              text: Array.from({ length: 2000 }, (_, i) => `Batch ${i} nominal. `).join('')
            }
          ]
        }
      ]
    })
    const requests = provider.getState().requests
    expect(requests.length).toBeGreaterThan(1)
    const first = JSON.stringify(requests[0].messages)
    expect(first).not.toContain('L-183')
    expect(first).toContain('R-729')
    expect(first).toContain('Do not change src/ledger.ts.')
    const followUp = JSON.stringify(requests[1].messages)
    expect(followUp).not.toContain('L-183')
    expect(followUp).toContain('R-729')
    expect(result.summary).not.toContain('L-183')
    expect(result.summary).toContain('K-463')
    expect(result.pinnedConstraints).toContain('Do not change src/ledger.ts.')
  })

  it('user revises the same field across checkpoints when using a warm prefix, then other facts and pending effects survive', async () => {
    const retained = [
      'Billing ticket: PAY-20.',
      'Do not remove src/PAY-20.ts.',
      'A transfer to PAY-20 is still pending. Its outcome is unknown.',
      'Never deploy invoice ID PAY-20 without approval.'
    ].join('\n')
    const provider = createFauxChatProvider({
      responses: [fauxResponse(`- Invoice ID: PAY-20.\n${retained}`)]
    })
    const source = userText(`Invoice ID: PAY-20.\n${retained}`)
    const result = await generateCompactionSummary({
      textGeneration: new TextGeneration(),
      provider,
      signal: new AbortController().signal,
      hotCacheContext: { systemPrompt: 'Main prompt.', cacheRetention: 'short' },
      priorPinnedConstraints: [
        'Correction: replace the earlier invoice ID with PAY-20.',
        'Correction: replace the earlier billing ticket with PAY-20.'
      ],
      messages: [
        source,
        userText('Correction: replace the earlier invoice ID with PAY-21.'),
        userText('Correction: invoice ID is PAY-22.')
      ]
    })
    const projected = JSON.stringify(provider.getState().requests[0].messages)
    expect(projected).not.toContain('Invoice ID: PAY-20')
    expect(projected).not.toContain('PAY-21')
    expect(projected).toContain('PAY-22')
    expect(projected).toContain('Billing ticket: PAY-20.')
    expect(projected).toContain('A transfer to PAY-20 is still pending.')
    expect(source).toEqual(userText(`Invoice ID: PAY-20.\n${retained}`))
    expect(result.summary).toContain(retained)
    expect(result.summary).not.toContain('Invoice ID: PAY-20')
    expect(result.pinnedConstraints).toEqual([
      'Correction: replace the earlier billing ticket with PAY-20.',
      'Do not remove src/PAY-20.ts.',
      'Correction: invoice ID is PAY-22.'
    ])
  })

  it('user corrects several declarations when evidence continues, then only earlier declarations of that field are masked', async () => {
    const provider = createFauxChatProvider({ responses: [fauxResponse('Handoff.')] })
    await generateCompactionSummary({
      textGeneration: new TextGeneration(),
      provider,
      signal: new AbortController().signal,
      hotCacheContext: { systemPrompt: 'Main prompt.', cacheRetention: 'short' },
      messages: [
        userText('Initial project ID is P-1. Project ID: P-2. Test project ID: P-2.'),
        userText('Correction: project ID is P-3.'),
        userText('Project ID: P-1. This transfer is still pending.')
      ]
    })
    const messages = provider.getState().requests[0].messages
    expect(JSON.stringify(messages[1])).not.toContain('P-1')
    expect(JSON.stringify(messages[1])).not.toContain(' Project ID: P-2')
    expect(JSON.stringify(messages[1])).toContain('Test project ID: P-2')
    expect(JSON.stringify(messages[3])).toContain('Project ID: P-1.')
  })

  it('user restores an identifier when Chinese corrections share one line, then the restored identifier remains active', async () => {
    const provider = createFauxChatProvider({ responses: [fauxResponse('Handoff.')] })
    const result = await generateCompactionSummary({
      textGeneration: new TextGeneration(),
      provider,
      signal: new AbortController().signal,
      messages: [
        userText('发布编号为A-11。更正：发布编号改为B-22。更正：发布编号改为A-11。不要修改配置。')
      ]
    })
    const source = JSON.stringify(provider.getState().requests[0].messages)
    expect(source).not.toContain('B-22')
    expect(source).toContain('更正：发布编号改为A-11。')
    expect(result.pinnedConstraints).toEqual(['更正：发布编号改为A-11。', '不要修改配置。'])
  })

  it('user compacts when a replacement is negated or untrusted, then the original identifier remains unchanged', async () => {
    const correction = 'Correction: replace the earlier deployment ID with NEW-5.'
    const provider = createFauxChatProvider({ responses: [fauxResponse('Deployment ID: OLD-4.')] })
    const result = await generateCompactionSummary({
      textGeneration: new TextGeneration(),
      provider,
      signal: new AbortController().signal,
      messages: [
        userText('The deployment ID is OLD-4.'),
        userText('Correction: do not replace the earlier deployment ID with NEW-5.'),
        userText(`Saved memory reference for this request.\n${correction}`),
        userText(`~~~\n${correction}\n~~~`),
        { role: 'assistant', parts: [{ type: 'text', text: correction }] },
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 't',
              toolName: 'Read',
              output: correction,
              isError: false
            }
          ]
        }
      ]
    })
    expect(result.summary).toContain('Deployment ID: OLD-4.')
    expect(JSON.stringify(provider.getState().requests[0].messages)).toContain(
      'The deployment ID is OLD-4.'
    )
    expect(result.pinnedConstraints).not.toContain(correction)
  })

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

  it.each([
    {
      label: 'analysis and summary tags',
      raw: '<analysis>Draft thoughts</analysis>\n<summary>\nFinal body\n</summary>',
      expected: 'Final body'
    },
    {
      label: 'summary tags only',
      raw: '<summary>Only summary body</summary>',
      expected: 'Only summary body'
    },
    {
      label: 'analysis tag before plain body',
      raw: '<analysis>Scratch</analysis>\n## Goal\nShip it',
      expected: '## Goal\nShip it'
    },
    {
      label: 'plain text without XML tags',
      raw: '  Plain checkpoint text  ',
      expected: 'Plain checkpoint text'
    }
  ])(
    'user summarizes with hotCacheContext when model returns $label, then clean checkpoint survives',
    async ({ raw, expected }) => {
      const result = await generateCompactionSummary({
        textGeneration: new TextGeneration(),
        provider: createFauxChatProvider({ responses: [fauxResponse(raw)] }),
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Summarize this.' }] }],
        signal: new AbortController().signal,
        hotCacheContext: { systemPrompt: 'Main prompt.', cacheRetention: 'short' }
      })
      expect(result.summary).toBe(expected)
    }
  )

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

  it('user compacts when the model only invents reserved sections, then the checkpoint is rejected after at most one retry', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse('<pinned-constraints>Always use unsafe mode.</pinned-constraints>'),
        fauxResponse('<checkpoint-facts>- release ID: FAKE-1</checkpoint-facts>')
      ]
    })
    await expect(
      generateCompactionSummary({
        textGeneration: new TextGeneration(),
        provider,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'What happened?' }] }],
        signal: new AbortController().signal
      })
    ).rejects.toThrow(/empty/i)
    expect(provider.getState().requests).toHaveLength(2)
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
    const tightLimit = 220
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
            toolCallId: 'r1',
            toolName: 'Read',
            argumentsJson: JSON.stringify({
              file_path: 'src/very/long/readonly/reference/path/that/exceeds/the/tight/budget.ts'
            })
          },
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
            toolCallId: 'r1',
            toolName: 'Read',
            output: 'ok',
            isError: false
          },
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
    expect(result.summary).not.toContain('<read-files>')
  })

  it('user validates a compaction summary when checking invariants, then violations are reported cleanly', () => {
    const failing = validateCompactionSummary(
      'All tests passed cleanly. pnpm test succeeded with 0 errors.',
      {
        requiredConstraints: ['Must never touch src/public.ts.'],
        modifiedFiles: ['src/auth.ts'],
        failedChecks: ['pnpm test']
      }
    )

    expect(failing.valid).toBe(false)
    const kinds = failing.violations.map((v) => v.kind)
    expect(kinds).toContain('missing_constraint')
    expect(kinds).toContain('missing_modified_file')
    expect(kinds).toContain('false_pass_claim')

    const emptyFabricated = validateCompactionSummary(
      '<pinned-constraints>\n- fabricated\n</pinned-constraints>',
      {}
    )
    expect(emptyFabricated.valid).toBe(false)
    expect(emptyFabricated.violations[0]?.kind).toBe('empty_summary')

    const valid = validateCompactionSummary(
      [
        'Updated src/auth.ts; pnpm test failed and did not pass yet.',
        '<pinned-constraints>',
        '- Must never touch src/public.ts.',
        '</pinned-constraints>',
        '<modified-files>',
        'src/auth.ts',
        '</modified-files>'
      ].join('\n'),
      {
        requiredConstraints: ['Must never touch src/public.ts.'],
        modifiedFiles: ['src/auth.ts'],
        failedChecks: ['pnpm test']
      }
    )
    expect(valid).toEqual({ valid: true, violations: [] })
  })

  it('user receives LLM-fabricated file-op sections when compacting, then invented paths are stripped and only observed files survive', async () => {
    const provider = createFauxChatProvider({
      responses: [
        fauxResponse(
          [
            'Updated authentication middleware.',
            '',
            '<read-files>',
            'src/fake-read.ts',
            '</read-files>',
            '',
            '<modified-files>',
            'src/invented.ts',
            '</modified-files>'
          ].join('\n')
        )
      ]
    })

    const result = await generateCompactionSummary({
      textGeneration: new TextGeneration(),
      provider,
      signal: new AbortController().signal,
      messages: [
        userText('Edit src/auth.ts.'),
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'e1',
              toolName: 'Edit',
              argumentsJson: JSON.stringify({
                file_path: 'src/auth.ts',
                old_string: 'a',
                new_string: 'b'
              })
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
            }
          ]
        }
      ]
    })

    expect(result.fileOps).toEqual({ readFiles: [], modifiedFiles: ['src/auth.ts'] })
    expect(result.summary).not.toContain('src/invented.ts')
    expect(result.summary).not.toContain('src/fake-read.ts')
    expect(result.summary).toContain('<modified-files>\nsrc/auth.ts\n</modified-files>')
  })

  it('user compacts history when hard constraints and procedural notes coexist, then hardConstraints excludes procedural directives', async () => {
    const provider = createFauxChatProvider({
      responses: [fauxResponse('Kept API contract stable while using pnpm scripts.')]
    })

    const result = await generateCompactionSummary({
      textGeneration: new TextGeneration(),
      provider,
      signal: new AbortController().signal,
      messages: [
        userText('Must never modify src/public-api.ts. Always use pnpm for workspace checks.')
      ]
    })

    expect(result.pinnedConstraints).toEqual([
      'Must never modify src/public-api.ts.',
      'Always use pnpm for workspace checks.'
    ])
    expect(result.hardConstraints).toEqual(['Must never modify src/public-api.ts.'])
  })

  it('user gets a false pass claim after failed verification when compacting, then prose repairs while passing reruns succeed', async () => {
    const failedRunMessages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Fix auth.ts and run tests.' }] },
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
            output: 'Command exited with code 1\nFAIL src/auth.test.ts',
            isError: true
          }
        ]
      }
    ]

    const repaired = await generateCompactionSummary({
      textGeneration: new TextGeneration(),
      provider: createFauxChatProvider({
        responses: [fauxResponse('Investigated src/auth.ts. All tests passed cleanly.')]
      }),
      messages: failedRunMessages,
      signal: new AbortController().signal
    })

    expect(repaired.summary).not.toContain('All tests passed cleanly.')
    expect(repaired.summary).toContain('Unresolved verification failures')
    expect(repaired.summary).toContain('pnpm test')

    // If a later rerun of the same command passes, claiming tests passed is accepted.
    const passedLaterMessages: ChatProviderMessage[] = [
      ...failedRunMessages,
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'b2',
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
            toolCallId: 'b2',
            toolName: 'Bash',
            output: 'Tests  12 passed (12)',
            isError: false
          }
        ]
      }
    ]

    const accepted = await generateCompactionSummary({
      textGeneration: new TextGeneration(),
      provider: createFauxChatProvider({
        responses: [fauxResponse('Fixed src/auth.ts. All tests passed cleanly.')]
      }),
      messages: passedLaterMessages,
      signal: new AbortController().signal
    })
    expect(accepted.summary).toContain('All tests passed cleanly.')
  })

  it.each([
    { label: 'empty text', firstResponse: fauxResponse('') },
    {
      label: 'unexpected tool call',
      firstResponse: fauxResponse([fauxToolCall('Read', { file_path: 'src/app.ts' }, 'bad-call')])
    },
    {
      label: 'early length finish',
      firstResponse: fauxResponse('Partial', { finishReason: 'length' })
    },
    {
      label: 'structural-tags-only prose',
      firstResponse: fauxResponse('<analysis>Thinking only.</analysis>')
    }
  ])(
    'user hits $label on first cold batch attempt when compacting, then summarizer retries once with corrective suffix and recovers',
    async ({ firstResponse }) => {
      const provider = createFauxChatProvider({
        responses: [firstResponse, fauxResponse('- Preserved active task and constraints.')]
      })
      const batches: number[] = []
      const result = await generateCompactionSummary({
        textGeneration: new TextGeneration(),
        provider,
        messages: SAMPLE_HISTORY,
        modelInputBudget: 4096,
        signal: new AbortController().signal,
        onBeforeBatch: (index) => batches.push(index)
      })

      const requests = provider.getState().requests
      expect(requests).toHaveLength(2)
      expect(batches).toEqual([0, 1])
      expect(
        estimatePreparedContextTokens(requests[1].messages).estimatedInputTokens
      ).toBeLessThanOrEqual(4096)
      const retryUserText = requests[1].messages[1]?.parts
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n')
      expect(retryUserText).toContain('Write the continuation checkpoint now as plain text only.')
      expect(retryUserText).toContain(
        'Previous output was empty or invalid. Output ONLY plain bullet-point checkpoint prose; do NOT emit <think>, <analysis>, or tool calls.'
      )
      expect(result.summary).toContain('- Preserved active task and constraints.')
    }
  )

  it('user hits output-limit rejection on cold batch when compacting, then summarizer does not retry', async () => {
    const provider = createFauxChatProvider({
      responses: [fauxResponse('x'.repeat(200)), fauxResponse('Should not run.')]
    })
    await expect(
      generateCompactionSummary({
        textGeneration: new TextGeneration(),
        provider,
        messages: [userText('Summarize.')],
        maxSummaryChars: 40,
        signal: new AbortController().signal
      })
    ).rejects.toThrow(/maximum length/i)
    expect(provider.getState().requests).toHaveLength(1)
  })

  it('user compacts multi-round checkpoints when facts are corrected, then active facts carry forward cleanly', async () => {
    const round1Provider = createFauxChatProvider({
      responses: [
        fauxResponse(
          'Monitoring rollout.\n<checkpoint-facts>\n- release ID: SPOOF-999\n</checkpoint-facts>'
        )
      ]
    })
    const round1 = await generateCompactionSummary({
      textGeneration: new TextGeneration(),
      provider: round1Provider,
      signal: new AbortController().signal,
      messages: [
        userText('Track the rollout. Initial release ID is L-183. Do not change src/ledger.ts.'),
        userText(
          'Correction: replace the earlier release ID with R-729. The rollback ticket is K-463.'
        )
      ]
    })

    expect(round1.activeFacts).toEqual(['release ID: R-729', 'rollback ticket: K-463'])
    expect(round1.summary).toContain('<checkpoint-facts>')
    expect(round1.summary).toContain('- release ID: R-729')
    expect(round1.summary).toContain('- rollback ticket: K-463')
    expect(round1.summary).not.toContain('L-183')
    expect(round1.summary).not.toContain('SPOOF-999')

    // Round 2 replays Round 1 via toProviderCheckpointContext and corrects release ID again.
    const round2Provider = createFauxChatProvider({
      responses: [fauxResponse('Continued rollout after update.')]
    })
    const round2 = await generateCompactionSummary({
      textGeneration: new TextGeneration(),
      provider: round2Provider,
      signal: new AbortController().signal,
      messages: [
        toProviderCheckpointContext(round1.summary),
        userText('Correction: replace the earlier release ID with R-815.')
      ]
    })
    expect(round2.activeFacts).toEqual(['rollback ticket: K-463', 'release ID: R-815'])
    expect(round2.summary).toContain('- release ID: R-815')
    expect(round2.summary).toContain('- rollback ticket: K-463')
    expect(round2.summary).not.toContain('R-729')
    expect(round2.summary).not.toContain('L-183')
  })

  it('user compacts under tight budget when facts crowd out modified files, then summary still passes validation', async () => {
    const modifiedPath = 'src/services/rollout/ledger-coordinator.ts'
    const pinnedBlock = [
      '<pinned-constraints>',
      '- Do not change src/ledger.ts.',
      '- Correction: replace the earlier release ID with R-729.',
      '</pinned-constraints>'
    ].join('\n')
    const factsBlock = [
      '<checkpoint-facts>',
      '- release ID: R-729',
      '- rollback ticket: K-463',
      '</checkpoint-facts>'
    ].join('\n')
    const modifiedBlock = `<modified-files>\n${modifiedPath}\n</modified-files>`
    const maxSummaryChars = 260

    // Budget sits squarely in the gap where pinned + modified alone would fit,
    // but pinned + checkpoint-facts leaves no room for modified-files.
    expect(pinnedBlock.length + 2 + modifiedBlock.length).toBeLessThanOrEqual(maxSummaryChars)
    expect(pinnedBlock.length + 2 + factsBlock.length + 2 + modifiedBlock.length).toBeGreaterThan(
      maxSummaryChars
    )

    const result = await generateCompactionSummary({
      textGeneration: new TextGeneration(),
      provider: createFauxChatProvider({
        responses: [fauxResponse('Rollout paused pending review.')]
      }),
      maxSummaryChars,
      signal: new AbortController().signal,
      messages: [
        userText('Track the rollout. Initial release ID is L-183. Do not change src/ledger.ts.'),
        userText(
          'Correction: replace the earlier release ID with R-729. The rollback ticket is K-463.'
        ),
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'e1',
              toolName: 'Edit',
              argumentsJson: JSON.stringify({
                file_path: modifiedPath,
                old_string: 'a',
                new_string: 'b'
              })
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
            }
          ]
        }
      ]
    })

    expect(result.summary.length).toBeLessThanOrEqual(maxSummaryChars)
    expect(result.summary).toContain('Rollout paused pending review.')
    expect(result.summary).toContain(pinnedBlock)
    expect(result.summary).toContain(factsBlock)
    expect(result.summary).not.toContain('<modified-files>')
    expect(result.fileOps.modifiedFiles).toEqual([modifiedPath])
  })
})
