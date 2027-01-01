import type { ChatProviderMessage } from '@mico/ai-providers'
import type { ContextMeasurement, ContextProjectionSnapshot, TurnStreamEvent } from '@mico/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { PreparedProviderInput } from '../../context/pipeline/prepare-turn-input'
import { diffExtensionTransform, formatThinkingEffortOverrideReason } from './extension-transform'
import { StepBudgetExceeded } from '../turn/active-turn'
import { evaluatePreparedStepBudget, type StepBudgetGateInput } from './budget-gate'

function userMsg(text: string): ChatProviderMessage {
  return { role: 'user', parts: [{ type: 'text', text }] }
}

function assistantMsg(text: string): ChatProviderMessage {
  return { role: 'assistant', parts: [{ type: 'text', text }] }
}

function createProjection(
  measurement: ContextMeasurement,
  stepIndex = 1
): ContextProjectionSnapshot {
  return {
    schemaVersion: 1,
    stepIndex,
    createdAt: 1_700_000_000_000,
    userPromptPreview: 'Check step budget',
    measurement,
    pipeline: {
      promptPreset: 'standard',
      taskPhase: 'focused_execution',
      cacheRetention: 'short',
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: true,
      toolCount: 2,
      thinkingEffort: 'medium',
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      snippedCount: 0,
      foldedCount: 0,
      shortenedToolResults: 0,
      archivedToolInputs: 0,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      firstDivergenceIndex: null,
      toolsDigestChanged: false,
      prefixCacheStableBlocks: 1
    },
    decisions: [],
    tools: [],
    blocks: []
  }
}

function createPreparedInput(options: {
  readonly estimatedInputTokens: number
  readonly applicationInputBudgetTokens?: number
  readonly requestMaxTokens?: number
  readonly withProjection?: boolean
  readonly projectionStepIndex?: number
}): PreparedProviderInput {
  const measurement: ContextMeasurement = {
    policyId: 'unicode-heuristic-v1',
    estimatedInputTokens: options.estimatedInputTokens
  }
  if (options.applicationInputBudgetTokens !== undefined) {
    measurement.applicationInputBudgetTokens = options.applicationInputBudgetTokens
  }
  const request: PreparedProviderInput['request'] = {
    messages: [userMsg('Hello')],
    thinkingEffort: 'medium',
    signal: new AbortController().signal
  }
  if (options.requestMaxTokens !== undefined) {
    request.maxTokens = options.requestMaxTokens
  }
  const prepared: PreparedProviderInput = {
    request,
    measurement,
    rawEstimatedInputTokens: options.estimatedInputTokens,
    calibrationFactor: 1,
    reclaimedObservationTokens: 0
  }
  if (options.withProjection !== false) {
    prepared.projection = createProjection(measurement, options.projectionStepIndex ?? 1)
  }
  return prepared
}

function createGateHarness(
  overrides: Partial<StepBudgetGateInput> & { readonly prepared: PreparedProviderInput }
) {
  const emitted: TurnStreamEvent[] = []
  const persistedSnapshots: { stepIndex: number; projection: ContextProjectionSnapshot }[] = []
  const onEnableMidTurnSnip = vi.fn<() => void>()
  const persist = vi.fn<(action: () => void) => void>((action) => {
    action()
  })
  const recordContextProjection = vi.fn<
    (stepIndex: number, projection: ContextProjectionSnapshot) => void
  >((stepIndex, projection) => {
    persistedSnapshots.push({ stepIndex, projection })
  })
  const emit = vi.fn<(event: TurnStreamEvent) => void>((event) => {
    emitted.push(event)
  })

  const input: StepBudgetGateInput = {
    prepared: overrides.prepared,
    requestId: overrides.requestId ?? 'req-1',
    modelEntryId: overrides.modelEntryId ?? 'model-entry-1',
    contextWindow: 'contextWindow' in overrides ? overrides.contextWindow : 128_000,
    fallbackMaxTokens: 'fallbackMaxTokens' in overrides ? overrides.fallbackMaxTokens : 4_096,
    stepNumber: 'stepNumber' in overrides ? overrides.stepNumber : 2,
    suppressed: overrides.suppressed ?? false,
    onEnableMidTurnSnip: overrides.onEnableMidTurnSnip ?? onEnableMidTurnSnip,
    persist: overrides.persist ?? persist,
    recordContextProjection:
      'recordContextProjection' in overrides
        ? overrides.recordContextProjection
        : recordContextProjection,
    emit: overrides.emit ?? emit
  }

  return {
    input,
    emitted,
    persistedSnapshots,
    onEnableMidTurnSnip,
    persist,
    recordContextProjection,
    emit
  }
}

