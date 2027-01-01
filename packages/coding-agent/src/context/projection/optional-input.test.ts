import type { ChatProviderMessage } from '@mico/ai-providers'
import { describe, expect, it } from 'vitest'
import { estimatePreparedContextTokens } from '../context-estimator'
import { computeYoungDalyOptimalInterval } from '../../governance/verification/young-daly'
import {
  appendRuntimeMeter,
  buildRuntimeMeter,
  insertOptionalReference,
  optionalReference
} from './optional-input'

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

  it('user passes remainingDurationMs below 30 and 15 percent when appending meter, then time and urgency cues appear', () => {
    const history = makeHistory(400)

    // 25% remaining triggers meter even when step/token ratios are low.
    const warnRequest = { messages: [...history] }
    const warnMeasurement = estimatePreparedContextTokens(warnRequest.messages)
    warnMeasurement.applicationInputBudgetTokens = 100_000
    appendRuntimeMeter(warnRequest, warnMeasurement, {
      history,
      step: 1,
      maxSteps: 20,
      unverifiedModifiedFiles: 0,
      remainingDurationMs: 30_000,
      maxDurationMs: 120_000
    })
    const warnTail = warnRequest.messages.at(-1)
    const warnText =
      warnTail?.role === 'user' && warnTail.parts[0]?.type === 'text' ? warnTail.parts[0].text : ''
    expect(warnText).toContain('[Runtime meter:')
    expect(warnText).toContain('30.0s remaining')
    expect(warnText).not.toContain('final stretch')

    // 10% remaining adds qualitative urgency cue alongside explicit remaining time.
    const urgentRequest = { messages: [...history] }
    const urgentMeasurement = estimatePreparedContextTokens(urgentRequest.messages)
    urgentMeasurement.applicationInputBudgetTokens = 100_000
    appendRuntimeMeter(urgentRequest, urgentMeasurement, {
      history,
      step: 2,
      maxSteps: 20,
      unverifiedModifiedFiles: 1,
      remainingDurationMs: 12_000,
      maxDurationMs: 120_000
    })
    const urgentTail = urgentRequest.messages.at(-1)
    const urgentText =
      urgentTail?.role === 'user' && urgentTail.parts[0]?.type === 'text'
        ? urgentTail.parts[0].text
        : ''
    expect(urgentText).toContain('12.0s remaining')
    expect(urgentText).toContain('final stretch')
  })

  it('user approaches cost budget or Young-Daly verify interval when appending meter, then cost and cadence cues appear', () => {
    const interval = computeYoungDalyOptimalInterval(1, 0.1)
    expect(interval).not.toBeNull()
    expect(interval!).toBeGreaterThan(2)
    expect(interval!).toBeLessThan(4)
    expect(computeYoungDalyOptimalInterval(0, 0.1)).toBeNull()
    expect(computeYoungDalyOptimalInterval(1, 1)).toBeNull()

    const history = makeHistory(400)

    // Cost >= 70% triggers meter independently.
    const costRequest = { messages: [...history] }
    const costMeasurement = estimatePreparedContextTokens(costRequest.messages)
    costMeasurement.applicationInputBudgetTokens = 100_000
    appendRuntimeMeter(costRequest, costMeasurement, {
      history,
      step: 2,
      maxSteps: 20,
      unverifiedModifiedFiles: 0,
      spentCostUsd: 1.5,
      maxCostUsd: 2.0
    })
    const costTail = costRequest.messages.at(-1)
    const costText =
      costTail?.role === 'user' && costTail.parts[0]?.type === 'text' ? costTail.parts[0].text : ''
    expect(costText).toContain('cost $1.50/$2.00 (75%)')

    // Unverified files + stepsSinceLastVerify >= recommendedVerifyInterval triggers cadence cue.
    const cadenceRequest = { messages: [...history] }
    const cadenceMeasurement = estimatePreparedContextTokens(cadenceRequest.messages)
    cadenceMeasurement.applicationInputBudgetTokens = 100_000
    appendRuntimeMeter(cadenceRequest, cadenceMeasurement, {
      history,
      step: 4,
      maxSteps: 20,
      unverifiedModifiedFiles: 2,
      stepsSinceLastVerify: 4,
      recommendedVerifyInterval: interval ?? 3
    })
    const cadenceTail = cadenceRequest.messages.at(-1)
    const cadenceText =
      cadenceTail?.role === 'user' && cadenceTail.parts[0]?.type === 'text'
        ? cadenceTail.parts[0].text
        : ''
    expect(cadenceText).toContain('2 modified files unverified')
    expect(cadenceText).toContain('verification due (4 steps since last verify')

    // Concrete foldableSpans renders 1-3 spanKey examples with compact token counts.
    const spansHistory = makeHistory(3_200)
    const spansRequest = { messages: [...spansHistory] }
    const spansMeasurement = estimatePreparedContextTokens(spansRequest.messages)
    spansMeasurement.applicationInputBudgetTokens = Math.round(
      spansMeasurement.estimatedInputTokens / 0.8
    )
    appendRuntimeMeter(spansRequest, spansMeasurement, {
      history: spansHistory,
      step: 5,
      maxSteps: 20,
      unverifiedModifiedFiles: 0,
      foldableSpans: [
        { spanKey: 'explore-1-auth', estimatedTokens: 2_400 },
        { spanKey: 'explore-2-grep', estimatedTokens: 650 },
        { spanKey: 'explore-3-config', estimatedTokens: 1_100 },
        { spanKey: 'explore-4-extra', estimatedTokens: 300 }
      ]
    })
    const spansTail = spansRequest.messages.at(-1)
    const spansText =
      spansTail?.role === 'user' && spansTail.parts[0]?.type === 'text'
        ? spansTail.parts[0].text
        : ''
    expect(spansText).toContain(
      '4 foldable spans available via FoldContext (e.g. explore-1-auth (~2.4k tokens), explore-2-grep (~650 tokens), explore-3-config (~1.1k tokens))'
    )
    expect(spansText).not.toContain('explore-4-extra')
  })

  it('user inserts optional references and meters when calibrationFactor is 1.8, then calibrated budgets hold', () => {
    const baseMessages = makeHistory(400)
    const item = optionalReference('A'.repeat(400), 'skillsAndMcpCatalog')
    const calibratedCost = Math.round(item.cost * 1.8)
    expect(calibratedCost).toBeGreaterThan(item.cost)

    // Budget fits raw item.cost but NOT calibrated item.cost -> MUST reject under calibrationFactor 1.8.
    const tightMessages = [...baseMessages]
    const tightMeasurement = estimatePreparedContextTokens(tightMessages, [], {
      calibrationFactor: 1.8
    })
    const initialTokens = tightMeasurement.estimatedInputTokens
    tightMeasurement.applicationInputBudgetTokens = initialTokens + item.cost + 5
    expect(tightMeasurement.applicationInputBudgetTokens).toBeLessThan(
      initialTokens + calibratedCost
    )

    const rejected = insertOptionalReference(
      tightMessages,
      tightMeasurement,
      item,
      tightMessages.length,
      1.8
    )
    expect(rejected).toBe(false)
    expect(tightMessages).toHaveLength(baseMessages.length)
    expect(tightMeasurement.estimatedInputTokens).toBe(initialTokens)

    // Expanding budget to cover calibratedCost admits the reference and adds calibratedCost.
    tightMeasurement.applicationInputBudgetTokens = initialTokens + calibratedCost
    const admitted = insertOptionalReference(
      tightMessages,
      tightMeasurement,
      item,
      tightMessages.length,
      1.8
    )
    expect(admitted).toBe(true)
    expect(tightMessages).toHaveLength(baseMessages.length + 1)
    expect(tightMeasurement.estimatedInputTokens).toBe(initialTokens + calibratedCost)
    expect(tightMeasurement.breakdown?.skillsAndMcpCatalog).toBe(calibratedCost)

    // appendRuntimeMeter scales its measurement delta and exposes uncalibrated rawCost separately.
    const meterRequest = { messages: [...baseMessages] }
    const meterMeasurement = estimatePreparedContextTokens(meterRequest.messages, [], {
      calibrationFactor: 1.8
    })
    const beforeMeterTokens = meterMeasurement.estimatedInputTokens
    meterMeasurement.applicationInputBudgetTokens = beforeMeterTokens + 1_000
    const meterResult = appendRuntimeMeter(meterRequest, meterMeasurement, {
      history: baseMessages,
      step: 8,
      maxSteps: 10,
      unverifiedModifiedFiles: 1,
      calibrationFactor: 1.8
    })
    expect(meterResult.appended).toBe(true)
    expect(meterResult.rawCost).toBeGreaterThan(0)
    expect(meterResult.cost).toBe(Math.round(meterResult.rawCost! * 1.8))
    expect(meterMeasurement.estimatedInputTokens).toBe(beforeMeterTokens + meterResult.cost!)
  })

  it('user builds a runtime meter purely when thresholds trigger or stay idle, then request and measurement remain unmutated', () => {
    const history = makeHistory(400)
    const request = { messages: [...history] }
    const measurement = estimatePreparedContextTokens(request.messages)
    const tokensBefore = measurement.estimatedInputTokens
    measurement.applicationInputBudgetTokens = 100_000

    const idle = buildRuntimeMeter(request, measurement, {
      history,
      step: 2,
      maxSteps: 10,
      unverifiedModifiedFiles: 0
    })
    expect(idle.item).toBeUndefined()
    expect(idle.reason).toContain('Below step (60%)')

    const active = buildRuntimeMeter(request, measurement, {
      history,
      step: 7,
      maxSteps: 10,
      unverifiedModifiedFiles: 1
    })
    expect(active.item).toBeDefined()
    expect(active.text).toContain('[Runtime meter:')
    expect(active.reason).toBe('Appended at tail (step >= 60%)')
    expect(request.messages).toHaveLength(history.length)
    expect(measurement.estimatedInputTokens).toBe(tokensBefore)
  })
})
