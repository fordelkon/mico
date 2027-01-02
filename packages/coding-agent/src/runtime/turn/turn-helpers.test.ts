import type { AgentStep, Continuation } from '@mico/agent-core'
import type { ChatProviderMessage, ChatProviderToolResultPart } from '@mico/ai-providers'
import { describe, expect, it, vi } from 'vitest'
import { scaleCalibratedTokenCount } from '../../context/budget/calibration'
import { estimatePreparedContextTokens } from '../../context/budget/estimator'
import { ContextBuilder, optionalReference } from '../../context/assembly/context-builder'
import { ReplayAnchors } from '../../context/replay-anchors'
import { ProjectionTraceCollector } from '../../context/trace-collector'
import { toProviderCheckpointContext } from '../../context/assembly/provider-messages'
import type { AfterModelStepHookResult } from '../../extensions/types'
import { createSessionRuntimeState } from '../session/runtime'
import type { TurnExecutionHooks } from './executor'
import { resolveTransformedBoundary } from '../step/extension-transform'
import { ResponseValidationError } from '../errors'
import {
  createMidTurnCompactionController,
  type MidTurnCompactionInput
} from '../compaction/mid-turn'
import { createInitialOptionalDecisions } from '../step/optional-references'
import {
  resolveTurnLoopSettings,
  resolveTurnPolicyConfig,
  type TurnLoopDefaults,
  type TurnPolicy
} from './policy'
import { buildStepProjectionSnapshot } from '../step/projection-snapshot'
import { createResponseFormatValidator } from '../step/response-validation'
import { applyRuntimeMeterToStep } from '../step/metering'
import type { TurnContextOptions } from '../step/types'

function userMsg(text: string): ChatProviderMessage {
  return { role: 'user', parts: [{ type: 'text', text }] }
}

function assistantToolCallMsg(toolCallId: string, toolName: string): ChatProviderMessage {
  return {
    role: 'assistant',
    parts: [{ type: 'tool-call', toolCallId, toolName, argumentsJson: '{}' }]
  }
}

function toolResultMsg(toolCallId: string, toolName: string, output: string): ChatProviderMessage {
  return {
    role: 'tool',
    parts: [{ type: 'tool-result', toolCallId, toolName, output, isError: false }]
  }
}

function makeLargeHistory(): ChatProviderMessage[] {
  const olderBlock = 'alpha beta gamma delta epsilon '.repeat(80)
  const recentPrompt = 'follow up inspection requirement '.repeat(45)
  const recentOutput = 'recent tool output line '.repeat(25)
  return [
    userMsg(`Initial task prompt: ${olderBlock}`),
    assistantToolCallMsg('call-1', 'ReadFile'),
    toolResultMsg('call-1', 'ReadFile', olderBlock),
    userMsg(recentPrompt),
    assistantToolCallMsg('call-2', 'ReadFile'),
    toolResultMsg('call-2', 'ReadFile', recentOutput)
  ]
}

function makeCompactionDeps(overrides: Partial<MidTurnCompactionInput> = {}) {
  const compactMidTurn = vi.fn<
    NonNullable<NonNullable<MidTurnCompactionInput['compactor']>['compactMidTurn']>
  >(async () => ({
    status: 'accepted',
    summary: 'Summarized earlier tool steps.',
    retainedObservationHandles: ['handle-a', 'handle-b']
  }))
  const isAutoCompactionCircuitOpen = vi.fn<(sessionId: string) => boolean>(() => false)
  const hasUnsettledToolOutcomes = vi.fn<(sessionId: string) => boolean>(() => false)
  const estimateMidTurnBudget = vi.fn<MidTurnCompactionInput['context']['estimateMidTurnBudget']>(
    (messages) => ({
      estimatedInputTokens: messages.length >= 6 ? 2_500 : 800,
      applicationInputBudgetTokens: 2_000
    })
  )
  const applyMidTurnCompaction =
    vi.fn<MidTurnCompactionInput['context']['applyMidTurnCompaction']>()
  const controller = new AbortController()

  const input: MidTurnCompactionInput = {
    sessionId: 'session-1',
    runId: 'run-1',
    disabled: false,
    hasExtensions: false,
    effectiveThinkingEffort: 'medium',
    compactor: {
      compactMidTurn,
      isAutoCompactionCircuitOpen
    },
    runtime: {
      hasUnsettledToolOutcomes
    },
    context: {
      estimateMidTurnBudget,
      applyMidTurnCompaction
    },
    signal: controller.signal,
    ...overrides
  }

  return {
    input,
    controller,
    compactMidTurn,
    isAutoCompactionCircuitOpen,
    hasUnsettledToolOutcomes,
    estimateMidTurnBudget,
    applyMidTurnCompaction
  }
}

function makeStep(
  parts: AgentStep['assistant']['parts'],
  toolResults: ChatProviderToolResultPart[] = []
): AgentStep {
  return {
    index: 0,
    assistant: {
      role: 'assistant',
      parts
    },
    toolResults
  }
}