describe('diffExtensionTransform', () => {
  it('user runs step with unchanged message references when extension returns identical history, then diff fast-paths to an empty object', () => {
    const m1 = userMsg('First')
    const m2 = assistantMsg('Second')
    const original = [m1, m2]

    const sameArrayDiff = diffExtensionTransform(original, 1, original)
    expect(sameArrayDiff).toEqual({})
    expect(Object.keys(sameArrayDiff)).toEqual([])

    const shallowCopyDiff = diffExtensionTransform(original, 1, [...original])
    expect(shallowCopyDiff).toEqual({})
    expect(Object.keys(shallowCopyDiff)).toEqual([])
  })

  it('user prepends extension messages when originals keep references, then diff extracts cloned prefix and shifted boundary', () => {
    const prefix = userMsg('Extension rule')
    const m1 = userMsg('Original question')
    const m2 = assistantMsg('Original reply')
    const original = [m1, m2]
    const transformed = [prefix, m1, m2]

    const diff = diffExtensionTransform(original, 1, transformed)

    expect(diff.stepBoundary).toBe(2)
    expect(diff.extensionPrefixMessages).toEqual([prefix])
    expect(diff.extensionPrefixMessages?.[0]).not.toBe(prefix)
    expect(diff.extensionInjectedMessages).toEqual(new Set([prefix]))
  })

  it('user prepends extension messages when originals are cloned, then diff matches prefix by JSON and marks clones injected', () => {
    const prefix = userMsg('Extension context')
    const m1 = userMsg('Original question')
    const m2 = assistantMsg('Original reply')
    const clone1 = structuredClone(m1)
    const clone2 = structuredClone(m2)
    const original = [m1, m2]
    const transformed = [prefix, clone1, clone2]

    const diff = diffExtensionTransform(original, 1, transformed)

    expect(diff.stepBoundary).toBe(2)
    expect(diff.extensionPrefixMessages).toEqual([prefix])
    expect(diff.extensionPrefixMessages?.[0]).not.toBe(prefix)
    expect(diff.extensionInjectedMessages).toEqual(new Set([prefix, clone1, clone2]))
  })

  it('user prepends and appends extension messages when both ends change, then diff finds prefix and all injected messages', () => {
    const prefix = userMsg('Leading extension context')
    const suffix = userMsg('Trailing extension reminder')
    const m1 = userMsg('Original question')
    const m2 = assistantMsg('Original reply')
    const original = [m1, m2]
    const transformed = [prefix, m1, m2, suffix]

    const diff = diffExtensionTransform(original, 1, transformed)

    expect(diff.stepBoundary).toBe(2)
    expect(diff.extensionPrefixMessages).toEqual([prefix])
    expect(diff.extensionInjectedMessages).toEqual(new Set([prefix, suffix]))
  })

  it('user runs step with appended extension message when no prefix is prepended, then diff records injected message and omits prefix', () => {
    const m1 = userMsg('Original question')
    const m2 = assistantMsg('Original reply')
    const appended = userMsg('Injected tail note')
    const original = [m1, m2]
    const transformed = [m1, m2, appended]

    const diff = diffExtensionTransform(original, 1, transformed)

    expect(diff.stepBoundary).toBe(1)
    expect(diff.extensionPrefixMessages).toBeUndefined()
    expect('extensionPrefixMessages' in diff).toBe(false)
    expect(diff.extensionInjectedMessages).toEqual(new Set([appended]))
  })

  it('user runs step with trimmed history when extension drops earlier messages, then diff updates boundary and omits prefix and injected sets', () => {
    const m1 = userMsg('Old context')
    const m2 = assistantMsg('Old reply')
    const m3 = userMsg('Current turn')
    const original = [m1, m2, m3]
    const transformed = [m2, m3]

    const diff = diffExtensionTransform(original, 2, transformed)

    expect(diff).toEqual({ stepBoundary: 1 })
    expect('extensionPrefixMessages' in diff).toBe(false)
    expect('extensionInjectedMessages' in diff).toBe(false)
  })
})

