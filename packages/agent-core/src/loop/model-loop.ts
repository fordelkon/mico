import type {
  ChatProviderMessage,
  ChatProviderStreamInput,
  ProviderUsage
} from '@mico/ai-providers'
import { OutputTokenLimitError, StepLimitError, ToolLoopError } from '../contracts/errors'
import type {
  AgentEvent,
  AgentRunResult,
  AgentStep,
  AgentStopReason,
  Continuation
} from '../contracts/events'
import type { ToolExecutionTrace } from '../contracts/tools'
import { RepeatedToolFailures } from '../guards/repeated-tool-failures'
import { ModelStepRetry } from '../retry/model-step-retry'
import { emitRetry, startTurnSpan, telemetryNowMs } from '../telemetry/spans'
import { resolveAbortSignal } from '../timing/abort'
import { createTurnClock } from '../timing/turn-clock'
import { addProviderUsage, emptyAggregatedUsage } from '../usage/provider-usage'
import { readAssistantStream } from './assistant-stream'
import { prepareToolBatch } from './tool-batch'
import type {
  AfterStepContext,
  AfterStepDecision,
  LoopProgress,
  ModelLoopInput,
  ModelLoopPrepareStepContext
} from './types'

const MAX_OUTPUT_TOKEN_RECOVERIES = 1
const OUTPUT_TOKEN_RECOVERY_MESSAGE =
  'Output token limit hit. Resume directly from where you stopped. Do not apologize or recap.'

function buildStepEndEvent(step: AgentStep, usage: ProviderUsage | undefined): AgentEvent {
  return usage === undefined ? { type: 'step_end', step } : { type: 'step_end', step, usage }
}

function buildAfterStepContext(
  base: LoopProgress,
  history: readonly ChatProviderMessage[],
  usage: ProviderUsage | undefined,
  pendingContinuations: readonly Continuation[]
): AfterStepContext {
  const context: AfterStepContext = {
    ...base,
    history,
    pendingContinuations: [...pendingContinuations]
  }
  return usage === undefined ? context : { ...context, usage }
}

function mergeContinuations(
  loopContinuations: readonly Continuation[],
  decision: AfterStepDecision | void
): Continuation[] {
  if (decision?.action === 'wrap_up') {
    return [{ source: 'wrap_up', text: decision.continuationPrompt.trim() }]
  }
  const merged = [...loopContinuations]
  if (decision?.action === 'continue') {
    const text = decision.continuationPrompt?.trim()
    if (text) merged.push({ source: 'hook', text })
  }
  return merged
}