describe('loop-settings', () => {
  it('user configures validators across hooks, policy, and defaults when resolving loop settings, then hooks override policy and defaults', () => {
    const defaultValidator = (text: string): string | null =>
      text.includes('default') ? null : 'default'
    const policyValidator = (text: string): string | null =>
      text.includes('policy') ? null : 'policy'
    const hookValidator = (text: string): string | null => (text.includes('hook') ? null : 'hook')

    const defaults: TurnLoopDefaults = { validateResponse: defaultValidator }
    const policy: TurnPolicy = { validateResponse: policyValidator }
    const hooks: TurnExecutionHooks = { validateResponse: hookValidator }

    expect(resolveTurnLoopSettings(defaults, policy, hooks).validateResponse).toBe(hookValidator)
    expect(resolveTurnLoopSettings(defaults, policy, {}).validateResponse).toBe(policyValidator)
    expect(resolveTurnLoopSettings(defaults, {}, undefined).validateResponse).toBe(defaultValidator)
    expect(resolveTurnLoopSettings({}, undefined, undefined).validateResponse).toBeUndefined()
  })

  it('user configures maxSteps in defaults and policy when resolving loop settings, then the lower cap wins', () => {
    expect(resolveTurnLoopSettings({ maxSteps: 10 }, { maxSteps: 4 }, undefined).maxSteps).toBe(4)
    expect(resolveTurnLoopSettings({ maxSteps: 3 }, { maxSteps: 8 }, undefined).maxSteps).toBe(3)
    expect(resolveTurnLoopSettings({}, { maxSteps: 6 }, undefined).maxSteps).toBe(6)
    expect(resolveTurnLoopSettings({ maxSteps: 5 }, undefined, undefined).maxSteps).toBe(5)
    expect(resolveTurnLoopSettings({}, undefined, undefined).maxSteps).toBeUndefined()
  })

  it('user supplies non-positive or positive maxDurationMs when resolving loop settings, then only positive values apply', () => {
    expect(resolveTurnLoopSettings({}, { maxDurationMs: 30_000 }, undefined).maxDurationMs).toBe(
      30_000
    )
    expect(
      resolveTurnLoopSettings({}, { maxDurationMs: 0 }, undefined).maxDurationMs
    ).toBeUndefined()
    expect(
      resolveTurnLoopSettings({}, { maxDurationMs: -250 }, undefined).maxDurationMs
    ).toBeUndefined()
    expect(resolveTurnLoopSettings({}, undefined, undefined).maxDurationMs).toBeUndefined()
  })

  it('user disables mid-turn compaction from defaults or policy when resolving loop settings, then any truthy source disables it', () => {
    expect(resolveTurnLoopSettings({}, {}, undefined).disableMidTurnCompaction).toBe(false)
    expect(
      resolveTurnLoopSettings({ disableMidTurnCompaction: true }, {}, undefined)
        .disableMidTurnCompaction
    ).toBe(true)
    expect(
      resolveTurnLoopSettings({}, { disableMidTurnCompaction: true }, undefined)
        .disableMidTurnCompaction
    ).toBe(true)
    expect(
      resolveTurnLoopSettings({}, { disableCompaction: true }, undefined).disableMidTurnCompaction
    ).toBe(true)
  })

  it('user overrides retry and stall limits in policy when resolving loop settings, then policy values override defaults', () => {
    const defaults: TurnLoopDefaults = {
      maxAttempts: 2,
      retryDelayMs: 500,
      stepStallTimeoutMs: 10_000
    }
    const overridden = resolveTurnLoopSettings(
      defaults,
      { maxAttempts: 4, retryDelayMs: 1_000, stepStallTimeoutMs: 25_000 },
      undefined
    )
    expect(overridden).toMatchObject({
      maxAttempts: 4,
      retryDelayMs: 1_000,
      stepStallTimeoutMs: 25_000
    })

    const fallback = resolveTurnLoopSettings(defaults, {}, undefined)
    expect(fallback).toMatchObject({
      maxAttempts: 2,
      retryDelayMs: 500,
      stepStallTimeoutMs: 10_000
    })
  })
})