describe('formatThinkingEffortOverrideReason', () => {
  it('user keeps thinking effort unchanged when hook omits override or matches original effort, then override reason is undefined', () => {
    expect(
      formatThinkingEffortOverrideReason({
        original: 'medium',
        overridden: undefined,
        source: 'reasoning-sandwich',
        reason: 'Should not be used'
      })
    ).toBeUndefined()

    expect(
      formatThinkingEffortOverrideReason({
        original: 'high',
        overridden: 'high',
        source: 'reasoning-sandwich',
        reason: 'Should not be used'
      })
    ).toBeUndefined()
  })

  it('user overrides thinking effort with explicit reason when hook supplies custom explanation, then trimmed custom reason takes precedence', () => {
    expect(
      formatThinkingEffortOverrideReason({
        original: 'low',
        overridden: 'high',
        source: 'reasoning-sandwich',
        reason: '  Escalate reasoning for final verification  '
      })
    ).toBe('Escalate reasoning for final verification')
  })

  it('user overrides effort from reasoning-sandwich when no reason is given, then standard extension copy is formatted', () => {
    expect(
      formatThinkingEffortOverrideReason({
        original: 'low',
        overridden: 'high',
        source: 'reasoning-sandwich'
      })
    ).toBe('Overridden by reasoning-sandwich extension (low -> high)')

    expect(
      formatThinkingEffortOverrideReason({
        original: 'low',
        overridden: 'high',
        source: 'reasoning-sandwich',
        reason: '   '
      })
    ).toBe('Overridden by reasoning-sandwich extension (low -> high)')
  })

  it('user overrides thinking effort from a custom extension when source is provided, then output names that extension', () => {
    expect(
      formatThinkingEffortOverrideReason({
        original: 'medium',
        overridden: 'xhigh',
        source: '  audit-mode  '
      })
    ).toBe('Overridden by audit-mode extension (medium -> xhigh)')
  })

  it('user overrides effort anonymously when source and reason are absent, then beforeModelStep fallback copy is returned', () => {
    expect(
      formatThinkingEffortOverrideReason({
        original: 'none',
        overridden: 'low'
      })
    ).toBe('Overridden by beforeModelStep extension hook (none -> low)')

    expect(
      formatThinkingEffortOverrideReason({
        original: 'none',
        overridden: 'low',
        source: '   ',
        reason: '   '
      })
    ).toBe('Overridden by beforeModelStep extension hook (none -> low)')
  })
})

