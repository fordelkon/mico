import type { ChatProviderMessage, ChatProviderToolResultPart } from '@mico/ai-providers'
import type { ContextTokenBreakdown } from '@mico/protocol'
import { describe, expect, it } from 'vitest'
import { prepareSummaryRequest, ProviderInputLimitExceeded } from '../compaction/summary-envelope'
import { estimatePreparedContextTokens } from '../budget/estimator'
import { TurnObservations } from '../observations/projection-state'
import { ReplayAnchors } from '../replay/replay-anchors'
import { ProjectionTraceCollector } from '../diagnostics/trace-collector'
import { prepareTurnInput } from './prepare-turn-input'
import { PHASE2_SAWTOOTH_TARGET_RATIO } from './eviction'
import { crushStructuredJsonObservation } from './rendering/smart-crusher'
import { computeToolBatchDistances, snipSupersededExplorations } from './snip'

function sumBreakdown(breakdown: ContextTokenBreakdown): number {
  return (
    breakdown.systemAndTools +
    breakdown.workspaceGuidance +
    breakdown.skillsAndMcpCatalog +
    breakdown.recalledMemory +
    (breakdown.compactionCheckpoint ?? 0) +
    breakdown.conversationText +
    breakdown.toolObservations +
    breakdown.reasoning
  )
}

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
      expect(measurement.breakdown?.toolObservations).toBe(measurement.estimatedInputTokens)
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

    // Oversized Read and Bash error observations are capped at 32 KiB on ingest with recoverable
    // handles, while non-observation LoadSkill results stay intact.
    const firstBatch = snapshots[0][0]
    if (firstBatch.role !== 'tool') throw new Error('Expected first tool batch.')
    expect(Buffer.byteLength(firstBatch.parts[0].output)).toBeLessThanOrEqual(32 * 1024)
    const handle = /ReadToolResult handle=([a-f0-9]+)/.exec(firstBatch.parts[0].output)?.[1] ?? ''
    expect(observations.get(handle)).toBe(oversizedRead.output)
    expect(firstBatch.parts[1]).toEqual(preserved[0])
    expect(Buffer.byteLength(firstBatch.parts[2].output)).toBeLessThanOrEqual(32 * 1024)
    const errHandle =
      /ReadToolResult handle=([a-f0-9]+)/.exec(firstBatch.parts[2].output)?.[1] ?? ''
    expect(observations.get(errHandle)).toBe(preserved[1].output)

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
    const recent = [
      result('recent-a', 'Read', 'a'),
      result('recent-b', 'Grep', 'b'),
      result('recent-err', 'Bash', 'latest-err', true)
    ]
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

    const anchors = new ReplayAnchors()
    const warm = prepareTurnInput({
      history,
      prepareMessages: (messages) => [...messages],
      toolContext,
      anchors,
      idleTtlExpired: false,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(warm.request.messages).toEqual(history)

    const expired = prepareTurnInput({
      history,
      prepareMessages: (messages) => [...messages],
      toolContext,
      anchors,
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
    // LoadSkill stays intact while aged Bash error compacts to a recoverable handle.
    expect(first.parts[1]).toEqual(preserved[0])
    expect(Buffer.byteLength(first.parts[2].output)).toBeLessThanOrEqual(512)
    const errHandle = /ReadToolResult handle=([a-f0-9]+)/.exec(first.parts[2].output)?.[1] ?? ''
    expect(observations.get(errHandle)).toBe(preserved[1].output)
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
      anchors,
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
            output: '界界界界\n\n[Tool output shortened for model context.]\n\n界界'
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
    const anchors = new ReplayAnchors()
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
      anchors,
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
      anchors,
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
      anchors,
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

  it('user keeps reading 15 KiB files across warm steps when under budget, then older steps stay byte-identical and reclaimed is zero', () => {
    const observations = new TurnObservations()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const makeHotRead = (id: string, ch: string): ChatProviderMessage => ({
      role: 'tool',
      parts: [
        {
          type: 'tool-result',
          toolCallId: id,
          toolName: 'Read',
          isError: false,
          output: `${id}-${ch.repeat(15 * 1024)}-end`
        }
      ]
    })

    const history: ChatProviderMessage[] = []
    const snapshots: ChatProviderMessage[][] = []
    for (let step = 0; step < 4; step += 1) {
      history.push(makeHotRead(`hot-${step}`, String.fromCharCode(97 + step)))
      const prepared = prepareTurnInput({
        history,
        prepareMessages: (messages) => [...messages],
        toolContext,
        stepIndex: step,
        idleTtlExpired: false,
        thinkingEffort: 'none',
        signal: new AbortController().signal
      })
      expect(prepared.reclaimedObservationTokens).toBe(0)
      snapshots.push(prepared.request.messages)
    }

    for (let step = 1; step < snapshots.length; step += 1) {
      expect(snapshots[step].slice(0, snapshots[step - 1].length)).toEqual(snapshots[step - 1])
    }
  })

  it('user hits idleTtlExpired with three 15 KiB batches when step age advances, then age >= 2 collapses while hot window stays intact', () => {
    const observations = new TurnObservations()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const makeHotRead = (id: string, ch: string): ChatProviderMessage => ({
      role: 'tool',
      parts: [
        {
          type: 'tool-result',
          toolCallId: id,
          toolName: 'Read',
          isError: false,
          output: `${id}-start-${ch.repeat(15 * 1024)}-end`
        }
      ]
    })

    const b0 = makeHotRead('b0', 'a')
    const b1 = makeHotRead('b1', 'b')
    const b2 = makeHotRead('b2', 'c')

    // Warm steps record firstSeenStep = 0 for b0 and 1 for b1.
    prepareTurnInput({
      history: [b0],
      prepareMessages: (messages) => [...messages],
      toolContext,
      stepIndex: 0,
      idleTtlExpired: false,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    prepareTurnInput({
      history: [b0, b1],
      prepareMessages: (messages) => [...messages],
      toolContext,
      stepIndex: 1,
      idleTtlExpired: false,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })

    // Step 2 with idleTtlExpired: b0 (age 2) collapses to <= 512 B; b1 (age 1) and b2 (age 0) stay hot.
    const expired = prepareTurnInput({
      history: [b0, b1, b2],
      prepareMessages: (messages) => [...messages],
      toolContext,
      stepIndex: 2,
      idleTtlExpired: true,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })

    const msg0 = expired.request.messages[0]
    if (msg0.role !== 'tool') throw new Error('Expected tool message at index 0.')
    expect(Buffer.byteLength(msg0.parts[0].output)).toBeLessThanOrEqual(512)
    expect(msg0.parts[0].output).toContain('ReadToolResult handle=')
    expect(expired.request.messages[1]).toEqual(b1)
    expect(expired.request.messages[2]).toEqual(b2)
    expect(expired.reclaimedObservationTokens).toBeGreaterThan(3_000)

    // Subsequent warm step must preserve the latched eviction and report zero newly reclaimed tokens.
    const nextWarm = prepareTurnInput({
      history: [structuredClone(b0), structuredClone(b1), structuredClone(b2)],
      prepareMessages: (messages) => [...messages],
      toolContext,
      stepIndex: 3,
      idleTtlExpired: false,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(nextWarm.request.messages).toEqual(expired.request.messages)
    expect(nextWarm.reclaimedObservationTokens).toBe(0)
  })

  it('user crosses budget with cold and hot-window reads when sawtooth runs, then age >= 2 sweeps first and hot window stays intact', () => {
    const observations = new TurnObservations()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const makeRead = (id: string, ch: string, bytes: number): ChatProviderMessage => ({
      role: 'tool',
      parts: [
        {
          type: 'tool-result',
          toolCallId: id,
          toolName: 'Read',
          isError: false,
          output: `${id}-${ch.repeat(bytes)}-end`
        }
      ]
    })

    // b0 (age 2, 16 KiB cold), b1 (age 1, 14 KiB hot window), b2 (age 0, 14 KiB newest) -> ~11,000 tokens total.
    // With budget = 10_000 (75% sawtooth target = 7_500), sweeping b0 alone (~4,000 tokens) brings total to ~7,100 <= 7_500.
    const history = [
      makeRead('cold-0', 'a', 16 * 1024),
      makeRead('hot-1', 'b', 14 * 1024),
      makeRead('newest-2', 'c', 14 * 1024)
    ]

    const prepared = prepareTurnInput({
      history,
      prepareMessages: (messages) => [...messages],
      toolContext,
      applicationInputBudgetTokens: 10_000,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })

    const m0 = prepared.request.messages[0]
    if (m0.role !== 'tool') throw new Error('Expected cold batch 0.')
    expect(Buffer.byteLength(m0.parts[0].output)).toBeLessThanOrEqual(512)
    expect(prepared.request.messages[1]).toEqual(history[1])
    expect(prepared.request.messages[2]).toEqual(history[2])
    expect(prepared.reclaimedObservationTokens).toBeGreaterThan(3_000)
    expect(prepared.measurement.estimatedInputTokens).toBeLessThanOrEqual(7_500)
  })

  it('user crushes structured JSON observations when exceeding budget, then SmartCrusher keeps keys IDs boundary items and valid JSON', () => {
    const uuid = '550e8400-e29b-41d4-a716-446655440000'
    const commitSha = 'a1b2c3d4e5f67890abcdef1234567890abcdef12'
    const filePath = 'packages/coding-agent/src/context/pipeline/rendering/smart-crusher.ts'
    const payload = JSON.stringify({
      ok: true,
      count: 42,
      empty: null,
      requestId: uuid,
      commit: commitSha,
      sourceFile: filePath,
      errorCode: 'ERR_CONNECTION_REFUSED',
      lowEntropyNotes: 'a'.repeat(1_200),
      items: Array.from({ length: 25 }, (_, idx) => ({
        id: idx,
        label: `entry-${idx}`,
        detail: 'z'.repeat(120)
      }))
    })
    const handle = '0123456789abcdef01234567'

    const crushed = crushStructuredJsonObservation(payload, 1_400, handle)
    expect(crushed).not.toBeNull()
    const text = crushed ?? ''
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(1_400)
    expect(text).toContain(`ReadToolResult handle=${handle}`)

    const parsed = JSON.parse(text)
    expect(parsed.ok).toBe(true)
    expect(parsed.count).toBe(42)
    expect(parsed.empty).toBeNull()
    expect(parsed.requestId).toBe(uuid)
    expect(parsed.commit).toBe(commitSha)
    expect(parsed.sourceFile).toBe(filePath)
    expect(parsed.errorCode).toBe('ERR_CONNECTION_REFUSED')
    expect(parsed.lowEntropyNotes.length).toBeLessThan(300)
    expect(Array.isArray(parsed.items)).toBe(true)
    expect(parsed.items).toHaveLength(5)
    expect(parsed.items[0].id).toBe(0)
    expect(parsed.items[1].id).toBe(1)
    expect(parsed.items[2].id).toBe(2)
    expect(parsed.items[3]).toContain('21 items omitted')
    expect(parsed.items[3]).toContain(`ReadToolResult handle=${handle}`)
    expect(parsed.items[4].id).toBe(24)

    // Tight budget (300B) forces profile 4 (maxStringChars=32): UUID, hex SHA, and high-entropy
    // tokens stay intact while 50-char low-entropy padding is truncated.
    const highEntropyToken = 'Kx9mPq2vRt7wYz4bNc8fHj3dLs6gMn1pQr5sTv'
    const tightPayload = JSON.stringify({
      id: uuid,
      sha: commitSha,
      tok: highEntropyToken,
      pad: 'a'.repeat(50),
      extra: 'b'.repeat(200)
    })
    const tightCrushed = crushStructuredJsonObservation(tightPayload, 300, handle)
    expect(tightCrushed).not.toBeNull()
    const tightParsed = JSON.parse(tightCrushed ?? '{}')
    expect(tightParsed.id).toBe(uuid)
    expect(tightParsed.sha).toBe(commitSha)
    expect(tightParsed.tok).toBe(highEntropyToken)
    expect(tightParsed.pad.length).toBeLessThan(50)
  })

  it('user crushes wide JSON under tight budget or passes non-JSON when calling SmartCrusher, then envelope stays valid and non-JSON returns null', () => {
    const wideObject: Record<string, string> = {}
    for (let index = 0; index < 120; index += 1) {
      wideObject[`field_${index}`] = `value-${'界'.repeat(20)}-${index}`
    }
    const handle = 'fedcba9876543210fedcba98'
    const fallback = crushStructuredJsonObservation(JSON.stringify(wideObject), 200, handle)
    expect(fallback).not.toBeNull()
    const fallbackText = fallback ?? ''
    expect(Buffer.byteLength(fallbackText, 'utf8')).toBeLessThanOrEqual(200)
    expect(fallbackText).toContain(`ReadToolResult handle=${handle}`)
    expect(JSON.parse(fallbackText)).toMatchObject({
      truncated: true,
      handle: `ReadToolResult handle=${handle}`,
      originalBytes: Buffer.byteLength(JSON.stringify(wideObject), 'utf8')
    })

    expect(crushStructuredJsonObservation('plain log line\nnot json', 512, handle)).toBeNull()
    expect(crushStructuredJsonObservation('"just a string"', 512, handle)).toBeNull()
    expect(crushStructuredJsonObservation('{"a":1}', 32, handle)).toBeNull()
  })

  it('user reads large JSON via Read tool when exceeding budget, then provider input produces valid JSON with ReadToolResult handle', () => {
    const observations = new TurnObservations()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const largeJson = JSON.stringify({
      status: 'ok',
      records: Array.from({ length: 400 }, (_, i) => ({
        id: `rec-${i}`,
        payload: 'x'.repeat(120)
      }))
    })
    const { request } = prepareTurnInput({
      history: [
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'json-read',
              toolName: 'Read',
              output: largeJson,
              isError: false
            }
          ]
        }
      ],
      prepareMessages: (messages) => [...messages],
      toolContext,
      applicationInputBudgetTokens: 500,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })

    const msg = request.messages[0]
    if (msg.role !== 'tool') throw new Error('Expected tool message.')
    const parsed = JSON.parse(msg.parts[0].output)
    expect(parsed).toBeDefined()
    const handleMatch = /ReadToolResult handle=([a-f0-9]{24})/.exec(msg.parts[0].output)
    expect(handleMatch).not.toBeNull()
    expect(observations.get(handleMatch?.[1] ?? '')).toBe(largeJson)
  })

  it('user prunes TurnObservations retaining critical handles when compacting, then retained handles resolve while latches and others clear', () => {
    const observations = new TurnObservations()
    const makeResult = (id: string, body: string): ChatProviderToolResultPart => ({
      type: 'tool-result',
      toolCallId: id,
      toolName: 'Read',
      output: body,
      isError: false
    })
    const r1 = makeResult('c1', 'alpha-'.repeat(200))
    const r2 = makeResult('c2', 'beta-'.repeat(200))
    const r3 = makeResult('c3', 'gamma-'.repeat(200))

    const h1 = observations.index(r1) ?? ''
    const h2 = observations.index(r2) ?? ''
    const h3 = observations.index(r3) ?? ''
    expect(observations.has(h1)).toBe(true)
    observations.latchBudget(r1, 512)
    observations.recordFirstSeenStep(r1, 0)

    const retainedCount = observations.pruneRetaining(new Set([h1, h3, 'missing-handle']), 2)
    expect(retainedCount).toBe(2)
    expect(observations.has(h1)).toBe(true)
    expect(observations.has(h3)).toBe(true)
    expect(observations.has(h2)).toBe(false)
    expect(observations.get(h1)).toBe(r1.output)
    expect(observations.get(h3)).toBe(r3.output)
    expect(observations.getLatchedBudget(r1)).toBeUndefined()
    expect(observations.recordFirstSeenStep(r1, 5)).toBe(5)
  })

  it.each(['LoadSkill', 'ReadSkillResource'])(
    'user loads an 88 KiB skill result via %s when historyBudgets grant 256 KiB, then full instructions reach the model intact',
    (toolName) => {
      const body = 'y'.repeat(88 * 1024)
      const { request } = prepareTurnInput({
        history: [
          {
            role: 'tool',
            parts: [
              { type: 'tool-result', toolCallId: 's1', toolName, output: body, isError: false }
            ]
          }
        ],
        prepareMessages: (messages) => [...messages],
        toolContext: {
          definitions: [],
          historyBudgets: new Map([
            ['LoadSkill', 256 * 1024],
            ['ReadSkillResource', 256 * 1024]
          ]),
          observations: new TurnObservations()
        },
        thinkingEffort: 'none',
        signal: new AbortController().signal
      })

      const msg = request.messages[0]
      const output = msg?.role === 'tool' ? msg.parts[0]?.output : undefined
      expect(output).toBe(body)
      expect(output).not.toContain('[Tool output shortened')
    }
  )

  it('user encounters a large failed Bash test log when over budget, then log crusher preserves causal error stack and CAS handle', () => {
    const observations = new TurnObservations()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const hugeFailedLog = [
      'Command exited with code 1',
      ...Array.from({ length: 120 }, (_, i) => ` ✓ suite-${i}.test.ts > passes (${i}ms)`),
      'FAIL src/billing.test.ts > computes invoice tax',
      'AssertionError: expected 120 to equal 108',
      '    at computeTax (src/billing.ts:55:9)',
      'Tests  1 failed | 120 passed (121)'
    ].join('\n')

    const { request, measurement } = prepareTurnInput({
      history: [
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'bash-fail',
              toolName: 'Bash',
              output: hugeFailedLog,
              isError: true
            }
          ]
        }
      ],
      prepareMessages: (messages) => [...messages],
      toolContext,
      applicationInputBudgetTokens: 280,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })

    expect(measurement.estimatedInputTokens).toBeLessThanOrEqual(280)
    const msg = request.messages[0]
    if (msg.role !== 'tool') throw new Error('Expected tool message.')
    expect(msg.parts[0].output).toContain('FAIL src/billing.test.ts > computes invoice tax')
    expect(msg.parts[0].output).toContain('AssertionError: expected 120 to equal 108')
    const handle = /ReadToolResult handle=([a-f0-9]{24})/.exec(msg.parts[0].output)?.[1] ?? ''
    expect(observations.get(handle)).toBe(hugeFailedLog)
  })

  it('user triggers Phase 2 binary-search shrinking when over budget, then projection targets 85 percent headroom so next step stays stable', () => {
    const observations = new TurnObservations()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const budget = 2_000
    const singleBigRead: ChatProviderMessage = {
      role: 'tool',
      parts: [
        {
          type: 'tool-result',
          toolCallId: 'big-single',
          toolName: 'Read',
          output: `head-${'x'.repeat(16_000)}-tail`,
          isError: false
        }
      ]
    }

    const step1 = prepareTurnInput({
      history: [singleBigRead],
      prepareMessages: (messages) => [...messages],
      toolContext,
      applicationInputBudgetTokens: budget,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(step1.measurement.estimatedInputTokens).toBeLessThanOrEqual(
      Math.floor(budget * PHASE2_SAWTOOTH_TARGET_RATIO)
    )

    // Adding a small follow-up message fits inside the 15% headroom without mutating step1 prefix.
    const step2History: ChatProviderMessage[] = [
      structuredClone(singleBigRead),
      { role: 'user', parts: [{ type: 'text', text: 'Next check: '.repeat(12) }] }
    ]
    const step2 = prepareTurnInput({
      history: step2History,
      prepareMessages: (messages) => [...messages],
      toolContext,
      applicationInputBudgetTokens: budget,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(step2.request.messages[0]).toEqual(step1.request.messages[0])
    expect(step2.measurement.estimatedInputTokens).toBeLessThanOrEqual(budget)
  })

  it('user archives settled Write inputs on idle TTL sweep when continuing warm steps, then archived args never re-inflate', () => {
    const observations = new TurnObservations()
    const anchors = new ReplayAnchors()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const writeArgs = JSON.stringify({
      file_path: 'src/gen.ts',
      content: 'const a = 1;\n'.repeat(120)
    })
    const history: ChatProviderMessage[] = [
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'resp-before-archive' },
        parts: [
          { type: 'tool-call', toolCallId: 'w1', toolName: 'Write', argumentsJson: writeArgs }
        ]
      },
      {
        role: 'tool',
        parts: [
          { type: 'tool-result', toolCallId: 'w1', toolName: 'Write', output: 'ok', isError: false }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'r-new',
            toolName: 'Read',
            argumentsJson: '{"file_path":"src/a.ts"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'r-new',
            toolName: 'Read',
            output: 'fresh',
            isError: false
          }
        ]
      }
    ]

    const expired = prepareTurnInput({
      history,
      prepareMessages: (messages) => [...messages],
      toolContext,
      anchors,
      idleTtlExpired: true,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    const archivedCall = expired.request.messages[0].parts[0]
    if (archivedCall.type !== 'tool-call') throw new Error('Expected archived Write tool-call.')
    expect(archivedCall.argumentsJson).toContain('archivedArguments')
    expect(expired.measurement.archivedToolInputs).toBe(1)
    expect(expired.request.messages[0]).not.toHaveProperty('replay')
    expect(expired.reclaimedObservationTokens).toBeGreaterThan(200)

    // Subsequent warm step with cloned history and a new Responses anchor keeps the write archived
    // and preserves the new post-archive Responses anchor.
    const nextHistory: ChatProviderMessage[] = [
      ...structuredClone(history),
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'resp-after-archive' },
        parts: [{ type: 'text', text: 'Done.' }]
      }
    ]
    const nextWarm = prepareTurnInput({
      history: nextHistory,
      prepareMessages: (messages) => [...messages],
      toolContext,
      anchors,
      idleTtlExpired: false,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(nextWarm.request.messages[0]).toEqual(expired.request.messages[0])
    expect(nextWarm.request.messages[4]).toHaveProperty('replay.responseId', 'resp-after-archive')
  })

  it('user shares ReplayAnchors across reconcile and prepareTurnInput when prefixes change, then invalidations stay in sync', () => {
    const anchors = new ReplayAnchors()

    // Direction 1: ReplayAnchors.reconcile invalidation is observed by prepareTurnInput/finalizeHistory.
    const step1Messages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Original prompt' }] },
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'resp-reconcile-invalidated' },
        parts: [{ type: 'text', text: 'Initial answer' }]
      }
    ]
    anchors.reconcile([...step1Messages], undefined, false)
    const divergedMessages: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Mutated prefix prompt' }] },
      step1Messages[1]
    ]
    const diverged = anchors.reconcile(divergedMessages, undefined, false)
    expect(diverged.strippedMessageIndices).toEqual([1])
    expect(anchors.isInvalidated('resp-reconcile-invalidated')).toBe(true)

    const trace = new ProjectionTraceCollector()
    const preparedAfterReconcile = prepareTurnInput({
      history: structuredClone(step1Messages),
      prepareMessages: (messages) => [...messages],
      anchors,
      trace,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(preparedAfterReconcile.request.messages[1]).not.toHaveProperty('replay')
    expect(trace.isAnchorStripped(1)).toBe(true)

    // Direction 2: prepareTurnInput/finalizeHistory invalidation is observed by ReplayAnchors.reconcile.
    const observations = new TurnObservations()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const writeArgs = JSON.stringify({
      file_path: 'src/sync.ts',
      content: 'export const v = 1;\n'.repeat(120)
    })
    const evictionHistory: ChatProviderMessage[] = [
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'resp-finalize-invalidated' },
        parts: [
          { type: 'tool-call', toolCallId: 'w-sync', toolName: 'Write', argumentsJson: writeArgs }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'w-sync',
            toolName: 'Write',
            output: 'ok',
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'r-sync',
            toolName: 'Read',
            argumentsJson: '{"file_path":"src/a.ts"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'r-sync',
            toolName: 'Read',
            output: 'fresh',
            isError: false
          }
        ]
      }
    ]
    const evicted = prepareTurnInput({
      history: evictionHistory,
      prepareMessages: (messages) => [...messages],
      toolContext,
      anchors,
      idleTtlExpired: true,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(evicted.request.messages[0]).not.toHaveProperty('replay')
    expect(anchors.isInvalidated('resp-finalize-invalidated')).toBe(true)

    // Even when reconcile runs on a fresh sequence with zero prior prefix divergence,
    // the invalidated anchor from finalizeHistory is stripped immediately.
    const replayCheck: ChatProviderMessage[] = [
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'resp-finalize-invalidated' },
        parts: [{ type: 'text', text: 'Replayed message carrying invalidated anchor' }]
      }
    ]
    const reconciled = anchors.reconcile(replayCheck, undefined, false)
    expect(reconciled.strippedMessageIndices).toEqual([0])
    expect(replayCheck[0]).not.toHaveProperty('replay')
  })

  it('user snips superseded read-only explorations when files are later edited or re-read, then 1-line CAS receipts latch monotonically', () => {
    const observations = new TurnObservations()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const oldReadBody = `old-content-${'z'.repeat(2_000)}`
    const history: ChatProviderMessage[] = [
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'read-1',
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
            toolCallId: 'read-1',
            toolName: 'Read',
            output: oldReadBody,
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'edit-1',
            toolName: 'Edit',
            argumentsJson: JSON.stringify({
              file_path: 'src/app.ts',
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
            toolCallId: 'edit-1',
            toolName: 'Edit',
            output: 'Edited src/app.ts',
            isError: false
          }
        ]
      }
    ]

    const snipped = prepareTurnInput({
      history,
      prepareMessages: (messages) => [...messages],
      toolContext,
      snipSuperseded: true,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })

    const toolMsg = snipped.request.messages[1]
    if (toolMsg.role !== 'tool') throw new Error('Expected snipped tool message.')
    expect(toolMsg.parts[0].output).toContain(
      '[Snipped Read src/app.ts (superseded by later edit).'
    )
    const handle = /ReadToolResult handle=([a-f0-9]{24})/.exec(toolMsg.parts[0].output)?.[1] ?? ''
    expect(observations.get(handle)).toBe(oldReadBody)

    // Subsequent warm step without snipSuperseded keeps the latched 1-line receipt.
    const nextWarm = prepareTurnInput({
      history: structuredClone(history),
      prepareMessages: (messages) => [...messages],
      toolContext,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(nextWarm.request.messages[1]).toEqual(snipped.request.messages[1])

    // Direct standalone snipSupersededExplorations works on raw projected arrays too.
    const standalone = structuredClone(history)
    const direct = snipSupersededExplorations(standalone, { observations: new TurnObservations() })
    expect(direct.snippedCount).toBe(1)
    expect(direct.reclaimedTokens).toBeGreaterThan(200)
  })

  it('user reads disjoint slices versus repeated or full reads when snipping, then only truly superseded reads collapse', () => {
    const sliceA = `slice-a-${'a'.repeat(1_500)}`
    const sliceB = `slice-b-${'b'.repeat(1_500)}`
    const sliceACopy = `slice-a-again-${'c'.repeat(1_500)}`
    const sliceC = `slice-c-${'d'.repeat(1_500)}`
    const malformedBody = `malformed-${'e'.repeat(1_500)}`

    // 1. Disjoint slices (1..50 then 51..100) do not supersede each other; malformed slice args never act as full read.
    const disjointHistory: ChatProviderMessage[] = [
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'r-1',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: 'src/big.ts', offset: 1, limit: 50 })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'r-1',
            toolName: 'Read',
            output: sliceA,
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'r-2',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: 'src/big.ts', offset: 51, limit: 50 })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'r-2',
            toolName: 'Read',
            output: sliceB,
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'r-malformed',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: 'src/big.ts', offset: 'invalid' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'r-malformed',
            toolName: 'Read',
            output: malformedBody,
            isError: false
          }
        ]
      }
    ]
    const disjointRes = snipSupersededExplorations(disjointHistory, {
      observations: new TurnObservations()
    })
    expect(disjointRes.snippedCount).toBe(0)
    expect(disjointHistory[1].role === 'tool' && disjointHistory[1].parts[0].output).toBe(sliceA)
    expect(disjointHistory[3].role === 'tool' && disjointHistory[3].parts[0].output).toBe(sliceB)

    // 2. Identical slice re-read snips only the matching slice, keeping the disjoint slice intact.
    const sameSliceHistory: ChatProviderMessage[] = [
      ...structuredClone(disjointHistory.slice(0, 4)),
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'r-3',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: 'src/big.ts', offset: 1, limit: 50 })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'r-3',
            toolName: 'Read',
            output: sliceACopy,
            isError: false
          }
        ]
      }
    ]
    const sameSliceRes = snipSupersededExplorations(sameSliceHistory, {
      observations: new TurnObservations()
    })
    expect(sameSliceRes.snippedCount).toBe(1)
    expect(sameSliceHistory[1].role === 'tool' && sameSliceHistory[1].parts[0].output).toContain(
      '[Snipped Read src/big.ts (superseded by later read).'
    )
    expect(sameSliceHistory[3].role === 'tool' && sameSliceHistory[3].parts[0].output).toBe(sliceB)

    // 3. A later full-file Read (no offset/limit) supersedes all earlier slices of that file.
    const fullReadHistory: ChatProviderMessage[] = [
      ...structuredClone(disjointHistory.slice(0, 4)),
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'r-full',
            toolName: 'Read',
            argumentsJson: JSON.stringify({ file_path: 'src/big.ts' })
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'r-full',
            toolName: 'Read',
            output: sliceC,
            isError: false
          }
        ]
      }
    ]
    const fullReadRes = snipSupersededExplorations(fullReadHistory, {
      observations: new TurnObservations()
    })
    expect(fullReadRes.snippedCount).toBe(2)
    expect(fullReadHistory[1].role === 'tool' && fullReadHistory[1].parts[0].output).toContain(
      '[Snipped Read src/big.ts (superseded by later read).'
    )
    expect(fullReadHistory[3].role === 'tool' && fullReadHistory[3].parts[0].output).toContain(
      '[Snipped Read src/big.ts (superseded by later read).'
    )
  })

  it('user passes active FoldContext overlays when preparing turn input, then spans project compactly without mutating history', () => {
    const observations = new TurnObservations()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const rawRead = 'const secretDetail = 42;\n'.repeat(120)
    const history: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Investigate config.' }] },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'explore-1',
            toolName: 'Read',
            argumentsJson: '{"file_path":"src/config.ts"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'explore-1',
            toolName: 'Read',
            output: rawRead,
            isError: false
          }
        ]
      },
      { role: 'assistant', parts: [{ type: 'text', text: 'Config verified.' }] }
    ]

    const byCallId = prepareTurnInput({
      history,
      prepareMessages: (messages) => [...messages],
      toolContext,
      activeFolds: [
        {
          spanKey: 'config-scan',
          gist: 'src/config.ts defines default timeout 5000ms.',
          coveredToolCallIds: ['explore-1']
        }
      ],
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })

    const foldedTool = byCallId.request.messages[2]
    if (foldedTool.role !== 'tool') throw new Error('Expected folded tool result.')
    expect(foldedTool.parts[0].output).toContain(
      '[Folded span config-scan: src/config.ts defines default timeout 5000ms.'
    )
    expect(foldedTool.parts[0].output).toContain('ReadToolResult')
    const handle = /handle=([a-f0-9]{24})/.exec(foldedTool.parts[0].output)?.[1] ?? ''
    expect(observations.get(handle)).toBe(rawRead)
    // Durable history remains completely untouched.
    const originalTool = history[2]
    if (originalTool.role !== 'tool') throw new Error('Expected original tool result.')
    expect(originalTool.parts[0].output).toBe(rawRead)

    // Multi-call coveredToolCallIds fold preserves assistant/tool pairing, strips prior
    // Responses anchors on first application, records stage4_fold traces, and latches
    // monotonically across subsequent warm replays.
    const multiObs = new TurnObservations()
    const multiAnchors = new ReplayAnchors()
    const multiTrace1 = new ProjectionTraceCollector()
    const secondRead = 'const themeAccent = "#123456";\n'.repeat(100)
    const multiHistory: ChatProviderMessage[] = [
      ...history.slice(0, 3),
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'resp-before-multi-fold' },
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'explore-2',
            toolName: 'Read',
            argumentsJson: '{"file_path":"src/theme.ts"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'explore-2',
            toolName: 'Read',
            output: secondRead,
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        replay: { provider: 'openai-responses', responseId: 'resp-after-explore-2' },
        parts: [{ type: 'text', text: 'Config and theme verified.' }]
      }
    ]
    const multiFolds = [
      {
        spanKey: 'multi-scan',
        gist: 'Inspected config.ts and theme.ts cleanly.',
        coveredToolCallIds: ['explore-1', 'explore-2']
      }
    ]
    const multiToolContext = {
      definitions: [],
      historyBudgets: new Map<string, number>(),
      observations: multiObs
    }
    const multiStep1 = prepareTurnInput({
      history: multiHistory,
      prepareMessages: (messages) => [...messages],
      toolContext: multiToolContext,
      activeFolds: multiFolds,
      anchors: multiAnchors,
      trace: multiTrace1,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(multiStep1.request.messages).toHaveLength(multiHistory.length)
    const firstMultiFolded = multiStep1.request.messages[2]
    const secondMultiFolded = multiStep1.request.messages[4]
    if (firstMultiFolded.role !== 'tool' || secondMultiFolded.role !== 'tool') {
      throw new Error('Expected paired tool messages for multi-call fold.')
    }
    expect(firstMultiFolded.parts[0].output).toContain(
      '[Folded span multi-scan: Inspected config.ts and theme.ts cleanly.'
    )
    expect(secondMultiFolded.parts[0].output).toContain('[Folded into span multi-scan')
    expect(multiStep1.request.messages[3]).not.toHaveProperty('replay')
    expect(multiStep1.request.messages[5]).not.toHaveProperty('replay')
    expect(multiTrace1.isAnchorStripped(3)).toBe(true)
    expect(multiTrace1.isAnchorStripped(5)).toBe(true)
    expect(multiTrace1.foldedCount).toBe(2)
    expect(multiTrace1.newlyFoldedCount).toBe(2)
    expect(multiTrace1.getPartTrace(2, 0)).toMatchObject({
      transforms: ['stage4_fold'],
      foldSpanKey: 'multi-scan',
      latchedFromPriorStep: false
    })
    expect(multiTrace1.getPartTrace(4, 0)).toMatchObject({
      transforms: ['stage4_fold'],
      foldSpanKey: 'multi-scan',
      latchedFromPriorStep: false
    })

    // Warm replay with the same fold keeps both folded notices latched and preserves new anchors.
    const multiTrace2 = new ProjectionTraceCollector()
    const multiStep2 = prepareTurnInput({
      history: [
        ...structuredClone(multiHistory),
        {
          role: 'assistant',
          replay: { provider: 'openai-responses', responseId: 'resp-post-multi-fold' },
          parts: [{ type: 'text', text: 'Next step.' }]
        }
      ],
      prepareMessages: (messages) => [...messages],
      toolContext: multiToolContext,
      activeFolds: multiFolds,
      anchors: multiAnchors,
      trace: multiTrace2,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })
    expect(multiTrace2.foldedCount).toBe(2)
    expect(multiTrace2.newlyFoldedCount).toBe(0)
    expect(multiTrace2.getPartTrace(2, 0)?.latchedFromPriorStep).toBe(true)
    expect(multiTrace2.getPartTrace(4, 0)?.latchedFromPriorStep).toBe(true)
    expect(multiStep2.request.messages[6]).toHaveProperty(
      'replay.responseId',
      'resp-post-multi-fold'
    )
  })

  it.each([true, false])(
    'user folds a read when input exceeds the budget, then eviction preserves its gist (newest batch: %s)',
    (newest) => {
      const gist = 'The configuration is validated before loading. '.repeat(16)
      const result = (toolCallId: string): ChatProviderToolResultPart => ({
        type: 'tool-result',
        toolName: 'Read',
        toolCallId,
        output: toolCallId.repeat(2000),
        isError: false
      })
      const history: ChatProviderMessage[] = newest
        ? [{ role: 'tool', parts: [result('fold'), result('other')] }]
        : [
            { role: 'tool', parts: [result('fold')] },
            { role: 'tool', parts: [result('other')] }
          ]
      const prepared = prepareTurnInput({
        history,
        prepareMessages: (messages) => [...messages],
        toolContext: {
          observations: new TurnObservations(),
          definitions: [],
          historyBudgets: new Map()
        },
        applicationInputBudgetTokens: 600,
        activeFolds: [{ spanKey: 'config', gist, coveredToolCallIds: ['fold'] }],
        thinkingEffort: 'none',
        signal: new AbortController().signal
      })
      expect(prepared.request.messages[0].parts[0]).toMatchObject({
        output: expect.stringContaining(gist)
      })
      expect(prepared.measurement.estimatedInputTokens).toBeLessThanOrEqual(600)
    }
  )

  it('user folds a tool span when writes are archived in the same step, then the fold is still recorded as new', () => {
    const observations = new TurnObservations()
    const trace = new ProjectionTraceCollector()
    const toolContext = { definitions: [], historyBudgets: new Map<string, number>(), observations }
    const largeWriteArgs = JSON.stringify({
      file_path: 'src/generated.ts',
      content: 'export const line = "payload-value";\n'.repeat(400)
    })
    const history: ChatProviderMessage[] = [
      { role: 'user', parts: [{ type: 'text', text: 'Write generated file and inspect config.' }] },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'write-big-1',
            toolName: 'Write',
            argumentsJson: largeWriteArgs
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'write-big-1',
            toolName: 'Write',
            output: 'Wrote src/generated.ts',
            isError: false
          }
        ]
      },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'read-fold-1',
            toolName: 'Read',
            argumentsJson: '{"file_path":"src/config.ts"}'
          }
        ]
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'read-fold-1',
            toolName: 'Read',
            output: 'export const cfg = 1;\n'.repeat(80),
            isError: false
          }
        ]
      }
    ]

    const prepared = prepareTurnInput({
      history,
      prepareMessages: (messages) => [...messages],
      toolContext,
      applicationInputBudgetTokens: 600,
      activeFolds: [
        {
          spanKey: 'config-fold-with-archive',
          gist: 'Checked src/config.ts.',
          coveredToolCallIds: ['read-fold-1']
        }
      ],
      trace,
      thinkingEffort: 'none',
      signal: new AbortController().signal
    })

    expect(prepared.measurement.archivedToolInputs).toBe(1)
    expect(trace.newlyFoldedCount).toBe(1)
    expect(trace.foldedCount).toBe(1)
    expect(trace.getPartTrace(4, 0)?.latchedFromPriorStep).toBe(false)
  })

  it.each([1.8, 0.6])(
    'user projects snip and sawtooth eviction when calibrationFactor is %s, then budgets and breakdowns stay exact',
    (calibrationFactor) => {
      // 1. Pass-2 snip: obs #1 superseded, obs #2 active -> obs #2 MUST never be zeroed out.
      const snipObs = new TurnObservations()
      const snipHistory: ChatProviderMessage[] = [
        { role: 'user', parts: [{ type: 'text', text: 'Inspect and edit files.' }] },
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'read-superseded',
              toolName: 'Read',
              argumentsJson: '{"file_path":"src/old.ts"}'
            }
          ]
        },
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'read-superseded',
              toolName: 'Read',
              output: `superseded-body-${'a'.repeat(4_000)}`,
              isError: false
            }
          ]
        },
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'edit-old',
              toolName: 'Edit',
              argumentsJson: '{"file_path":"src/old.ts","old_string":"a","new_string":"b"}'
            }
          ]
        },
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'edit-old',
              toolName: 'Edit',
              output: 'Edited src/old.ts',
              isError: false
            }
          ]
        },
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'read-active',
              toolName: 'Read',
              argumentsJson: '{"file_path":"src/active.ts"}'
            }
          ]
        },
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'read-active',
              toolName: 'Read',
              output: `active-body-${'b'.repeat(1_200)}`,
              isError: false
            }
          ]
        }
      ]
      const snipped = prepareTurnInput({
        history: snipHistory,
        prepareMessages: (messages) => [...messages],
        toolContext: { definitions: [], historyBudgets: new Map(), observations: snipObs },
        snipSuperseded: true,
        calibrationFactor,
        thinkingEffort: 'none',
        signal: new AbortController().signal
      })
      const freshSnipped = estimatePreparedContextTokens(
        snipped.request.messages,
        snipped.request.tools,
        { calibrationFactor }
      )
      const freshRawSnipped = estimatePreparedContextTokens(
        snipped.request.messages,
        snipped.request.tools
      )
      expect(snipped.calibrationFactor).toBe(calibrationFactor)
      expect(snipped.rawEstimatedInputTokens).toBe(freshRawSnipped.estimatedInputTokens)
      expect(snipped.measurement.breakdown!.toolObservations).toBeGreaterThan(100)
      expect(sumBreakdown(snipped.measurement.breakdown!)).toBe(
        snipped.measurement.estimatedInputTokens
      )
      expect(
        Math.abs(snipped.measurement.estimatedInputTokens - freshSnipped.estimatedInputTokens)
      ).toBeLessThanOrEqual(1)

      // Standalone snipSupersededExplorations operates in raw uncalibrated token space
      // and accepts precomputed batchInfo without mutating active obs #2.
      const standaloneMsgs = structuredClone(snipHistory)
      const standaloneMeasurement = estimatePreparedContextTokens(standaloneMsgs, [])
      snipSupersededExplorations(standaloneMsgs, {
        observations: new TurnObservations(),
        measurement: standaloneMeasurement,
        batchInfo: computeToolBatchDistances(standaloneMsgs)
      })
      expect(standaloneMeasurement.breakdown!.toolObservations).toBeGreaterThan(100)
      expect(sumBreakdown(standaloneMeasurement.breakdown!)).toBe(
        standaloneMeasurement.estimatedInputTokens
      )
      const freshStandalone = estimatePreparedContextTokens(standaloneMsgs, [])
      expect(standaloneMeasurement.estimatedInputTokens).toBe(freshStandalone.estimatedInputTokens)

      // 2. Pass-3 Phase 1 (older cold batch swept while newest batch stays intact).
      const phase1Obs = new TurnObservations()
      const phase1History: ChatProviderMessage[] = [
        { role: 'user', parts: [{ type: 'text', text: 'Inspect modules.' }] },
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'old-read-1',
              toolName: 'Read',
              argumentsJson: '{"file_path":"src/m1.ts"}'
            }
          ]
        },
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'old-read-1',
              toolName: 'Read',
              output: `m1-${'x'.repeat(8_000)}`,
              isError: false
            }
          ]
        },
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'mid-read-2',
              toolName: 'Read',
              argumentsJson: '{"file_path":"src/m2.ts"}'
            }
          ]
        },
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'mid-read-2',
              toolName: 'Read',
              output: `m2-${'y'.repeat(1_200)}`,
              isError: false
            }
          ]
        },
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'new-read-3',
              toolName: 'Read',
              argumentsJson: '{"file_path":"src/m3.ts"}'
            }
          ]
        },
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'new-read-3',
              toolName: 'Read',
              output: `m3-${'z'.repeat(1_200)}`,
              isError: false
            }
          ]
        }
      ]
      const phase1Unbudgeted = estimatePreparedContextTokens(phase1History, [], {
        calibrationFactor
      }).estimatedInputTokens
      // Budget comfortably above (m2 + m3 + overhead) yet below full (m1 + m2 + m3) so Phase 1 suffices.
      const phase1Budget = Math.round(phase1Unbudgeted * 0.55)
      const phase1 = prepareTurnInput({
        history: phase1History,
        prepareMessages: (messages) => [...messages],
        toolContext: { definitions: [], historyBudgets: new Map(), observations: phase1Obs },
        applicationInputBudgetTokens: phase1Budget,
        calibrationFactor,
        thinkingEffort: 'none',
        signal: new AbortController().signal
      })
      const freshPhase1 = estimatePreparedContextTokens(
        phase1.request.messages,
        phase1.request.tools,
        { calibrationFactor }
      )
      expect(phase1.measurement.applicationInputBudgetTokens).toBe(phase1Budget)
      expect(phase1.measurement.estimatedInputTokens).toBeLessThanOrEqual(phase1Budget)
      expect(sumBreakdown(phase1.measurement.breakdown!)).toBe(
        phase1.measurement.estimatedInputTokens
      )
      expect(
        Math.abs(phase1.measurement.estimatedInputTokens - freshPhase1.estimatedInputTokens)
      ).toBeLessThanOrEqual(1)
      // Newest batch stayed intact under Phase 1.
      expect(phase1.request.messages[6]).toEqual(phase1History[6])

      // 3. Pass-3 Phase 2 (tight budget forces binary-search shrink on newest observation).
      const phase2Obs = new TurnObservations()
      const phase2History: ChatProviderMessage[] = [
        { role: 'user', parts: [{ type: 'text', text: 'Read huge file.' }] },
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 'single-big-read',
              toolName: 'Read',
              argumentsJson: '{"file_path":"src/huge.ts"}'
            }
          ]
        },
        {
          role: 'tool',
          parts: [
            {
              type: 'tool-result',
              toolCallId: 'single-big-read',
              toolName: 'Read',
              output: Array.from(
                { length: 400 },
                (_, idx) => `line ${idx}: ${'v'.repeat(30)}`
              ).join('\n'),
              isError: false
            }
          ]
        }
      ]
      const phase2Unbudgeted = estimatePreparedContextTokens(phase2History, [], {
        calibrationFactor
      }).estimatedInputTokens
      const phase2Budget = Math.round(phase2Unbudgeted * 0.45)
      const phase2 = prepareTurnInput({
        history: phase2History,
        prepareMessages: (messages) => [...messages],
        toolContext: { definitions: [], historyBudgets: new Map(), observations: phase2Obs },
        applicationInputBudgetTokens: phase2Budget,
        calibrationFactor,
        thinkingEffort: 'none',
        signal: new AbortController().signal
      })
      const freshPhase2 = estimatePreparedContextTokens(
        phase2.request.messages,
        phase2.request.tools,
        { calibrationFactor }
      )
      expect(phase2.measurement.applicationInputBudgetTokens).toBe(phase2Budget)
      expect(phase2.measurement.estimatedInputTokens).toBeLessThanOrEqual(phase2Budget)
      expect(sumBreakdown(phase2.measurement.breakdown!)).toBe(
        phase2.measurement.estimatedInputTokens
      )
      expect(
        Math.abs(phase2.measurement.estimatedInputTokens - freshPhase2.estimatedInputTokens)
      ).toBeLessThanOrEqual(1)
    }
  )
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
    const request = prepareSummaryRequest({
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
        prepareSummaryRequest({
          instructions,
          history: source,
          signal: new AbortController().signal
        })
      ).toThrow(ProviderInputLimitExceeded)
      expect(source).toEqual(history(output))
    }
  )
})
