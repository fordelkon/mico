import type { ChatProviderMessage, ChatProviderToolResultPart } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { estimatePreparedContextTokens } from './context-estimator'
import { TurnObservations } from './observations'
import { prepareTextInput, prepareTurnInput, ProviderInputLimitExceeded } from './provider-input'

describe('tool history projection', () => {
  it.each([
    ['SearchMemory', 'records'],
    ['SearchMcpTools', 'tools'],
    ['SearchSkills', 'skills']
  ])(
    'user searches with %s when space runs low, then the model gets only whole entries and a truncation notice',
    (toolName, key) => {
      const matches = [
        { name: 'exact', description: 'A complete match' },
        { name: 'other', description: 'partial'.repeat(2000) }
      ]
      const output = JSON.stringify({ [key]: matches, nextOffset: 50 })
      const { request, measurement } = prepareTurnInput({
        history: [
          {
            role: 'tool',
            parts: [{ type: 'tool-result', toolName, toolCallId: 'query', isError: false, output }]
          }
        ],
        prepareMessages: (messages) => [...messages],
        thinkingEffort: 'none',
        signal: new AbortController().signal,
        applicationInputBudgetTokens: 200
      })
      const result = request.messages[0].parts[0]
      if (result.type !== 'tool-result') throw new Error('Expected a search result')
      const page = JSON.parse(result.output)
      expect(page[key]).toEqual(matches.slice(0, 1))
      expect(page.truncated).toBe(true)
      expect(page.nextOffset).toBeUndefined()
      expect(measurement.estimatedInputTokens).toBeLessThanOrEqual(200)
    }
  )

  it.each([false, true])(
    'user reviews an edit when tools are available (%s), then only successful paired arguments can be archived',
    (toolsAllowed) => {
      const argumentsJson = JSON.stringify({
        file_path: 'file',
        old_string: 'x'.repeat(2000),
        new_string: 'changed'
      })
      const calls = ['denied', 'success', 'missing'].map((toolCallId) => ({
        type: 'tool-call' as const,
        toolName: 'Edit',
        toolCallId,
        argumentsJson
      }))
      const history: ChatProviderMessage[] = [
        {
          role: 'assistant',
          parts: calls,
          replay: { provider: 'openai-responses', responseId: 'old' }
        },
        {
          role: 'tool',
          parts: ['denied', 'success'].map((toolCallId) => ({
            type: 'tool-result',
            toolName: 'Edit',
            toolCallId,
            isError: toolCallId === 'denied',
            output: toolCallId
          }))
        }
      ]
      const observations = new TurnObservations()
      const { request, measurement } = prepareTurnInput({
        history,
        toolsAllowed,
        toolContext: { observations, definitions: [], historyBudgets: new Map() },
        prepareMessages: (messages) => [...messages],
        thinkingEffort: 'none',
        signal: new AbortController().signal,
        applicationInputBudgetTokens: 1200
      })
      const message = request.messages[0]
      expect(message.parts).toMatchObject([
        calls[0],
        { toolCallId: 'success', argumentsJson: expect.stringContaining('archivedArguments') },
        calls[2]
      ])
      expect(message).not.toHaveProperty('replay')
      expect(request.messages[1]).toEqual(history[1])
      expect(measurement.archivedToolInputs).toBe(1)
      expect(measurement.estimatedInputTokens).toBeLessThanOrEqual(1200)
      expect(measurement.estimatedInputTokens).toBe(
        estimatePreparedContextTokens(request.messages).estimatedInputTokens
      )
      expect(calls[1].argumentsJson).toBe(argumentsJson)
    }
  )

  it('user retrieves evidence when a page exceeds the remaining budget, then the next page starts after the last intact character', () => {
    const text = '😀"'.repeat(500)
    const output = JSON.stringify({ offset: 33, text, nextOffset: null })
    const { request, measurement } = prepareTurnInput({
      history: [
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'page',
              toolName: 'ReadToolResult',
              output,
              isError: false
            }
          ]
        }
      ],
      prepareMessages: (messages) => [...messages],
      applicationInputBudgetTokens: 100,
      signal: new AbortController().signal,
      thinkingEffort: 'none'
    })
    const part = request.messages[0].parts[0]
    if (part.type !== 'tool-result') throw new Error('Expected a retrieved page')
    const page = JSON.parse(part.output)
    expect(page.offset).toBe(33)
    expect(page.text.length).toBeGreaterThan(0)
    expect(page.text.isWellFormed()).toBe(true)
    expect(page.text).toBe(text.slice(0, page.nextOffset - 33))
    expect(measurement.estimatedInputTokens).toBeLessThanOrEqual(100)
    expect(measurement.estimatedInputTokens).toBe(
      estimatePreparedContextTokens(request.messages).estimatedInputTokens
    )
  })

  it('user repeats a large read when call IDs are reused, then the first copy stays intact and later duplicates collapse', () => {
    const output = 'x'.repeat(16_384)
    const read = (output: string): ChatProviderMessage => ({
      role: 'tool',
      parts: [{ type: 'tool-result', toolName: 'Read', toolCallId: 'same', output, isError: false }]
    })
    const observations = new TurnObservations()
    const history = [read(output), read(output + 'changed'), read(output)]
    const { measurement, request } = prepareTurnInput({
      history,
      prepareMessages: (messages) => [...messages],
      toolContext: { definitions: [], historyBudgets: new Map(), observations },
      signal: new AbortController().signal,
      thinkingEffort: 'none'
    })
    const outputs = request.messages.flatMap((message) =>
      message.role === 'tool' ? message.parts.map((part) => part.output) : []
    )
    expect(outputs.slice(0, 2)).toEqual([output, output + 'changed'])
    expect(Buffer.byteLength(outputs[2])).toBeLessThanOrEqual(128)
    const handle = /handle=([a-f0-9]+)/.exec(outputs[2])?.[1] ?? ''
    expect(observations.get(handle)).toBe(output)
    expect(new TurnObservations().get(handle)).toBeUndefined()
    expect(measurement.shortenedToolResults).toBe(1)
    expect(measurement.estimatedInputTokens).toBe(
      estimatePreparedContextTokens(request.messages).estimatedInputTokens
    )
  })
  it('user delegates when long reports exceed the budget, then reports shrink and worker errors stay intact', () => {
    const failed = { task: 'Second', status: 'failed', error: 'Could not read file.' }
    const report = 'start' + '界'.repeat(8000) + 'end'
    const output = JSON.stringify([{ task: 'First', status: 'completed', report }, failed])
    const { request, measurement } = prepareTurnInput({
      history: [
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'delegate',
              toolName: 'DelegateResearch',
              output,
              isError: false
            }
          ]
        }
      ],
      prepareMessages: (history) => [...history],
      thinkingEffort: 'none',
      signal: new AbortController().signal,
      applicationInputBudgetTokens: 1000
    })
    expect(measurement.estimatedInputTokens).toBeLessThanOrEqual(1000)
    const result = request.messages[0].parts[0]
    if (result.type !== 'tool-result') throw new Error('Expected a research result')
    expect(JSON.parse(result.output)).toEqual([
      {
        task: 'First',
        status: 'completed',
        report: expect.stringMatching(/^start.*shortened.*end$/s)
      },
      failed
    ])
  })
  it('user reaches the input budget when reading files, then earlier observations shrink before recent evidence', () => {
    const read = (toolCallId: string, output: string): ChatProviderToolResultPart => ({
      type: 'tool-result',
      toolCallId,
      toolName: 'Read',
      output,
      isError: false
    })
    const first = read('first', 'start-' + '界'.repeat(1_000) + '-end')
    const failed = { ...read('error', 'failure'.repeat(100)), isError: true }
    const receipt = { ...read('edit', 'commit'.repeat(100)), toolName: 'Edit' }
    const last = read('last', 'new evidence'.repeat(100))
    const history: ChatProviderMessage[] = [
      { role: 'tool', parts: [first, failed, receipt] },
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'previous' },
        parts: [{ type: 'tool-call', toolCallId: 'last', toolName: 'Read', argumentsJson: '{}' }]
      },
      { role: 'tool', parts: [last] }
    ]
    const { request, measurement } = prepareTurnInput({
      history,
      prepareMessages: (messages) => [
        { role: 'system', parts: [{ type: 'text', text: 'Extra instructions.'.repeat(50) }] },
        ...messages
      ],
      applicationInputBudgetTokens: 1_400,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(measurement).toMatchObject({
      applicationInputBudgetTokens: 1_400,
      shortenedToolResults: 1
    })
    expect(measurement.estimatedInputTokens).toBeLessThanOrEqual(1_400)
    expect(measurement.estimatedInputTokens).toBe(
      estimatePreparedContextTokens(request.messages).estimatedInputTokens
    )
    expect(request.messages[1]).toMatchObject({
      parts: [
        {
          toolCallId: 'first',
          output: expect.stringMatching(/^start-界+\n\n.*shortened.*\n\n界+-end$/)
        },
        failed,
        receipt
      ]
    })
    expect(request.messages[2]).not.toHaveProperty('replay')
    expect(request.messages[3]).toEqual(history[2])
    expect(first.output).toHaveLength(1_010)
  })

  it('user reads four large files across steps when total exceeds 96 KiB, then earlier projected messages stay byte-identical', () => {
    const observations = new TurnObservations()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const makeBatch = (id: string, fill: string, bytes: number): ChatProviderMessage => ({
      role: 'tool',
      parts: [
        {
          type: 'tool-result',
          toolCallId: id,
          toolName: 'Read',
          isError: false,
          output: `start-${id}-${fill.repeat(bytes)}-end`
        }
      ]
    })
    const oversizedRead: ChatProviderToolResultPart = {
      type: 'tool-result',
      toolCallId: 'oversized',
      toolName: 'Read',
      isError: false,
      output: 'head-' + 'z'.repeat(50 * 1024) + '-tail'
    }
    const preserved = [
      {
        type: 'tool-result' as const,
        toolCallId: 'skill',
        toolName: 'LoadSkill',
        isError: false,
        output: 'k'.repeat(50 * 1024)
      },
      {
        type: 'tool-result' as const,
        toolCallId: 'failed',
        toolName: 'Bash',
        isError: true,
        output: 'e'.repeat(50 * 1024)
      }
    ]

    const history: ChatProviderMessage[] = [{ role: 'tool', parts: [oversizedRead, ...preserved] }]
    const snapshots: ChatProviderMessage[][] = []
    const steps = [
      makeBatch('f1', 'a', 30 * 1024),
      makeBatch('f2', 'b', 30 * 1024),
      makeBatch('f3', 'c', 30 * 1024),
      makeBatch('f4', 'd', 30 * 1024)
    ]

    for (const batch of steps) {
      history.push(batch)
      const { request } = prepareTurnInput({
        history,
        prepareMessages: (messages) => [...messages],
        toolContext,
        thinkingEffort: 'none',
        signal: new AbortController().signal
      })
      snapshots.push(request.messages)
    }

    // Oversized observation is capped at 32 KiB on ingest, while LoadSkill and errors stay intact.
    const firstBatch = snapshots[0][0]
    if (firstBatch.role !== 'tool') throw new Error('Expected first tool batch.')
    expect(Buffer.byteLength(firstBatch.parts[0].output)).toBeLessThanOrEqual(32 * 1024)
    const handle = /ReadToolResult handle=([a-f0-9]+)/.exec(firstBatch.parts[0].output)?.[1] ?? ''
    expect(observations.get(handle)).toBe(oversizedRead.output)
    expect(firstBatch.parts.slice(1)).toEqual(preserved)

    // Every earlier projected message stays byte-for-byte identical as new 30 KiB reads arrive (>120 KiB total).
    for (let step = 1; step < snapshots.length; step += 1) {
      expect(snapshots[step].slice(0, snapshots[step - 1].length)).toEqual(snapshots[step - 1])
    }
  })

  it('user crosses the input budget when reading files, then one batch sweep reclaims headroom so the next step stays stable', () => {
    const observations = new TurnObservations()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const makeRead = (id: string, ch: string, chars: number): ChatProviderMessage => ({
      role: 'tool',
      parts: [
        {
          type: 'tool-result',
          toolCallId: id,
          toolName: 'Read',
          isError: false,
          output: `${id}-start-${ch.repeat(chars)}-end`
        }
      ]
    })

    const budget = 3_600
    const history: ChatProviderMessage[] = [
      makeRead('b0', 'a', 4_000),
      makeRead('b1', 'b', 4_000),
      makeRead('b2', 'c', 4_000),
      makeRead('b3', 'd', 4_000)
    ]

    const step4 = prepareTurnInput({
      history,
      prepareMessages: (messages) => [...messages],
      toolContext,
      applicationInputBudgetTokens: budget,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })

    // Sawtooth phase reclaims ~25% headroom in one batch while preserving the newest batch.
    expect(step4.measurement.estimatedInputTokens).toBeLessThanOrEqual(Math.floor(budget * 0.75))
    expect(step4.measurement.estimatedInputTokens).toBe(
      estimatePreparedContextTokens(step4.request.messages).estimatedInputTokens
    )
    const compactedFirst = step4.request.messages[0]
    if (compactedFirst.role !== 'tool') throw new Error('Expected compacted first batch.')
    expect(Buffer.byteLength(compactedFirst.parts[0].output)).toBeLessThanOrEqual(512)
    const handle =
      /ReadToolResult handle=([a-f0-9]+)/.exec(compactedFirst.parts[0].output)?.[1] ?? ''
    const originalFirst = history[0]
    if (originalFirst.role !== 'tool') throw new Error('Expected original first batch.')
    expect(observations.get(handle)).toBe(originalFirst.parts[0].output)
    expect(step4.request.messages[3]).toEqual(history[3])

    // The next step fits inside the reclaimed headroom without mutating any earlier message.
    const step5History = [...history, makeRead('b4', 'e', 400)]
    const step5 = prepareTurnInput({
      history: step5History,
      prepareMessages: (messages) => [...messages],
      toolContext,
      applicationInputBudgetTokens: budget,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(step5.request.messages.slice(0, step4.request.messages.length)).toEqual(
      step4.request.messages
    )
    expect(step5.measurement.estimatedInputTokens).toBeLessThanOrEqual(budget)
    expect(step5.measurement.estimatedInputTokens).toBe(
      estimatePreparedContextTokens(step5.request.messages).estimatedInputTokens
    )
  })

  it('user resumes after prompt cache expires when idleTtlExpired is set, then older observations compact to handles', () => {
    const observations = new TurnObservations()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const output = 'start-' + '界'.repeat(4_000) + '-end'
    const result = (
      toolCallId: string,
      toolName: string,
      suffix: string,
      isError = false
    ): ChatProviderToolResultPart => ({
      type: 'tool-result',
      toolCallId,
      toolName,
      isError,
      output: `${output}-${suffix}`
    })
    const old = result('old', 'Read', 'old')
    const preserved = [
      result('instructions', 'LoadSkill', 'skill'),
      result('failed', 'Bash', 'err', true)
    ]
    const recent = [result('recent-a', 'Read', 'a'), result('recent-b', 'Grep', 'b')]
    const history: ChatProviderMessage[] = [
      { role: 'tool', parts: [old, ...preserved] },
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'previous' },
        parts: recent.map(({ toolCallId, toolName }) => ({
          type: 'tool-call',
          toolCallId,
          toolName,
          argumentsJson: '{}'
        }))
      },
      { role: 'tool', parts: recent }
    ]

    const warm = prepareTurnInput({
      history,
      prepareMessages: (messages) => [...messages],
      toolContext,
      idleTtlExpired: false,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(warm.request.messages).toEqual(history)

    const expired = prepareTurnInput({
      history,
      prepareMessages: (messages) => [...messages],
      toolContext,
      idleTtlExpired: true,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    const first = expired.request.messages[0]
    if (first.role !== 'tool') throw new Error('Expected replayed tool results.')
    expect(first.parts[0]).toMatchObject({
      toolCallId: 'old',
      toolName: 'Read',
      isError: false,
      output: expect.stringMatching(/^start-.*ReadToolResult handle=[a-f0-9]+.*-old$/s)
    })
    expect(Buffer.byteLength(first.parts[0].output)).toBeLessThanOrEqual(512)
    expect(first.parts[0].output).not.toContain('\uFFFD')
    const handle = /ReadToolResult handle=([a-f0-9]+)/.exec(first.parts[0].output)?.[1] ?? ''
    expect(observations.get(handle)).toBe(old.output)
    expect(first.parts.slice(1)).toEqual(preserved)
    expect(expired.request.messages[1]).not.toHaveProperty('replay')
    expect(expired.request.messages[2]).toEqual(history[2])
    expect(old.output).toBe(`${output}-old`)
    expect(history[1]).toHaveProperty('replay.responseId', 'previous')

    // Monotonic budget latch: once an observation was compacted after TTL expiry,
    // the following warm step must NOT re-inflate it back to 12 KiB and bust the new cache.
    const nextStepHistory: ChatProviderMessage[] = [
      ...history,
      {
        role: 'tool',
        parts: [result('step-4-read', 'Read', 'fresh')]
      }
    ]
    const nextWarm = prepareTurnInput({
      history: nextStepHistory,
      prepareMessages: (messages) => [...messages],
      toolContext,
      idleTtlExpired: false,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(nextWarm.request.messages.slice(0, expired.request.messages.length)).toEqual(
      expired.request.messages
    )
  })

  it('user replays multibyte tool output when the budget splits a character, then both ends stay readable', () => {
    const output = '界'.repeat(40)
    const result: ChatProviderToolResultPart = {
      type: 'tool-result',
      toolCallId: 'read-1',
      toolName: 'Read',
      output,
      isError: false
    }
    const { request } = prepareTurnInput({
      history: [{ role: 'tool', parts: [result] }],
      prepareMessages: (history) => [...history],
      toolContext: { definitions: [], historyBudgets: new Map([['Read', 64]]) },
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })

    expect(request.messages).toMatchObject([
      {
        role: 'tool',
        parts: [
          {
            output: '界界界界\n\n[Tool output shortened for model context.]\n\n界'
          }
        ]
      }
    ])
    expect(result.output).toBe(output)
  })

  it('user sweeps copy 1 after duplicate collapse when cache TTL expires, then copy 2 never re-inflates even after structuredClone', () => {
    const observations = new TurnObservations()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const payload = `start-${'a'.repeat(10_000)}-end`
    const readBatch = (toolCallId: string, output: string): ChatProviderMessage => ({
      role: 'tool',
      parts: [{ type: 'tool-result', toolCallId, toolName: 'Read', output, isError: false }]
    })

    // Step 2: Copy 1 stays intact, Copy 2 collapses to <= 128 B and latches.
    const step2History: ChatProviderMessage[] = [
      readBatch('call-1', payload),
      readBatch('call-2', payload)
    ]
    const step2 = prepareTurnInput({
      history: step2History,
      prepareMessages: (messages) => [...messages],
      toolContext,
      idleTtlExpired: false,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    const step2Copy2 = step2.request.messages[1]
    if (step2Copy2.role !== 'tool') throw new Error('Expected copy 2 tool result.')
    expect(Buffer.byteLength(step2Copy2.parts[0].output)).toBeLessThanOrEqual(128)

    // Step 3: Idle TTL sweeps Copy 1 down to <= 512 B; Copy 2 stays <= 128 B.
    const step3History: ChatProviderMessage[] = [
      ...structuredClone(step2History),
      readBatch('call-3', 'fresh-'.repeat(500))
    ]
    const step3 = prepareTurnInput({
      history: step3History,
      prepareMessages: (messages) => [...messages],
      toolContext,
      idleTtlExpired: true,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    const step3Copy1 = step3.request.messages[0]
    const step3Copy2 = step3.request.messages[1]
    if (step3Copy1.role !== 'tool' || step3Copy2.role !== 'tool') {
      throw new Error('Expected tool results on step 3.')
    }
    expect(Buffer.byteLength(step3Copy1.parts[0].output)).toBeLessThanOrEqual(512)
    expect(Buffer.byteLength(step3Copy2.parts[0].output)).toBeLessThanOrEqual(128)

    // Step 4: Warm replay over structuredClone(history) must keep Copy 1 at 512 B and Copy 2 at 128 B.
    const step4History: ChatProviderMessage[] = [
      ...structuredClone(step3History),
      readBatch('call-4', 'another-'.repeat(200))
    ]
    const step4 = prepareTurnInput({
      history: step4History,
      prepareMessages: (messages) => [...messages],
      toolContext,
      idleTtlExpired: false,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(step4.request.messages.slice(0, step3.request.messages.length)).toEqual(
      step3.request.messages
    )
    const step4Copy2 = step4.request.messages[1]
    if (step4Copy2.role !== 'tool') throw new Error('Expected copy 2 tool result on step 4.')
    expect(Buffer.byteLength(step4Copy2.parts[0].output)).toBeLessThanOrEqual(128)
  })

  it('user shrinks DelegateResearch under budget when space later opens, then research preview stays latched across clones', () => {
    const observations = new TurnObservations()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const output = JSON.stringify([
      { task: 'Audit', status: 'completed', report: `begin-${'r'.repeat(8_000)}-finish` }
    ])
    const researchMsg: ChatProviderMessage = {
      role: 'tool',
      parts: [
        {
          type: 'tool-result',
          toolCallId: 'delegate-1',
          toolName: 'DelegateResearch',
          output,
          isError: false
        }
      ]
    }

    const tight = prepareTurnInput({
      history: [researchMsg],
      prepareMessages: (messages) => [...messages],
      toolContext,
      applicationInputBudgetTokens: 400,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    const tightResult = tight.request.messages[0]
    if (tightResult.role !== 'tool') throw new Error('Expected DelegateResearch tool result.')
    expect(Buffer.byteLength(tightResult.parts[0].output)).toBeLessThan(Buffer.byteLength(output))

    // Later step with generous budget and cloned history must keep the latched research summary.
    const later = prepareTurnInput({
      history: [structuredClone(researchMsg)],
      prepareMessages: (messages) => [...messages],
      toolContext,
      applicationInputBudgetTokens: 20_000,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(later.request.messages[0]).toEqual(tight.request.messages[0])
  })

  it('user reads oversized outputs when using openai-responses, then ingest capping keeps responseId and eviction strips stale ones', () => {
    const observations = new TurnObservations()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const oversized = `head-${'z'.repeat(45 * 1024)}-tail`
    const medium = `med-${'m'.repeat(10 * 1024)}-end`
    const history: ChatProviderMessage[] = [
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'big-1',
            toolName: 'Read',
            output: oversized,
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'resp-after-big' },
        parts: [{ type: 'tool-call', toolCallId: 'med-1', toolName: 'Read', argumentsJson: '{}' }]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'med-1',
            toolName: 'Read',
            output: medium,
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'resp-after-med' },
        parts: [{ type: 'tool-call', toolCallId: 'dup-1', toolName: 'Read', argumentsJson: '{}' }]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'dup-1',
            toolName: 'Read',
            output: medium,
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'resp-after-dup' },
        parts: [{ type: 'tool-call', toolCallId: 'tail-1', toolName: 'Read', argumentsJson: '{}' }]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'tail-1',
            toolName: 'Read',
            output: 'small',
            isError: false
          }
        ]
      }
    ]

    // Warm step: ingest cap (big-1) and duplicate collapse (dup-1) are deterministic, so all anchors survive.
    const warm = prepareTurnInput({
      history,
      prepareMessages: (messages) => [...messages],
      toolContext,
      idleTtlExpired: false,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(warm.measurement.shortenedToolResults).toBe(2)
    expect(warm.request.messages[1]).toHaveProperty('replay.responseId', 'resp-after-big')
    expect(warm.request.messages[3]).toHaveProperty('replay.responseId', 'resp-after-med')
    expect(warm.request.messages[5]).toHaveProperty('replay.responseId', 'resp-after-dup')

    // TTL expiry retroactively shrinks big-1 and med-1, stripping all prior anchors.
    const expired = prepareTurnInput({
      history,
      prepareMessages: (messages) => [...messages],
      toolContext,
      idleTtlExpired: true,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(expired.request.messages[1]).not.toHaveProperty('replay')
    expect(expired.request.messages[3]).not.toHaveProperty('replay')
    expect(expired.request.messages[5]).not.toHaveProperty('replay')

    // A brand-new anchor created after the TTL sweep survives on the next warm step, while stale anchors remain stripped.
    const nextHistory: ChatProviderMessage[] = [
      ...structuredClone(history),
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'resp-post-eviction' },
        parts: [{ type: 'tool-call', toolCallId: 'tail-2', toolName: 'Read', argumentsJson: '{}' }]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'tail-2',
            toolName: 'Read',
            output: 'small-2',
            isError: false
          }
        ]
      }
    ]
    const postEviction = prepareTurnInput({
      history: nextHistory,
      prepareMessages: (messages) => [...messages],
      toolContext,
      idleTtlExpired: false,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(postEviction.request.messages[1]).not.toHaveProperty('replay')
    expect(postEviction.request.messages[3]).not.toHaveProperty('replay')
    expect(postEviction.request.messages[5]).not.toHaveProperty('replay')
    expect(postEviction.request.messages[7]).toHaveProperty(
      'replay.responseId',
      'resp-post-eviction'
    )
  })
})

describe('summary resource policy', () => {
  function history(output: string): ChatProviderMessage[] {
    return [
      {
        role: 'tool',
        parts: [
          { type: 'tool-result', toolCallId: 'read', toolName: 'Read', output, isError: false }
        ]
      }
    ]
  }

  it('user summarizes a large tool result when input fits, then the summary receives its complete evidence', () => {
    const output = `${'x'.repeat(40 * 1024)}MIDDLE-EVIDENCE${'y'.repeat(40 * 1024)}`
    const request = prepareTextInput({
      purpose: 'summary',
      instructions: 'Summarize.',
      history: history(output),
      signal: new AbortController().signal
    })

    const source = request.messages[1].parts[0]
    expect(source.type === 'text' ? source.text : '').toContain(output)
  })

  it.each([
    { name: 'multibyte evidence', output: '界'.repeat(400_000), instructions: 'Summarize.' },
    {
      name: 'instructions and evidence combined',
      output: 'x'.repeat(600_000),
      instructions: 'x'.repeat(500_000)
    }
  ])(
    'user summarizes oversized $name when it exceeds the byte budget, then request preparation refuses it',
    ({ output, instructions }) => {
      const source = history(output)

      expect(() =>
        prepareTextInput({
          purpose: 'summary',
          instructions,
          history: source,
          signal: new AbortController().signal
        })
      ).toThrow(ProviderInputLimitExceeded)
      expect(source).toEqual(history(output))
    }
  )
})