function extractAssistantText(step: AgentStep | undefined): string {
  if (!step) return ''
  return step.assistant.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

async function runModelLoop({
  provider,
  messages,
  registry,
  thinkingEffort = 'none',
  signal = resolveAbortSignal(),
  onEvent,
  journal,
  getSteering,
  prepareStep = ({ history }) => ({ messages: [...history] }),
  onAfterStep,
  failureGuard,
  maxSteps,
  maxDurationMs,
  maxAttempts = 5,
  retryDelayMs = 1_000,
  maxRetryAfterMs,
  stepStallTimeoutMs,
  telemetry
}: ModelLoopInput): Promise<AgentRunResult> {
  if (maxSteps !== undefined && (!Number.isInteger(maxSteps) || maxSteps < 1)) {
    throw new RangeError('maxSteps must be a positive integer.')
  }
  if (maxDurationMs !== undefined && (!Number.isFinite(maxDurationMs) || maxDurationMs <= 0)) {
    throw new RangeError('maxDurationMs must be a positive finite number.')
  }
  signal.throwIfAborted()
  let history: ChatProviderMessage[] = [...messages]
  const steps: AgentStep[] = []
  const toolTraces: ToolExecutionTrace[] = []
  let totalUsage = emptyAggregatedUsage()

  const retry = new ModelStepRetry({
    maxAttempts,
    retryDelayMs,
    maxRetryAfterMs,
    stepStallTimeoutMs,
    onRetry: (event) => {
      emitRetry(telemetry, event)
      onEvent?.({ type: 'retry', ...event })
    }
  })
  const failures = failureGuard === false ? undefined : new RepeatedToolFailures(failureGuard)
  let wrapUp: { readonly allowStepOverrun: boolean } | undefined
  let outputTokenRecoveries = 0
  let completedSteps = 0
  let idle = false

  // The step can suggest recovery before a stop or cancellation vetoes it.
  // Only continuations actually appended to history belong in the journal.
  const appendContinuation = (index: number, continuation: Continuation): void => {
    journal?.recordContinuationPrompt?.({
      index,
      text: continuation.text,
      source: continuation.source
    })
    history = [...history, { role: 'user', parts: [{ type: 'text', text: continuation.text }] }]
    onEvent?.({
      type: 'continuation_injected',
      step: index,
      text: continuation.text,
      source: continuation.source
    })
  }

  const finish = (stopReason: AgentStopReason): AgentRunResult => {
    onEvent?.({
      type: 'agent_end',
      steps: completedSteps,
      messages: [...history],
      usage: totalUsage
    })
    return {
      text: extractAssistantText(steps.at(-1)),
      messages: [...history],
      steps,
      toolTraces,
      usage: { ...totalUsage },
      stopReason
    }
  }

  const clock = createTurnClock({
    nowMs: telemetryNowMs,
    onPause: (step, reason) => onEvent?.({ type: 'loop_paused', step, reason }),
    onResume: (step, reason, pausedMs) =>
      onEvent?.({ type: 'loop_resumed', step, reason, pausedMs })
  })
  const turnSpan = startTurnSpan(telemetry, clock.startedAtMs, (now) => clock.pausedMs(now))

  const assertBudget = (allowOverrun: boolean): void => {
    if (maxSteps !== undefined && completedSteps >= maxSteps && !allowOverrun) {
      throw new StepLimitError(
        `The agent reached its step limit (${maxSteps} steps). Review progress and continue if more work is needed.`,
        'steps'
      )
    }
    if (maxDurationMs !== undefined && clock.elapsedMs() >= maxDurationMs) {
      throw new StepLimitError(
        `The agent reached its time limit (${maxDurationMs}ms). Review progress and continue if more work is needed.`,
        'time'
      )
    }
  }

  // Snapshot at each hook. Work done by an async hook counts towards the next check.
  const stepProgress = (): LoopProgress => {
    const now = telemetryNowMs()
    const base: LoopProgress = {
      elapsedMs: clock.elapsedMs(now),
      pausedMs: clock.pausedMs(now),
      totalUsage: { ...totalUsage },
      toolCallsCount: steps.reduce((sum, step) => sum + step.toolResults.length, 0)
    }
    return maxSteps === undefined
      ? base
      : { ...base, maxSteps, remainingSteps: Math.max(0, maxSteps - completedSteps) }
  }

  onEvent?.({ type: 'agent_start' })

  try {
    for (;;) {
      signal.throwIfAborted()
      const rawSteering = completedSteps > 0 ? getSteering?.() : undefined
      const steering = rawSteering?.texts.length
        ? { texts: [...rawSteering.texts], apply: () => rawSteering.apply() }
        : undefined
      if (idle) {
        if (!steering) return finish('completed')
        idle = false
      }
      assertBudget(wrapUp?.allowStepOverrun ?? false)
      if (steering) {
        history = [
          ...history,
          ...steering.texts.map(
            (text): ChatProviderMessage => ({ role: 'user', parts: [{ type: 'text', text }] })
          )
        ]
      }
      const stepNumber = completedSteps + 1
      const pauseTimer = clock.pauseTimerFor(stepNumber)
      const toolsAllowed = wrapUp === undefined
      const previousStep = steps.at(-1)
      const prepareContext: ModelLoopPrepareStepContext =
        previousStep === undefined
          ? { ...stepProgress(), history, step: stepNumber, toolsAllowed }
          : { ...stepProgress(), history, step: stepNumber, toolsAllowed, lastStep: previousStep }
      // Projection runs once per logical step; retries reuse this exact request.
      const preparedStep = await prepareStep(prepareContext)
      signal.throwIfAborted()
      const { replaceHistory, ...providerStep } = preparedStep
      if (replaceHistory) history = [...replaceHistory]
      const request: ChatProviderStreamInput = {
        ...providerStep,
        thinkingEffort: providerStep.thinkingEffort ?? thinkingEffort,
        signal
      }
      if (!toolsAllowed) {
        if (Boolean(request.tools?.length) && request.cacheRetention !== 'none') {
          request.toolChoice = 'none'
        } else {
          request.tools = undefined
          if (request.toolChoice !== undefined) request.toolChoice = undefined
        }
      }
      signal.throwIfAborted()
      if (steering) {
        steering.apply()
        onEvent?.({ type: 'steering_applied', step: stepNumber, texts: steering.texts })
      }
      onEvent?.({ type: 'step_start', step: stepNumber })
      const response = await readAssistantStream({
        provider,
        request,
        retry,
        stepNumber,
        onEvent,
        telemetry: turnSpan.childContext
      })
      const { assistant, usage, finishReason } = response
      journal?.recordModelStep(
        usage === undefined
          ? { index: stepNumber, assistant }
          : { index: stepNumber, assistant, usage }
      )
      totalUsage = addProviderUsage(totalUsage, usage)

      const batch = prepareToolBatch(response, toolsAllowed, registry)
      // Count the accepted model step before tool execution so failures still report it in the turn span.
      completedSteps = stepNumber
      const batchResult = batch
        ? await batch.execute({
            step: stepNumber,
            signal,
            journal,
            onEvent,
            pauseTimer
          })
        : undefined
      const toolResults = batchResult?.results ?? []
      if (batchResult?.traces.length) toolTraces.push(...batchResult.traces)
      const step: AgentStep = { index: stepNumber, assistant, toolResults }
      steps.push(step)

      // Facts and history retain complete evidence. Only prepareStep budgets the next request.
      history = batch
        ? [...history, assistant, { role: 'tool', parts: toolResults }]
        : [...history, assistant]
      onEvent?.(buildStepEndEvent(step, usage))
      if (batch && !toolsAllowed) {
        throw new ToolLoopError(
          'The model requested tools after tool access was withdrawn for wrap-up. No calls were executed.'
        )
      }
      if (wrapUp) {
        // Wrap-up is strictly a single tool-free synthesis step: even if truncated
        // (`finishReason === 'length'`), do not schedule output recovery or exceed `maxSteps + 1`.
        const afterContext = buildAfterStepContext(stepProgress(), history, usage, [])
        await onAfterStep?.(step, afterContext, pauseTimer)
        signal.throwIfAborted()
        return finish('wrapped_up')
      }
      const truncatedText = !batch && finishReason === 'length'
      const failureObservation =
        batch && failures !== undefined ? failures.observe(batch.calls, toolResults) : undefined
      const loopContinuations: Continuation[] =
        truncatedText && outputTokenRecoveries < MAX_OUTPUT_TOKEN_RECOVERIES
          ? [{ source: 'output_recovery', text: OUTPUT_TOKEN_RECOVERY_MESSAGE }]
          : failureObservation && failureObservation.kind !== 'ok'
            ? [{ source: 'failure_guard', text: failureObservation.prompt }]
            : []
      const afterContext = buildAfterStepContext(stepProgress(), history, usage, loopContinuations)
      const afterDecision = await onAfterStep?.(step, afterContext, pauseTimer)
      signal.throwIfAborted()
      if (afterDecision?.action === 'stop') {
        return finish('stopped_by_hook')
      }
      if (
        afterDecision?.action === 'wrap_up' &&
        afterDecision.continuationPrompt.trim().length === 0
      ) {
        throw new RangeError('wrap_up requires a non-blank continuationPrompt.')
      }
      if (truncatedText && outputTokenRecoveries >= MAX_OUTPUT_TOKEN_RECOVERIES) {
        throw new OutputTokenLimitError(
          'The model reached its output token limit twice. Lower thinking effort or increase the model output limit and try again.'
        )
      }
      const isWrapUp = afterDecision?.action === 'wrap_up'
      const enteringWrapUp = isWrapUp || failureObservation?.kind === 'disable'
      const nextAllowOverrun = isWrapUp && Boolean(afterDecision.allowStepOverrun)
      const wantsContinue = Boolean(
        batch || truncatedText || afterDecision?.action === 'continue' || enteringWrapUp
      )
      if (wantsContinue) {
        assertBudget(nextAllowOverrun)
      }
      if (enteringWrapUp) {
        wrapUp = { allowStepOverrun: nextAllowOverrun }
      }
      for (const continuation of mergeContinuations(loopContinuations, afterDecision)) {
        appendContinuation(step.index, continuation)
      }
      if (truncatedText) {
        outputTokenRecoveries += 1
      }
      if (!wantsContinue) {
        if (!getSteering) return finish('completed')
        idle = true
      }
    }
  } catch (error) {
    turnSpan.recordError(error, signal.aborted)
    throw error
  } finally {
    turnSpan.end(completedSteps)
  }
}

export { runModelLoop }