describe('resolveTurnPolicyConfig', () => {
  function makeBaseOptions(overrides: Partial<TurnContextOptions> = {}): TurnContextOptions {
    return {
      sessionState: createSessionRuntimeState(),
      ...overrides
    }
  }

  it('user combines host, model, and policy input budgets when resolving turn policy, then budgets clamp without mutating baseOptions', () => {
    const baseOptions = makeBaseOptions({ applicationInputBudgetTokens: 80_000 })

    // Policy undefined preserves the application budget.
    const unchanged = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: undefined,
      applicationInputBudgetTokens: 80_000,
      availableModelBudgetTokens: 120_000,
      loopDefaults: {}
    })
    expect(unchanged.inputBudget).toBe(80_000)
    expect(unchanged.contextOptions.applicationInputBudgetTokens).toBe(80_000)

    // Policy budget lowers the application budget, but cannot raise it.
    const lowered = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: { applicationInputBudgetTokens: 40_000 },
      applicationInputBudgetTokens: 80_000,
      availableModelBudgetTokens: 120_000,
      loopDefaults: {}
    })
    expect(lowered.inputBudget).toBe(40_000)
    expect(lowered.contextOptions.applicationInputBudgetTokens).toBe(40_000)
    expect(baseOptions.applicationInputBudgetTokens).toBe(80_000)

    const cappedByHost = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: { applicationInputBudgetTokens: 100_000 },
      applicationInputBudgetTokens: 80_000,
      availableModelBudgetTokens: 120_000,
      loopDefaults: {}
    })
    expect(cappedByHost.inputBudget).toBe(80_000)

    // Policy false explicitly disables budget enforcement.
    const disabled = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: { applicationInputBudgetTokens: false },
      applicationInputBudgetTokens: 80_000,
      availableModelBudgetTokens: 120_000,
      loopDefaults: {}
    })
    expect(disabled.inputBudget).toBe(false)
    expect(disabled.contextOptions.applicationInputBudgetTokens).toBe(false)

    // When host budget is disabled (false), a numeric policy budget clamps to the available model window.
    const clampedToModel = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: { applicationInputBudgetTokens: 90_000 },
      applicationInputBudgetTokens: false,
      availableModelBudgetTokens: 64_000,
      loopDefaults: {}
    })
    expect(clampedToModel.inputBudget).toBe(64_000)

    const unboundedModel = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: { applicationInputBudgetTokens: 90_000 },
      applicationInputBudgetTokens: false,
      availableModelBudgetTokens: undefined,
      loopDefaults: {}
    })
    expect(unboundedModel.inputBudget).toBe(90_000)

    expect(() =>
      resolveTurnPolicyConfig({
        baseOptions,
        request: {},
        policy: { applicationInputBudgetTokens: 0 },
        applicationInputBudgetTokens: 80_000,
        availableModelBudgetTokens: 120_000,
        loopDefaults: {}
      })
    ).toThrow('positive safe integer or false')
  })

  it('user configures maxSteps across loop defaults and policy when resolving turn policy, then the smaller cap wins', () => {
    const baseOptions = makeBaseOptions()

    expect(
      resolveTurnPolicyConfig({
        baseOptions,
        request: {},
        policy: { maxSteps: 6 },
        applicationInputBudgetTokens: false,
        availableModelBudgetTokens: undefined,
        loopDefaults: { maxSteps: 12 }
      }).loop.maxSteps
    ).toBe(6)

    expect(
      resolveTurnPolicyConfig({
        baseOptions,
        request: {},
        policy: { maxSteps: 12 },
        applicationInputBudgetTokens: false,
        availableModelBudgetTokens: undefined,
        loopDefaults: { maxSteps: 4 }
      }).loop.maxSteps
    ).toBe(4)

    expect(
      resolveTurnPolicyConfig({
        baseOptions,
        request: {},
        policy: undefined,
        applicationInputBudgetTokens: false,
        availableModelBudgetTokens: undefined,
        loopDefaults: { maxSteps: 9 }
      }).loop.maxSteps
    ).toBe(9)
  })

  it('user configures cacheRetention across base options and policy when resolving turn policy, then policy takes precedence', () => {
    const baseOptions = makeBaseOptions({ cacheRetention: 'short' })

    const overridden = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: { cacheRetention: 'long' },
      applicationInputBudgetTokens: false,
      availableModelBudgetTokens: undefined,
      loopDefaults: {}
    })
    expect(overridden.contextOptions.cacheRetention).toBe('long')

    const fallbackFromEmptyPolicy = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: {},
      applicationInputBudgetTokens: false,
      availableModelBudgetTokens: undefined,
      loopDefaults: {}
    })
    expect(fallbackFromEmptyPolicy.contextOptions.cacheRetention).toBe('short')

    const fallbackWithoutPolicy = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: undefined,
      applicationInputBudgetTokens: false,
      availableModelBudgetTokens: undefined,
      loopDefaults: {}
    })
    expect(fallbackWithoutPolicy.contextOptions.cacheRetention).toBe('short')
  })

  it('user toggles disableCompaction in policy when resolving turn policy, then pre-turn and mid-turn compaction flags stay aligned', () => {
    const baseOptions = makeBaseOptions()

    const disabled = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: { disableCompaction: true },
      applicationInputBudgetTokens: false,
      availableModelBudgetTokens: undefined,
      loopDefaults: {}
    })
    expect(disabled.disableCompaction).toBe(true)
    expect(disabled.loop.disableMidTurnCompaction).toBe(true)

    const enabled = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: { disableCompaction: false },
      applicationInputBudgetTokens: false,
      availableModelBudgetTokens: undefined,
      loopDefaults: {}
    })
    expect(enabled.disableCompaction).toBe(false)
    expect(enabled.loop.disableMidTurnCompaction).toBe(false)

    const defaulted = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: undefined,
      applicationInputBudgetTokens: false,
      availableModelBudgetTokens: undefined,
      loopDefaults: {}
    })
    expect(defaulted.disableCompaction).toBe(false)
    expect(defaulted.loop.disableMidTurnCompaction).toBe(false)
  })

  it('user configures validateResponse across override, policy, and defaults when resolving turn policy, then override wins', () => {
    const baseOptions = makeBaseOptions()
    const defaultValidator = (text: string): string | null =>
      text.includes('default') ? null : 'default'
    const policyValidator = (text: string): string | null =>
      text.includes('policy') ? null : 'policy'
    const overrideValidator = (text: string): string | null =>
      text.includes('override') ? null : 'override'

    expect(
      resolveTurnPolicyConfig({
        baseOptions,
        request: {},
        policy: { validateResponse: policyValidator },
        applicationInputBudgetTokens: false,
        availableModelBudgetTokens: undefined,
        loopDefaults: { validateResponse: defaultValidator },
        validateResponseOverride: overrideValidator
      }).loop.validateResponse
    ).toBe(overrideValidator)

    expect(
      resolveTurnPolicyConfig({
        baseOptions,
        request: {},
        policy: { validateResponse: policyValidator },
        applicationInputBudgetTokens: false,
        availableModelBudgetTokens: undefined,
        loopDefaults: { validateResponse: defaultValidator }
      }).loop.validateResponse
    ).toBe(policyValidator)

    expect(
      resolveTurnPolicyConfig({
        baseOptions,
        request: {},
        policy: {},
        applicationInputBudgetTokens: false,
        availableModelBudgetTokens: undefined,
        loopDefaults: { validateResponse: defaultValidator }
      }).loop.validateResponse
    ).toBe(defaultValidator)
  })

  it('user sets approval and sandbox modes when resolving turn policy, then override beats request and policy', () => {
    const baseOptions = makeBaseOptions({ toolProfile: 'standard' })

    const fromOverride = resolveTurnPolicyConfig({
      baseOptions,
      request: { approvalMode: 'auto', sandboxMode: 'workspace-write' },
      policy: {
        approvalModeOverride: 'dont-ask',
        approvalMode: 'plan',
        sandboxModeOverride: 'read-only',
        sandboxMode: 'full-access'
      },
      applicationInputBudgetTokens: false,
      availableModelBudgetTokens: undefined,
      loopDefaults: {}
    })
    expect(fromOverride.contextOptions.approvalMode).toBe('dont-ask')
    expect(fromOverride.contextOptions.sandboxMode).toBe('read-only')

    const fromRequest = resolveTurnPolicyConfig({
      baseOptions,
      request: { approvalMode: 'auto', sandboxMode: 'workspace-write' },
      policy: {
        approvalMode: 'plan',
        sandboxMode: 'full-access'
      },
      applicationInputBudgetTokens: false,
      availableModelBudgetTokens: undefined,
      loopDefaults: {}
    })
    expect(fromRequest.contextOptions.approvalMode).toBe('auto')
    expect(fromRequest.contextOptions.sandboxMode).toBe('workspace-write')

    const fromPolicy = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: {
        approvalMode: 'plan',
        sandboxMode: 'full-access'
      },
      applicationInputBudgetTokens: false,
      availableModelBudgetTokens: undefined,
      loopDefaults: {}
    })
    expect(fromPolicy.contextOptions.approvalMode).toBe('plan')
    expect(fromPolicy.contextOptions.sandboxMode).toBe('full-access')

    const defaulted = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: {},
      applicationInputBudgetTokens: false,
      availableModelBudgetTokens: undefined,
      loopDefaults: {}
    })
    expect(defaulted.contextOptions.approvalMode).toBe('ask')
    expect(defaulted.contextOptions.sandboxMode).toBeUndefined()
    expect(defaulted.contextOptions.toolProfile).toBe('standard')

    const readOnlyNarrowed = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: { readOnly: true },
      applicationInputBudgetTokens: false,
      availableModelBudgetTokens: undefined,
      loopDefaults: {}
    })
    expect(readOnlyNarrowed.contextOptions.toolProfile).toBe('read-only')

    const readOnlyWithExplicitBuiltIns = resolveTurnPolicyConfig({
      baseOptions,
      request: {},
      policy: { readOnly: true, onlyBuiltInTools: ['Read'] },
      applicationInputBudgetTokens: false,
      availableModelBudgetTokens: undefined,
      loopDefaults: {}
    })
    expect(readOnlyWithExplicitBuiltIns.contextOptions.toolProfile).toBe('standard')
  })
})

