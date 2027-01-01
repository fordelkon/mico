import type { ChatProviderMessage } from '@mico/ai-providers'
import type { ContextMeasurement } from '@mico/protocol'
import { describe, expect, it } from 'vitest'
import { estimatePreparedContextTokens } from '../context-estimator'
import { computeYoungDalyOptimalInterval } from '../../governance/verification/young-daly'
import { ContextBuilder } from './context-builder'
import { buildRuntimeMeter, optionalReference, type RuntimeMeterInput } from './optional-input'

function makeHistory(size: number): ChatProviderMessage[] {
  return [
    { role: 'user', parts: [{ type: 'text', text: 'Inspect files.' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'a'.repeat(size) }] }
  ]
}

function makeBoundBuilder(
  messages: ChatProviderMessage[],
  measurement: ContextMeasurement,
  options?: { readonly calibrationFactor?: number; readonly rawEstimatedInputTokens?: number }
): ContextBuilder {
  const builder = new ContextBuilder()
  for (const message of messages) {
    builder.add({
      message,
      ring: 'history',
      source: message.role === 'assistant' ? 'assistant_message' : 'user_message',
      bucket: 'conversationText',
      label: message.role
    })
  }
  builder.bindProjected(messages, measurement, options)
  return builder
}

function admitRuntimeMeter(
  builder: ContextBuilder,
  measurement: ContextMeasurement,
  input: RuntimeMeterInput
) {
  const built = buildRuntimeMeter({ messages: builder.getMessages() }, measurement, input)
  if (!built.item) {
    return { admitted: false, built }
  }
  const admitted = builder.tryAdmit({
    item: built.item,
    meta: {
      ring: 'tail',
      source: 'runtime_meter',
      bucket: built.item.bucket,
      label: 'Transient runtime meter',
      detail: built.reason
    }
  })
  return { admitted, built }
}

