import type { AgentStep, Continuation } from '@mico/agent-core'
import type { ChatProviderMessage, ChatProviderToolResultPart } from '@mico/ai-providers'
import { describe, expect, it, vi } from 'vitest'
import { toProviderCheckpointContext } from '../../context/provider-messages'
import type { AfterModelStepHookResult } from '../../extensions/types'
import type { TurnExecutionHooks } from './executor'
import { ResponseValidationError } from './failure'
import { resolveTurnLoopSettings, type TurnLoopDefaults } from './loop-settings'
import {
  createMidTurnCompactionController,
  type MidTurnCompactionInput
} from './mid-turn-compaction'
import type { TurnPolicy } from './policy'
import { createResponseFormatValidator } from './response-validation'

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

  const compact = vi.fn<NonNullable<MidTurnCompactionInput['compactor']>['compact']>(async () => ({
    status: 'cancelled'
  }))
  const input: MidTurnCompactionInput = {
    sessionId: 'session-1',
    runId: 'run-1',
    disabled: false,
    hasExtensions: false,
    effectiveThinkingEffort: 'medium',
    compactor: {
      compact,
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
        deps: makeCompactionDeps({
          compactor: {
            compact: vi.fn<NonNullable<MidTurnCompactionInput['compactor']>['compact']>(
              async () => ({ status: 'cancelled' })
            )
          }
        }),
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