describe('createMidTurnCompactionController', () => {
  it('user stays under 80 percent upper bound when checking mid-turn without extensions, then compaction fast-skips', async () => {
    const deps = makeCompactionDeps()
    const controller = createMidTurnCompactionController(deps.input)
    const history = [
      userMsg('Start'),
      assistantToolCallMsg('c1', 'ReadFile'),
      toolResultMsg('c1', 'ReadFile', 'ok'),
      userMsg('Small follow-up')
    ]

    controller.recordPrepared({
      estimatedTokens: 4_000,
      applicationBudget: 10_000,
      historyLength: 3,
      toolsAllowed: true
    })

    const result = await controller.maybeCompact(history, true)
    expect(result).toBeUndefined()
    expect(deps.estimateMidTurnBudget).not.toHaveBeenCalled()
    expect(deps.compactMidTurn).not.toHaveBeenCalled()
  })

  it('user attaches extensions or switches toolsAllowed when checking mid-turn, then fast-skip does not bypass estimation', async () => {
    const withExtensions = makeCompactionDeps({ hasExtensions: true })
    const extController = createMidTurnCompactionController(withExtensions.input)
    const history = [
      userMsg('Start'),
      assistantToolCallMsg('c1', 'ReadFile'),
      toolResultMsg('c1', 'ReadFile', 'ok')
    ]
    extController.recordPrepared({
      estimatedTokens: 1_000,
      applicationBudget: 10_000,
      historyLength: 3,
      toolsAllowed: true
    })
    await extController.maybeCompact(history, true)
    expect(withExtensions.estimateMidTurnBudget).toHaveBeenCalledTimes(1)

    const switchedTools = makeCompactionDeps()
    const switchedController = createMidTurnCompactionController(switchedTools.input)
    switchedController.recordPrepared({
      estimatedTokens: 1_000,
      applicationBudget: 10_000,
      historyLength: 3,
      toolsAllowed: true
    })
    await switchedController.maybeCompact(history, false)
    expect(switchedTools.estimateMidTurnBudget).toHaveBeenCalledTimes(1)
  })

  it.each([
    {
      reason: 'mid-turn compaction is disabled',
      configure: () => ({
        deps: makeCompactionDeps({ disabled: true }),
        history: makeLargeHistory()
      })
    },
    {
      reason: 'history contains no tool messages',
      configure: () => ({
        deps: makeCompactionDeps(),
        history: [userMsg('Only user messages'), userMsg('Still no tools')]
      })
    },
    {
      reason: 'compactor omits compactMidTurn',
      configure: () => ({
        deps: makeCompactionDeps({ compactor: {} }),
        history: makeLargeHistory()
      })
    },
    {
      reason: 'auto-compaction circuit is open',
      configure: () => {
        const deps = makeCompactionDeps()
        deps.isAutoCompactionCircuitOpen.mockReturnValue(true)
        return { deps, history: makeLargeHistory() }
      }
    },
    {
      reason: 'tool outcomes remain unsettled',
      configure: () => {
        const deps = makeCompactionDeps()
        deps.hasUnsettledToolOutcomes.mockReturnValue(true)
        return { deps, history: makeLargeHistory() }
      }
    }
  ])(
    'user skips mid-turn compaction when $reason, then budget estimation and compactor do not run',
    async ({ configure }) => {
      const { deps, history } = configure()
      const controller = createMidTurnCompactionController(deps.input)

      const result = await controller.maybeCompact(history, true)

      expect(result).toBeUndefined()
      expect(deps.estimateMidTurnBudget).not.toHaveBeenCalled()
      expect(deps.compactMidTurn).not.toHaveBeenCalled()
    }
  )

  it('user stays within the estimated input budget when checking mid-turn compaction, then no compaction runs', async () => {
    const deps = makeCompactionDeps()
    deps.estimateMidTurnBudget.mockReturnValue({
      estimatedInputTokens: 10_000,
      applicationInputBudgetTokens: 10_000
    })
    const controller = createMidTurnCompactionController(deps.input)

    const result = await controller.maybeCompact(makeLargeHistory(), true)

    expect(result).toBeUndefined()
    expect(deps.estimateMidTurnBudget).toHaveBeenCalledWith(expect.any(Array), 'medium', true)
    expect(deps.compactMidTurn).not.toHaveBeenCalled()
  })

  it('user hits a refused mid-turn compaction when retrying on a later step, then the one-shot latch prevents another attempt', async () => {
    const deps = makeCompactionDeps()
    deps.compactMidTurn.mockResolvedValue({
      status: 'failed',
      reason: 'rejected',
      message: 'Summary rejected'
    })
    const controller = createMidTurnCompactionController(deps.input)
    const history = makeLargeHistory()

    const first = await controller.maybeCompact(history, true)
    const second = await controller.maybeCompact(history, true)

    expect(first).toBeUndefined()
    expect(second).toBeUndefined()
    expect(deps.compactMidTurn).toHaveBeenCalledTimes(1)
    expect(deps.applyMidTurnCompaction).not.toHaveBeenCalled()
  })

  it('user exceeds mid-turn budget when tool results exist, then compaction summarizes older history and applies retained handles', async () => {
    const deps = makeCompactionDeps()
    const controller = createMidTurnCompactionController(deps.input)
    const history = makeLargeHistory()

    const compacted = await controller.maybeCompact(history, true)

    expect(compacted).toBeDefined()
    expect(compacted?.[0]).toEqual(toProviderCheckpointContext('Summarized earlier tool steps.'))
    expect(compacted?.slice(1)).toEqual(history.slice(3))
    expect(deps.compactMidTurn).toHaveBeenCalledTimes(1)
    expect(deps.compactMidTurn).toHaveBeenCalledWith('session-1', {
      runId: 'run-1',
      messagesToSummarize: history.slice(0, 3),
      signal: deps.controller.signal
    })
    expect(deps.applyMidTurnCompaction).toHaveBeenCalledWith(['handle-a', 'handle-b'], {
      outcome: 'compacted',
      effectiveTokens: 2_500,
      thresholdTokens: 2_000,
      reason: 'Mid-turn automatic compaction accepted'
    })

    // One-shot latch prevents a second compaction in the same turn.
    expect(await controller.maybeCompact(history, true)).toBeUndefined()
    expect(deps.compactMidTurn).toHaveBeenCalledTimes(1)
  })

  it('user commits a mid-turn checkpoint when compaction returns checkpointEventId, then applyMidTurnCompaction receives the checkpoint id', async () => {
    const deps = makeCompactionDeps()
    deps.compactMidTurn.mockResolvedValue({
      status: 'accepted',
      summary: 'Summarized earlier tool steps.',
      retainedObservationHandles: ['handle-a'],
      checkpointEventId: 'ckpt-mid-42'
    })
    const controller = createMidTurnCompactionController(deps.input)

    const compacted = await controller.maybeCompact(makeLargeHistory(), true)

    expect(compacted).toBeDefined()
    expect(deps.applyMidTurnCompaction).toHaveBeenCalledWith(
      ['handle-a'],
      {
        outcome: 'compacted',
        effectiveTokens: 2_500,
        thresholdTokens: 2_000,
        reason: 'Mid-turn automatic compaction accepted'
      },
      'ckpt-mid-42'
    )
  })

  it('user keeps trailing steering messages when recent suffix exceeds budget, then fallback summarizes earlier steps only', async () => {
    const hugeToolOutput = 'payload token chunk '.repeat(400)
    const steeringOne = userMsg('Please also check the edge case.')
    const steeringTwo = userMsg('Keep the summary concise.')
    const history: ChatProviderMessage[] = [
      userMsg('Start investigation'),
      assistantToolCallMsg('call-1', 'ReadFile'),
      toolResultMsg('call-1', 'ReadFile', hugeToolOutput),
      steeringOne,
      steeringTwo
    ]

    const deps = makeCompactionDeps()
    deps.estimateMidTurnBudget.mockImplementation((messages, _effort, _toolsAllowed, boundary) => {
      if (boundary === undefined) {
        return { estimatedInputTokens: 15_000, applicationInputBudgetTokens: 10_000 }
      }
      // Keeping the huge tool result still exceeds budget; keeping only checkpoint + trailing steering fits.
      const hasToolResult = messages.some((message) => message.role === 'tool')
      return {
        estimatedInputTokens: hasToolResult ? 11_000 : 1_200,
        applicationInputBudgetTokens: 10_000
      }
    })
    const controller = createMidTurnCompactionController(deps.input)

    const compacted = await controller.maybeCompact(history, true)

    expect(deps.compactMidTurn).toHaveBeenCalledWith('session-1', {
      runId: 'run-1',
      messagesToSummarize: history.slice(0, 3),
      signal: deps.controller.signal
    })
    expect(compacted).toEqual([
      toProviderCheckpointContext('Summarized earlier tool steps.'),
      steeringOne,
      steeringTwo
    ])
  })

  it('user cancels a turn when mid-turn compaction is in flight, then maybeCompact rejects with the abort reason', async () => {
    const deps = makeCompactionDeps()
    const abortError = new Error('turn aborted')
    abortError.name = 'AbortError'
    deps.compactMidTurn.mockImplementation(async () => {
      deps.controller.abort(abortError)
      return {
        status: 'accepted',
        summary: 'Should not be applied after abort.',
        retainedObservationHandles: ['stale']
      }
    })
    const controller = createMidTurnCompactionController(deps.input)

    await expect(controller.maybeCompact(makeLargeHistory(), true)).rejects.toBe(abortError)
    expect(deps.applyMidTurnCompaction).not.toHaveBeenCalled()
  })
})

