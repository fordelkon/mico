import type { ChatProviderMessage } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { estimatePreparedContextTokens } from './context-estimator'
import { appendRuntimeMeter } from './optional-input'

function makeHistory(size: number): ChatProviderMessage[] {
  return [
    { role: 'user', parts: [{ type: 'text', text: 'Inspect files.' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'a'.repeat(size) }] }
  ]
}

describe('appendRuntimeMeter', () => {
  it('user passes elapsedMs and 78 percent budget utilization when appending meter, then elapsed duration and soft FoldContext hint appear', () => {
    const history = makeHistory(3_000)
    const request = { messages: [...history] }
    const measurement = estimatePreparedContextTokens(request.messages)
    measurement.applicationInputBudgetTokens = Math.round(measurement.estimatedInputTokens / 0.78)

    appendRuntimeMeter(request, measurement, {
      history,
      step: 4,
      maxSteps: 10,
      cacheHitRate: 0.82,
      unverifiedModifiedFiles: 1,
      elapsedMs: 12_400,
      foldableSpans: 3
    })

    const tail = request.messages.at(-1)
    const text = tail?.role === 'user' && tail.parts[0]?.type === 'text' ? tail.parts[0].text : ''
    expect(text).toContain('[Runtime meter:')
    expect(text).toContain('elapsed 12.4s')
    expect(text).toContain('82% cached')
    expect(text).toContain('3 foldable spans available via FoldContext')
    expect(history).toHaveLength(2)
  })

  it('user crosses 90 percent budget when appending meter, then FoldContext is strongly recommended within budget', () => {
    const history = makeHistory(3_600)
    const request = { messages: [...history] }
    const measurement = estimatePreparedContextTokens(request.messages)
    // Leave plenty of room for the meter message itself while sitting at ~92% utilization.
    measurement.applicationInputBudgetTokens = Math.round(measurement.estimatedInputTokens / 0.92)

    appendRuntimeMeter(request, measurement, {
      history,
      step: 8,
      maxSteps: 10,
      unverifiedModifiedFiles: 0,
      elapsedMs: 125_000,
      foldableSpans: 2
    })

    const tail = request.messages.at(-1)
    const text = tail?.role === 'user' && tail.parts[0]?.type === 'text' ? tail.parts[0].text : ''
    expect(text).toContain('elapsed 2m 5s')
    expect(text).toContain(
      'strongly recommend calling FoldContext on 2 foldable spans or compacting'
    )
    expect(measurement.estimatedInputTokens).toBeLessThanOrEqual(
      measurement.applicationInputBudgetTokens
    )

    // When remaining budget is smaller than the meter itself, meter is skipped cleanly.
    const tightRequest = { messages: [...history] }
    const tightMeasurement = estimatePreparedContextTokens(tightRequest.messages)
    tightMeasurement.applicationInputBudgetTokens = tightMeasurement.estimatedInputTokens + 1
    appendRuntimeMeter(tightRequest, tightMeasurement, {
      history,
      step: 9,
      maxSteps: 10,
      unverifiedModifiedFiles: 0
    })
    expect(tightRequest.messages).toHaveLength(history.length)
  })
})