describe('evaluatePreparedStepBudget', () => {
  it('user prepares a normal step within budget when unsuppressed, then enriched measurement is emitted and projection snapshot is persisted', () => {
    const prepared = createPreparedInput({
      estimatedInputTokens: 4_000,
      applicationInputBudgetTokens: 10_000,
      projectionStepIndex: 5
    })
    const harness = createGateHarness({
      prepared,
      requestId: 'req-42',
      modelEntryId: 'claude-sonnet',
      contextWindow: 200_000,
      fallbackMaxTokens: 8_192,
      stepNumber: 3
    })

    evaluatePreparedStepBudget(harness.input)

    const expectedMeasurement: ContextMeasurement = {
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 4_000,
      applicationInputBudgetTokens: 10_000,
      modelEntryId: 'claude-sonnet',
      contextWindow: 200_000,
      maxTokens: 8_192
    }
    expect(harness.onEnableMidTurnSnip).not.toHaveBeenCalled()
    expect(harness.persist).toHaveBeenCalledTimes(1)
    expect(harness.persistedSnapshots).toHaveLength(1)
    expect(harness.persistedSnapshots[0].stepIndex).toBe(3)
    expect(harness.persistedSnapshots[0].projection.measurement).toEqual(expectedMeasurement)
    expect(harness.persistedSnapshots[0].projection.pipeline.budgetExceeded).toBeUndefined()
    expect(harness.emitted).toEqual([
      {
        type: 'context-measurement',
        requestId: 'req-42',
        measurement: expectedMeasurement
      }
    ])
  })

  it('user prepares a step when request maxTokens is set and stepNumber is omitted, then request maxTokens and projection stepIndex apply', () => {
    const prepared = createPreparedInput({
      estimatedInputTokens: 2_500,
      applicationInputBudgetTokens: 10_000,
      requestMaxTokens: 2_048,
      projectionStepIndex: 7
    })
    const harness = createGateHarness({
      prepared,
      contextWindow: undefined,
      fallbackMaxTokens: 8_192,
      stepNumber: undefined
    })

    evaluatePreparedStepBudget(harness.input)

    expect(harness.persistedSnapshots).toHaveLength(1)
    expect(harness.persistedSnapshots[0].stepIndex).toBe(7)
    expect(harness.persistedSnapshots[0].projection.measurement).toEqual({
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 2_500,
      applicationInputBudgetTokens: 10_000,
      modelEntryId: 'model-entry-1',
      maxTokens: 2_048
    })
  })

  it('user prepares a step at the 85 percent budget threshold when budget pressure rises, then mid-turn snip is enabled without exceeding budget', () => {
    const belowThreshold = createGateHarness({
      prepared: createPreparedInput({
        estimatedInputTokens: 849,
        applicationInputBudgetTokens: 1_000
      })
    })
    evaluatePreparedStepBudget(belowThreshold.input)
    expect(belowThreshold.onEnableMidTurnSnip).not.toHaveBeenCalled()

    const atThreshold = createGateHarness({
      prepared: createPreparedInput({
        estimatedInputTokens: 850,
        applicationInputBudgetTokens: 1_001
      })
    })
    evaluatePreparedStepBudget(atThreshold.input)
    expect(atThreshold.onEnableMidTurnSnip).toHaveBeenCalledTimes(1)
    expect(atThreshold.emitted).toHaveLength(1)
  })

  it('user prepares an over-budget step when tokens exceed budget, then budgetExceeded snapshot persists and StepBudgetExceeded is thrown', () => {
    const prepared = createPreparedInput({
      estimatedInputTokens: 10_500,
      applicationInputBudgetTokens: 10_000
    })
    const harness = createGateHarness({ prepared, stepNumber: 4 })

    expect(() => evaluatePreparedStepBudget(harness.input)).toThrowError(StepBudgetExceeded)
    expect(() => evaluatePreparedStepBudget(harness.input)).toThrow(
      'This turn needs about 10500 input tokens, above the 10000-token application input budget. Mico stopped before sending another request. Review completed actions and use /compact before continuing.'
    )

    expect(harness.onEnableMidTurnSnip).toHaveBeenCalledTimes(2)
    expect(harness.emitted).toEqual([])
    expect(harness.persistedSnapshots).toHaveLength(2)
    expect(harness.persistedSnapshots[0].stepIndex).toBe(4)
    expect(harness.persistedSnapshots[0].projection.pipeline.budgetExceeded).toBe(true)
    expect(harness.persistedSnapshots[0].projection.measurement.modelEntryId).toBe('model-entry-1')
    expect(prepared.projection?.pipeline.budgetExceeded).toBeUndefined()
  })

  it('user prepares a suppressed step when turn is aborted or terminal, then emission and persistence skip while over-budget still throws', () => {
    const withinBudget = createGateHarness({
      prepared: createPreparedInput({
        estimatedInputTokens: 5_000,
        applicationInputBudgetTokens: 10_000
      }),
      suppressed: true
    })
    evaluatePreparedStepBudget(withinBudget.input)
    expect(withinBudget.persist).not.toHaveBeenCalled()
    expect(withinBudget.recordContextProjection).not.toHaveBeenCalled()
    expect(withinBudget.emitted).toEqual([])

    const overBudget = createGateHarness({
      prepared: createPreparedInput({
        estimatedInputTokens: 11_000,
        applicationInputBudgetTokens: 10_000
      }),
      suppressed: true
    })
    expect(() => evaluatePreparedStepBudget(overBudget.input)).toThrowError(StepBudgetExceeded)
    expect(overBudget.onEnableMidTurnSnip).toHaveBeenCalledTimes(1)
    expect(overBudget.persist).not.toHaveBeenCalled()
    expect(overBudget.recordContextProjection).not.toHaveBeenCalled()
    expect(overBudget.emitted).toEqual([])
  })

  it('user prepares a step when projection persistence throws, then the error is swallowed and context-measurement still emits', () => {
    const prepared = createPreparedInput({
      estimatedInputTokens: 3_000,
      applicationInputBudgetTokens: 10_000
    })
    const failingRecord = vi.fn<(stepIndex: number, projection: ContextProjectionSnapshot) => void>(
      () => {
        throw new Error('SQLITE_BUSY')
      }
    )
    const harness = createGateHarness({
      prepared,
      recordContextProjection: failingRecord
    })

    expect(() => evaluatePreparedStepBudget(harness.input)).not.toThrow()
    expect(harness.persist).toHaveBeenCalledTimes(1)
    expect(failingRecord).toHaveBeenCalledTimes(1)
    expect(harness.emitted).toHaveLength(1)
    expect(harness.emitted[0].type).toBe('context-measurement')
  })
})