describe('createResponseFormatValidator', () => {
  it('user receives a valid reply when evaluating response format, then validator passes through afterDecision', () => {
    const validate = vi.fn<(text: string) => string | null>((text) =>
      text === 'hello world' ? null : 'wrong text'
    )
    const validator = createResponseFormatValidator(validate)
    const step = makeStep([
      { type: 'reasoning', text: 'internal reasoning' },
      { type: 'text', text: 'hello ' },
      { type: 'text', text: 'world' }
    ])
    const stopDecision: AfterModelStepHookResult = { action: 'stop' }

    expect(
      validator.evaluate(step, { pendingContinuations: [], remainingSteps: 3 }, undefined)
    ).toBeUndefined()
    expect(
      validator.evaluate(step, { pendingContinuations: [], remainingSteps: 3 }, stopDecision)
    ).toBe(stopDecision)
    expect(validate).toHaveBeenCalledWith('hello world')
    expect(validator.isRepairing()).toBe(false)
  })

  it('user receives an invalid reply when steps remain, then validator requests one wrap_up repair and enters repairing state', () => {
    const detailedValidator = createResponseFormatValidator(() => '  missing JSON fence  ')
    const step = makeStep([{ type: 'text', text: 'plain text' }])

    expect(detailedValidator.isRepairing()).toBe(false)
    expect(
      detailedValidator.evaluate(step, { pendingContinuations: [], remainingSteps: 2 }, undefined)
    ).toEqual({
      action: 'wrap_up',
      continuationPrompt:
        'Reformat the previous reply to match the requested response format exactly. Issue: missing JSON fence. Preserve the observed outcome. Do not call tools or add commentary.'
    })
    expect(detailedValidator.isRepairing()).toBe(true)

    const blankDetailValidator = createResponseFormatValidator(() => '   ')
    expect(
      blankDetailValidator.evaluate(
        step,
        { pendingContinuations: [], remainingSteps: 2 },
        undefined
      )
    ).toEqual({
      action: 'wrap_up',
      continuationPrompt:
        'Reformat the previous reply to match the requested response format exactly. Preserve the observed outcome. Do not call tools or add commentary.'
    })
    expect(blankDetailValidator.isRepairing()).toBe(true)
  })

  it('user receives a second invalid reply when already repairing format, then validator throws ResponseValidationError', () => {
    const step = makeStep([{ type: 'text', text: 'still invalid' }])

    const detailed = createResponseFormatValidator(() => 'missing required key')
    detailed.evaluate(step, { pendingContinuations: [], remainingSteps: 2 }, undefined)
    expect(detailed.isRepairing()).toBe(true)
    expect(() =>
      detailed.evaluate(step, { pendingContinuations: [], remainingSteps: 1 }, undefined)
    ).toThrow(
      new ResponseValidationError(
        'The reply failed the response format check: missing required key'
      )
    )

    const blank = createResponseFormatValidator(() => '   ')
    blank.evaluate(step, { pendingContinuations: [], remainingSteps: 2 }, undefined)
    expect(() =>
      blank.evaluate(step, { pendingContinuations: [], remainingSteps: 1 }, undefined)
    ).toThrow(
      new ResponseValidationError(
        'The reply failed the response format check. Review the requested format and step budget.'
      )
    )
  })

  it('user encounters continuation or continue decision when repairing format, then validator throws ResponseValidationError', () => {
    const step = makeStep([{ type: 'text', text: 'bad output' }])
    const pending: readonly Continuation[] = [{ source: 'output_recovery', text: 'continue' }]
    const continueDecision: AfterModelStepHookResult = { action: 'continue' }

    // Before repair, pending continuations and continue decisions pass through untouched.
    const validateBeforeRepair = vi.fn<(text: string) => string | null>(() => 'invalid')
    const preRepair = createResponseFormatValidator(validateBeforeRepair)
    expect(
      preRepair.evaluate(step, { pendingContinuations: pending, remainingSteps: 3 }, undefined)
    ).toBeUndefined()
    expect(
      preRepair.evaluate(step, { pendingContinuations: [], remainingSteps: 3 }, continueDecision)
    ).toBe(continueDecision)
    expect(validateBeforeRepair).not.toHaveBeenCalled()

    // Once repairing, a pending continuation throws ResponseValidationError.
    const repairingPending = createResponseFormatValidator(() => 'invalid')
    repairingPending.evaluate(step, { pendingContinuations: [], remainingSteps: 3 }, undefined)
    expect(() =>
      repairingPending.evaluate(
        step,
        { pendingContinuations: pending, remainingSteps: 2 },
        undefined
      )
    ).toThrow(new ResponseValidationError('The response format repair did not finish in one step.'))

    // Once repairing, a continue hook decision throws ResponseValidationError.
    const repairingContinue = createResponseFormatValidator(() => 'invalid')
    repairingContinue.evaluate(step, { pendingContinuations: [], remainingSteps: 3 }, undefined)
    expect(() =>
      repairingContinue.evaluate(
        step,
        { pendingContinuations: [], remainingSteps: 2 },
        continueDecision
      )
    ).toThrow(new ResponseValidationError('The response format repair did not finish in one step.'))
  })

  it('user receives an invalid reply when remainingSteps is zero or extension stops, then validator throws immediately', () => {
    const step = makeStep([{ type: 'text', text: 'bad output' }])

    const noStepsLeft = createResponseFormatValidator(() => 'expected YAML')
    expect(() =>
      noStepsLeft.evaluate(step, { pendingContinuations: [], remainingSteps: 0 }, undefined)
    ).toThrow(
      new ResponseValidationError('The reply failed the response format check: expected YAML')
    )
    expect(noStepsLeft.isRepairing()).toBe(false)

    const stoppedByHook = createResponseFormatValidator(() => 'expected JSON')
    expect(() =>
      stoppedByHook.evaluate(
        step,
        { pendingContinuations: [], remainingSteps: 3 },
        { action: 'stop' }
      )
    ).toThrow(
      new ResponseValidationError('The reply failed the response format check: expected JSON')
    )
    expect(stoppedByHook.isRepairing()).toBe(false)
  })

  it('user runs tool calls or omits a validator when evaluating a step, then response format validation is skipped', () => {
    const validate = vi.fn<(text: string) => string | null>(() => 'should not be called')
    const validator = createResponseFormatValidator(validate)
    const toolStep = makeStep(
      [{ type: 'text', text: 'running tool' }],
      [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'ReadFile',
          output: 'ok',
          isError: false
        }
      ]
    )
    const continueDecision: AfterModelStepHookResult = { action: 'continue' }

    expect(
      validator.evaluate(
        toolStep,
        { pendingContinuations: [], remainingSteps: 3 },
        continueDecision
      )
    ).toBe(continueDecision)
    expect(validate).not.toHaveBeenCalled()
    expect(validator.isRepairing()).toBe(false)

    const noopValidator = createResponseFormatValidator(undefined)
    const textStep = makeStep([{ type: 'text', text: 'anything' }])
    expect(
      noopValidator.evaluate(
        textStep,
        { pendingContinuations: [], remainingSteps: 3 },
        { action: 'stop' }
      )
    ).toEqual({ action: 'stop' })
  })
})

