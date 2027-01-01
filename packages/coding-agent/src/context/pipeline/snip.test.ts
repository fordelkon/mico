import type { ChatProviderMessage, JsonObject } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { estimatePreparedContextTokens } from '../budget/estimator'
import { extractObservationHandles } from '../observations/handle-codec'
import { TurnObservations } from '../observations/projection-state'
import { ProjectionTraceCollector } from '../diagnostics/trace-collector'
import { prepareTurnInput, type TurnInput } from './prepare-turn-input'

function exchange(
  toolName: string,
  toolCallId: string,
  args: JsonObject,
  output: string
): ChatProviderMessage[] {
  return [
    {
      role: 'assistant',
      parts: [{ type: 'tool-call', toolCallId, toolName, argumentsJson: JSON.stringify(args) }]
    },
    {
      role: 'tool',
      parts: [{ type: 'tool-result', toolCallId, toolName, isError: false, output }]
    }
  ]
}

function turn(history: ChatProviderMessage[], observations = new TurnObservations()): TurnInput {
  return {
    history,
    prepareMessages: (messages) => [...messages],
    toolContext: { observations, definitions: [], historyBudgets: new Map() },
    thinkingEffort: 'none',
    signal: new AbortController().signal
  }
}

describe('superseded exploration receipts', () => {
  it('user revisits a large read when ingest has capped its preview, then its stable receipt retrieves the original output', () => {
    const original = 'x'.repeat(40 * 1024)
    const observations = new TurnObservations()
    const args = { file_path: 'app.ts' }
    const input = turn(
      [...exchange('Read', 'first', args, original), ...exchange('Read', 'next', args, 'new')],
      observations
    )
    const trace = new ProjectionTraceCollector()
    const { request, measurement } = prepareTurnInput({ ...input, snipSuperseded: true, trace })
    const receipt = request.messages[1].parts[0]
    if (receipt.type !== 'tool-result') throw new Error('Expected a tool result')
    expect(receipt.output).toContain('[Snipped Read app.ts')
    const [handle] = extractObservationHandles(receipt.output)
    expect(observations.get(handle)?.length).toBe(original.length)
    expect(observations.get(handle)).toBe(original)
    expect(trace.getPartTrace(1, 0)).toMatchObject({
      artifactHandle: handle,
      rawBytes: original.length
    })
    expect(measurement.estimatedInputTokens).toBe(
      estimatePreparedContextTokens(request.messages).estimatedInputTokens
    )
    const warm = prepareTurnInput({ ...input, history: structuredClone(input.history) })
    expect(warm.request.messages[1]).toEqual(request.messages[1])
  })

  it('user repeats a folded read when snipping old results, then the active gist survives', () => {
    const args = { file_path: 'app.ts' }
    const input = turn([
      ...exchange('Read', 'first', args, 'x'.repeat(2_000)),
      ...exchange('Read', 'next', args, 'new')
    ])
    const gist = 'The router requires an active session.'
    const trace = new ProjectionTraceCollector()
    const { request } = prepareTurnInput({
      ...input,
      activeFolds: [{ spanKey: 'explore-1-app', coveredToolCallIds: ['first'], gist }],
      snipSuperseded: true,
      trace
    })
    const folded = request.messages[1].parts[0]
    if (folded.type !== 'tool-result') throw new Error('Expected a tool result')
    expect(folded.output).toContain(gist)
    expect(trace.snippedCount).toBe(0)
  })

  it.each<JsonObject>([
    { offset: 100 },
    { head_limit: 5 },
    { glob: '*.tsx' },
    { type: 'js' },
    { output_mode: 'count' },
    { '-i': true },
    { context: 3 }
  ])(
    'user changes options to %j when repeating Grep, then both searches remain visible',
    (options) => {
      const args = { pattern: 'item', path: 'src' }
      const first = 'src/app.ts:1:item\n'.repeat(100)
      const input = turn([
        ...exchange('Grep', 'first', args, first),
        ...exchange('Grep', 'next', { ...args, ...options }, 'src/other.ts')
      ])
      const { request } = prepareTurnInput({ ...input, snipSuperseded: true })
      expect(request.messages).toEqual(input.history)
    }
  )

  it('user repeats a Grep page when option order changes, then the older page gets a receipt', () => {
    const input = turn([
      ...exchange(
        'Grep',
        'first',
        { pattern: 'item', offset: 100, path: './src', glob: '*.ts' },
        'x'.repeat(500)
      ),
      ...exchange(
        'Grep',
        'next',
        { path: 'src', glob: '*.ts', offset: 100, pattern: 'item' },
        'new'
      )
    ])
    const { request } = prepareTurnInput({ ...input, snipSuperseded: true })
    const receipt = request.messages[1].parts[0]
    if (receipt.type !== 'tool-result') throw new Error('Expected a tool result')
    expect(receipt.output).toContain('superseded by repeated search')
  })

  it('user reads different files when a call ID is reused, then the newer call cannot supersede the first file', () => {
    const input = turn([
      ...exchange('Read', 'shared', { file_path: 'first.ts' }, 'x'.repeat(500)),
      ...exchange('Read', 'shared', { file_path: 'second.ts' }, 'new')
    ])
    const { request } = prepareTurnInput({ ...input, snipSuperseded: true })
    expect(request.messages).toEqual(input.history)
  })
})