describe('buildRuntimeMeter and ContextBuilder.tryAdmit', () => {
  it('user passes elapsedMs and 78 percent budget utilization when admitting meter, then elapsed duration and soft FoldContext hint appear', () => {
    const history = makeHistory(3_000)
    const messages = [...history]
    const measurement = estimatePreparedContextTokens(messages)
    measurement.applicationInputBudgetTokens = Math.round(measurement.estimatedInputTokens / 0.78)
    const builder = makeBoundBuilder(messages, measurement)

    const { admitted } = admitRuntimeMeter(builder, measurement, {
      history,
      step: 4,
      maxSteps: 10,
      cacheHitRate: 0.82,
      unverifiedModifiedFiles: 1,
      elapsedMs: 12_400,
      foldableSpans: 3
    })

    expect(admitted).toBe(true)
    const tail = messages.at(-1)
    const text = tail?.role === 'user' && tail.parts[0]?.type === 'text' ? tail.parts[0].text : ''
    expect(text).toContain('[Runtime meter:')
    expect(text).toContain('elapsed 12.4s')
    expect(text).toContain('82% cached')
    expect(text).toContain('3 foldable spans available via FoldContext')
    expect(history).toHaveLength(2)
  })

  it('user crosses 90 percent budget when admitting meter, then FoldContext is strongly recommended within budget', () => {
    const history = makeHistory(3_600)
    const messages = [...history]
    const measurement = estimatePreparedContextTokens(messages)
    // Leave plenty of room for the meter message itself while sitting at ~92% utilization.
    measurement.applicationInputBudgetTokens = Math.round(measurement.estimatedInputTokens / 0.92)
    const builder = makeBoundBuilder(messages, measurement)

    const { admitted } = admitRuntimeMeter(builder, measurement, {
      history,
      step: 8,
      maxSteps: 10,
      unverifiedModifiedFiles: 0,
      elapsedMs: 125_000,
      foldableSpans: 2
    })

    expect(admitted).toBe(true)
    const tail = messages.at(-1)
    const text = tail?.role === 'user' && tail.parts[0]?.type === 'text' ? tail.parts[0].text : ''
    expect(text).toContain('elapsed 2m 5s')
    expect(text).toContain(
      'strongly recommend calling FoldContext on 2 foldable spans or compacting'
    )
    expect(measurement.estimatedInputTokens).toBeLessThanOrEqual(
      measurement.applicationInputBudgetTokens
    )

    // When remaining budget is smaller than the meter itself, meter is skipped cleanly.
    const tightMessages = [...history]
    const tightMeasurement = estimatePreparedContextTokens(tightMessages)
    tightMeasurement.applicationInputBudgetTokens = tightMeasurement.estimatedInputTokens + 1
    const tightBuilder = makeBoundBuilder(tightMessages, tightMeasurement)
    const tightResult = admitRuntimeMeter(tightBuilder, tightMeasurement, {
      history,
      step: 9,
      maxSteps: 10,
      unverifiedModifiedFiles: 0
    })
    expect(tightResult.built.item).toBeDefined()
    expect(tightResult.admitted).toBe(false)
    expect(tightMessages).toHaveLength(history.length)
  })

  it('user passes remainingDurationMs below 30 and 15 percent when admitting meter, then time and urgency cues appear', () => {
    const history = makeHistory(400)

    // 25% remaining triggers meter even when step/token ratios are low.
    const warnMessages = [...history]
    const warnMeasurement = estimatePreparedContextTokens(warnMessages)
    warnMeasurement.applicationInputBudgetTokens = 100_000
    const warnBuilder = makeBoundBuilder(warnMessages, warnMeasurement)
    admitRuntimeMeter(warnBuilder, warnMeasurement, {
      history,
      step: 1,
      maxSteps: 20,
      unverifiedModifiedFiles: 0,
      remainingDurationMs: 30_000,
      maxDurationMs: 120_000
    })
    const warnTail = warnMessages.at(-1)
    const warnText =
      warnTail?.role === 'user' && warnTail.parts[0]?.type === 'text' ? warnTail.parts[0].text : ''
    expect(warnText).toContain('[Runtime meter:')
    expect(warnText).toContain('30.0s remaining')
    expect(warnText).not.toContain('final stretch')

    // 10% remaining adds qualitative urgency cue alongside explicit remaining time.
    const urgentMessages = [...history]
    const urgentMeasurement = estimatePreparedContextTokens(urgentMessages)
    urgentMeasurement.applicationInputBudgetTokens = 100_000
    const urgentBuilder = makeBoundBuilder(urgentMessages, urgentMeasurement)
    admitRuntimeMeter(urgentBuilder, urgentMeasurement, {
      history,
      step: 2,
      maxSteps: 20,
      unverifiedModifiedFiles: 1,
      remainingDurationMs: 12_000,
      maxDurationMs: 120_000
    })
    const urgentTail = urgentMessages.at(-1)
    const urgentText =
      urgentTail?.role === 'user' && urgentTail.parts[0]?.type === 'text'
        ? urgentTail.parts[0].text
        : ''
    expect(urgentText).toContain('12.0s remaining')
    expect(urgentText).toContain('final stretch')
  })

  it('user approaches cost budget or Young-Daly verify interval when admitting meter, then cost and cadence cues appear', () => {
    const interval = computeYoungDalyOptimalInterval(1, 0.1)
    expect(interval).not.toBeNull()
    expect(interval!).toBeGreaterThan(2)
    expect(interval!).toBeLessThan(4)
    expect(computeYoungDalyOptimalInterval(0, 0.1)).toBeNull()
    expect(computeYoungDalyOptimalInterval(1, 1)).toBeNull()

    const history = makeHistory(400)

    // Cost >= 70% triggers meter independently.
    const costMessages = [...history]
    const costMeasurement = estimatePreparedContextTokens(costMessages)
    costMeasurement.applicationInputBudgetTokens = 100_000
    const costBuilder = makeBoundBuilder(costMessages, costMeasurement)
    admitRuntimeMeter(costBuilder, costMeasurement, {
      history,
      step: 2,
      maxSteps: 20,
      unverifiedModifiedFiles: 0,
      spentCostUsd: 1.5,
      maxCostUsd: 2.0
    })
    const costTail = costMessages.at(-1)
    const costText =
      costTail?.role === 'user' && costTail.parts[0]?.type === 'text' ? costTail.parts[0].text : ''
    expect(costText).toContain('cost $1.50/$2.00 (75%)')

    // Unverified files + stepsSinceLastVerify >= recommendedVerifyInterval triggers cadence cue.
    const cadenceMessages = [...history]
    const cadenceMeasurement = estimatePreparedContextTokens(cadenceMessages)
    cadenceMeasurement.applicationInputBudgetTokens = 100_000
    const cadenceBuilder = makeBoundBuilder(cadenceMessages, cadenceMeasurement)
    admitRuntimeMeter(cadenceBuilder, cadenceMeasurement, {
      history,
      step: 4,
      maxSteps: 20,
      unverifiedModifiedFiles: 2,
      stepsSinceLastVerify: 4,
      recommendedVerifyInterval: interval ?? 3
    })
    const cadenceTail = cadenceMessages.at(-1)
    const cadenceText =
      cadenceTail?.role === 'user' && cadenceTail.parts[0]?.type === 'text'
        ? cadenceTail.parts[0].text
        : ''
    expect(cadenceText).toContain('2 modified files unverified')
    expect(cadenceText).toContain('verification due (4 steps since last verify')

    // Concrete foldableSpans renders 1-3 spanKey examples with compact token counts.
    const spansHistory = makeHistory(3_200)
    const spansMessages = [...spansHistory]
    const spansMeasurement = estimatePreparedContextTokens(spansMessages)
    spansMeasurement.applicationInputBudgetTokens = Math.round(
      spansMeasurement.estimatedInputTokens / 0.8
    )
    const spansBuilder = makeBoundBuilder(spansMessages, spansMeasurement)
    admitRuntimeMeter(spansBuilder, spansMeasurement, {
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
    const spansTail = spansMessages.at(-1)
    const spansText =
      spansTail?.role === 'user' && spansTail.parts[0]?.type === 'text'
        ? spansTail.parts[0].text
        : ''
    expect(spansText).toContain(
      '4 foldable spans available via FoldContext (e.g. explore-1-auth (~2.4k tokens), explore-2-grep (~650 tokens), explore-3-config (~1.1k tokens))'
    )
    expect(spansText).not.toContain('explore-4-extra')
  })

  it('user admits optional references and meters when calibrationFactor is 1.8, then calibrated budgets and raw tokens hold', () => {
    const baseMessages = makeHistory(400)
    const item = optionalReference('A'.repeat(400), 'skillsAndMcpCatalog')
    const calibratedCost = Math.round(item.cost * 1.8)
    expect(calibratedCost).toBeGreaterThan(item.cost)

    // Budget fits raw item.cost but NOT calibrated item.cost -> MUST reject under calibrationFactor 1.8.
    const tightMessages = [...baseMessages]
    const rawInitial = estimatePreparedContextTokens(tightMessages).estimatedInputTokens
    const tightMeasurement = estimatePreparedContextTokens(tightMessages, [], {
      calibrationFactor: 1.8
    })
    const initialTokens = tightMeasurement.estimatedInputTokens
    tightMeasurement.applicationInputBudgetTokens = initialTokens + item.cost + 5
    expect(tightMeasurement.applicationInputBudgetTokens).toBeLessThan(
      initialTokens + calibratedCost
    )
    const tightBuilder = makeBoundBuilder(tightMessages, tightMeasurement, {
      calibrationFactor: 1.8,
      rawEstimatedInputTokens: rawInitial
    })

    const rejected = tightBuilder.tryAdmit({
      item,
      meta: {
        ring: 'ring1_static',
        source: 'skill_catalog',
        label: 'L0 skill domain map'
      }
    })
    expect(rejected).toBe(false)
    expect(tightMessages).toHaveLength(baseMessages.length)
    expect(tightMeasurement.estimatedInputTokens).toBe(initialTokens)
    expect(tightBuilder.rawEstimatedInputTokens).toBe(rawInitial)

    // Expanding budget to cover calibratedCost admits the reference, scales measurement by 1.8,
    // and adds uncalibrated item.cost to rawEstimatedInputTokens.
    tightMeasurement.applicationInputBudgetTokens = initialTokens + calibratedCost
    const admitted = tightBuilder.tryAdmit({
      item,
      meta: {
        ring: 'ring1_static',
        source: 'skill_catalog',
        label: 'L0 skill domain map'
      }
    })
    expect(admitted).toBe(true)
    expect(tightMessages).toHaveLength(baseMessages.length + 1)
    expect(tightMeasurement.estimatedInputTokens).toBe(initialTokens + calibratedCost)
    expect(tightMeasurement.breakdown?.skillsAndMcpCatalog).toBe(calibratedCost)
    expect(tightBuilder.rawEstimatedInputTokens).toBe(rawInitial + item.cost)

    // Admitting a runtime meter via buildRuntimeMeter + ContextBuilder.tryAdmit scales
    // measurement by 1.8 while preserving uncalibrated raw token tracking.
    const meterMessages = [...baseMessages]
    const rawBeforeMeter = estimatePreparedContextTokens(meterMessages).estimatedInputTokens
    const meterMeasurement = estimatePreparedContextTokens(meterMessages, [], {
      calibrationFactor: 1.8
    })
    const beforeMeterTokens = meterMeasurement.estimatedInputTokens
    meterMeasurement.applicationInputBudgetTokens = beforeMeterTokens + 1_000
    const meterBuilder = makeBoundBuilder(meterMessages, meterMeasurement, {
      calibrationFactor: 1.8,
      rawEstimatedInputTokens: rawBeforeMeter
    })
    const { admitted: meterAdmitted, built } = admitRuntimeMeter(meterBuilder, meterMeasurement, {
      history: baseMessages,
      step: 8,
      maxSteps: 10,
      unverifiedModifiedFiles: 1,
      calibrationFactor: 1.8
    })
    expect(meterAdmitted).toBe(true)
    expect(built.item?.cost).toBeGreaterThan(0)
    const calibratedMeterCost = Math.round(built.item!.cost * 1.8)
    expect(meterMeasurement.estimatedInputTokens).toBe(beforeMeterTokens + calibratedMeterCost)
    expect(meterBuilder.rawEstimatedInputTokens).toBe(rawBeforeMeter + built.item!.cost)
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