describe('resolveTransformedBoundary', () => {
  it('user transforms messages with extensions when computing boundary, then guidance stays ahead of tool exchanges', () => {
    const u1: ChatProviderMessage = { role: 'user', parts: [{ type: 'text', text: 'turn 1' }] }
    const a1: ChatProviderMessage = {
      role: 'assistant',
      parts: [{ type: 'text', text: 'reply 1' }]
    }
    const u2: ChatProviderMessage = { role: 'user', parts: [{ type: 'text', text: 'turn 2' }] }
    const tc: ChatProviderMessage = {
      role: 'assistant',
      parts: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'Read', argumentsJson: '{}' }]
    }
    const tr: ChatProviderMessage = {
      role: 'tool',
      parts: [
        {
          type: 'tool-result',
          toolCallId: 'call-1',
          toolName: 'Read',
          output: 'ok',
          isError: false
        }
      ]
    }
    const note: ChatProviderMessage = { role: 'user', parts: [{ type: 'text', text: 'note' }] }
    const original: ChatProviderMessage[] = [u1, a1, u2, tc, tr]

    expect(resolveTransformedBoundary(original, 3, [u2, tc, tr])).toBe(1)
    expect(resolveTransformedBoundary(original, 3, [tc, tr])).toBe(0)
    expect(resolveTransformedBoundary(original, 3, [note, u1, a1, u2, tc, tr])).toBe(4)
    expect(resolveTransformedBoundary(original, 3, [u1, a1, u2, tc, tr, note])).toBe(3)
    expect(
      resolveTransformedBoundary(original, 3, [
        structuredClone(u2),
        structuredClone(tc),
        structuredClone(tr)
      ])
    ).toBe(1)
    expect(resolveTransformedBoundary([u1, a1, u2], 3, [u2])).toBe(1)
  })
})

describe('buildStepProjectionSnapshot decision token calibration', () => {
  it('user calibrates token estimates when recording step projections, then all decisions share one calibrated scale', () => {
    const history: ChatProviderMessage[] = [
      userMsg('Inspect src/app.ts'),
      { role: 'assistant', parts: [{ type: 'text', text: 'Checking.' }] }
    ]
    const buildScenario = (samples: number, factor: number) => {
      const sessionState = createSessionRuntimeState()
      sessionState.usageCalibration = { factor, samples }
      const messages = [...history]
      const rawTokens = estimatePreparedContextTokens(messages).estimatedInputTokens
      const calibrationFactor = samples > 0 ? factor : undefined
      const measurement = estimatePreparedContextTokens(
        messages,
        [],
        calibrationFactor !== undefined ? { calibrationFactor } : undefined
      )
      measurement.applicationInputBudgetTokens = measurement.estimatedInputTokens + 5_000
      const trace = new ProjectionTraceCollector()
      const stepBuilder = new ContextBuilder({ trace })
      for (const message of messages) {
        stepBuilder.add({
          message,
          ring: 'history',
          source: message.role === 'assistant' ? 'assistant_message' : 'user_message',
          bucket: 'conversationText',
          label: message.role
        })
      }
      stepBuilder.bindProjected(messages, measurement, {
        calibrationFactor,
        rawEstimatedInputTokens: rawTokens
      })
      const prepared = {
        request: {
          messages,
          thinkingEffort: 'none' as const,
          signal: new AbortController().signal
        },
        measurement,
        rawEstimatedInputTokens: rawTokens,
        calibrationFactor: calibrationFactor ?? 1,
        reclaimedObservationTokens: 0
      }

      const tokensBeforeMeter = measurement.estimatedInputTokens
      const runtimeMeterDecision = applyRuntimeMeterToStep({
        prepared,
        sessionState,
        history,
        stepContext: { step: 8, maxSteps: 10 },
        enabled: true,
        maxDurationMs: undefined,
        unverifiedModifiedFiles: 1,
        foldableSpans: undefined,
        foldContextAvailable: true,
        stepBuilder,
        calibrationFactor
      })
      const meterDelta = measurement.estimatedInputTokens - tokensBeforeMeter

      const catalog = optionalReference(
        'Skill discovery data for this request.\n- tdd',
        'skillsAndMcpCatalog'
      )
      const admission = createInitialOptionalDecisions({
        catalog,
        handoff: null,
        matches: null,
        automaticSkills: true,
        hasInvocation: false
      })
      const memoryMsg = userMsg(
        'Saved memory reference for this request.\n{"key":"pkg","summary":"Use pnpm"}'
      )
      const anchorReconcile = new ReplayAnchors().reconcile([...messages], undefined, false)

      const snapshot = buildStepProjectionSnapshot({
        turn: {
          acceptedHandle: {
            runId: 'run-cal',
            profile: {
              modelEntryId: 'entry-1',
              providerId: 'anthropic',
              modelId: 'claude-sonnet-4-5',
              thinkingEffort: 'none',
              configurationDigest: 'digest-1'
            }
          },
          userRequestText: 'Inspect src/app.ts',
          ring1: {
            system: 'System prompt',
            systemSectionAnatomy: [],
            prefix: [],
            staticWorkspaceContext: [],
            quarantinedConstraints: undefined,
            catalog,
            matches: null,
            rootGuidanceTokens: 40,
            mcpMapTokens: 0,
            projectRefTokens: 12,
            constraintsTokens: 0
          },
          workspace: undefined,
          mcpToolCount: 0,
          catalogFailed: false,
          persistedConstraintCount: 0,
          taskPhase: 'verification',
          admission,
          effectivePreset: 'standard',
          effectiveCacheRetention: 'short',
          wireProtocol: 'anthropic-compatible',
          cacheTtlMs: undefined,
          extensionNames: undefined,
          sessionState
        },
        stepNum: 8,
        now: 1_700_000_000_000,
        stepBuilder,
        prepared,
        memoryMessages: [memoryMsg],
        thinkingEffort: 'none',
        diagnostics: undefined,
        tools: { allowed: true, choice: 'auto', pinnedForCache: false },
        idle: { expired: false, elapsedMs: undefined },
        decisions: {
          verifyNudge: undefined,
          runtimeMeter: runtimeMeterDecision,
          compaction: undefined
        },
        state: {
          midTurnCompactedCount: 0,
          midTurnSnipEnabled: false,
          anchorReconcile,
          lastStepFinalEstimatedTokens: undefined,
          foldableSpans: undefined,
          planFence: undefined,
          unverifiedModifiedFiles: 1
        }
      })

      return { runtimeMeterDecision, meterDelta, snapshot, catalog }
    }

    // Calibrated (samples > 0, factor 1.5): applyRuntimeMeterToStep returns raw uncalibrated tokens,
    // stepBuilder scales measurement by 1.5, and buildStepProjectionSnapshot scales EVERY non-zero decision by 1.5.
    const calibrated = buildScenario(3, 1.5)
    expect(calibrated.runtimeMeterDecision.status).toBe('admitted')
    expect(calibrated.runtimeMeterDecision.tokens).toBeGreaterThan(0)
    expect(calibrated.meterDelta).toBe(
      scaleCalibratedTokenCount(calibrated.runtimeMeterDecision.tokens, 1.5)
    )

    const bySource = (decisions: typeof calibrated.snapshot.decisions, source: string) =>
      decisions.find((decision) => decision.source === source)

    expect(bySource(calibrated.snapshot.decisions, 'root_guidance')?.tokens).toBe(
      scaleCalibratedTokenCount(40, 1.5)
    )
    expect(bySource(calibrated.snapshot.decisions, 'project_references')?.tokens).toBe(
      scaleCalibratedTokenCount(12, 1.5)
    )
    expect(bySource(calibrated.snapshot.decisions, 'skill_catalog')?.tokens).toBe(
      scaleCalibratedTokenCount(calibrated.catalog.cost, 1.5)
    )
    expect(bySource(calibrated.snapshot.decisions, 'runtime_meter')?.tokens).toBe(
      scaleCalibratedTokenCount(calibrated.runtimeMeterDecision.tokens, 1.5)
    )
    expect(bySource(calibrated.snapshot.decisions, 'mcp_server_map')?.tokens).toBe(0)
    expect(bySource(calibrated.snapshot.decisions, 'session_constraints')?.tokens).toBe(0)

    // Uncalibrated (samples === 0): decisions stay raw even if factor !== 1.
    const uncalibrated = buildScenario(0, 1.5)
    expect(bySource(uncalibrated.snapshot.decisions, 'root_guidance')?.tokens).toBe(40)
    expect(bySource(uncalibrated.snapshot.decisions, 'runtime_meter')?.tokens).toBe(
      uncalibrated.runtimeMeterDecision.tokens
    )
    expect(bySource(calibrated.snapshot.decisions, 'recalled_memory')?.tokens).toBe(
      scaleCalibratedTokenCount(
        bySource(uncalibrated.snapshot.decisions, 'recalled_memory')!.tokens,
        1.5
      )
    )
  })
})
