import type {
  ChatProvider,
  ChatProviderMessage,
  ChatProviderStreamInput,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'
import { ProviderError } from '@mico/ai-providers'
import {
  addProviderUsage,
  emptyAggregatedUsage,
  type AgentEvent,
  type AgentRunResult,
  type AgentStep,
  type AgentStopReason,
  type AggregatedUsage,
  type Continuation,
  type ExecutionJournal,
  type FailureGuardOptions,
  type ToolExecutionPort,
  type ToolExecutionTrace
} from '../execution/contracts'
import { ModelStepRetry } from '../execution/model-step-retry'
import {
  createChildTelemetryContext,
  createTelemetryId,
  emitSpanEnd,
  emitSpanStart,
  telemetryNowMs,
  type TelemetryContext,
  type TelemetrySpanEnd,
  type TelemetrySpanStart,
  type TelemetrySpanStatus
} from '../execution/telemetry'
import { readAssistantStream } from './assistant-stream'
import { RepeatedToolFailures, ToolLoopError } from './repeated-tool-failures'
import { prepareToolBatch } from './tool-batch'

const MAX_OUTPUT_TOKEN_RECOVERIES = 1
const OUTPUT_TOKEN_RECOVERY_MESSAGE =
  'Output token limit hit. Resume directly from where you stopped. Do not apologize or recap.'

class OutputTokenLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OutputTokenLimitError'
  }
}

type StepLimitKind = 'steps' | 'time'

class StepLimitError extends Error {
  readonly limit: StepLimitKind

  constructor(message: string, limit: StepLimitKind = 'steps') {
    super(message)
    this.name = 'StepLimitError'
    this.limit = limit
  }
}

type PreparedStepInput = Pick<
  ChatProviderStreamInput,
  | 'messages'
  | 'tools'
  | 'toolChoice'
  | 'cacheRetention'
  | 'sessionId'
  | 'maxTokens'
  | 'temperature'
  | 'collectPerformanceMetrics'
> & {
  thinkingEffort?: ThinkingSelection
  readonly replaceHistory?: readonly ChatProviderMessage[]
}

interface LoopProgress {
  readonly elapsedMs: number
  readonly pausedMs: number
  readonly totalUsage: AggregatedUsage
  readonly toolCallsCount: number
  readonly maxSteps?: number
  readonly remainingSteps?: number
}

interface ModelLoopPrepareStepContext extends LoopProgress {
  readonly history: readonly ChatProviderMessage[]
  readonly step: number
  readonly toolsAllowed: boolean
  readonly lastStep?: AgentStep
}

interface AfterStepContext extends LoopProgress {
  readonly history: readonly ChatProviderMessage[]
  readonly usage?: ProviderUsage
  readonly pendingContinuations: readonly Continuation[]
}

type AfterStepDecision =
  | { readonly action: 'stop' }
  | {
      readonly action: 'continue'
      /** Optional user-role guidance appended to history. */
      readonly continuationPrompt?: string
    }
  | {
      /** Withdraw tools and run one final synthesis step before closing with `wrapped_up`. */
      readonly action: 'wrap_up'
      /** Non-blank user-role wrap-up guidance appended to history. */
      readonly continuationPrompt: string
      /** Opt into one grace step beyond `maxSteps` for this final synthesis step (default `false`). Does not exempt `maxDurationMs`. */
      readonly allowStepOverrun?: boolean
    }

interface SteeringSnapshot {
  texts: readonly string[]
  apply(): void
}

interface ModelLoopInput {
  provider: ChatProvider
  messages: readonly ChatProviderMessage[]
  /** Optional batch executor port for tool dispatch. */
  registry?: ToolExecutionPort
  thinkingEffort?: ThinkingSelection
  signal?: AbortSignal
  onEvent?: (event: AgentEvent) => void
  journal?: ExecutionJournal
  /** Snapshot updates after the preceding step settles. Commit after request admission, once per logical step. */
  getSteering?: () => SteeringSnapshot | undefined
  /** Prepare the model request for each logical step (Step 1..N). May be synchronous or asynchronous. */
  prepareStep?: (
    context: ModelLoopPrepareStepContext
  ) => Promise<PreparedStepInput> | PreparedStepInput
  /**
   * Post-step hook invoked after each step settles. On a wrap-up step, it still runs as an
   * observer (throws and aborts propagate), while its return value is ignored and the loop
   * finishes with `stopReason: 'wrapped_up'`.
   */
  onAfterStep?: (
    step: AgentStep,
    context: AfterStepContext,
    pauseTimer: (reason: string) => () => void
  ) => Promise<AfterStepDecision | void> | AfterStepDecision | void
  /** Configure or disable the repeated-tool-failure loop breaker. */
  failureGuard?: false | FailureGuardOptions
  maxSteps?: number
  maxDurationMs?: number
  maxAttempts?: number
  retryDelayMs?: number
  maxRetryAfterMs?: number
  /** Optional per-attempt idle/stall watchdog in ms; resets on every received chunk. */
  stepStallTimeoutMs?: number
  telemetry?: TelemetryContext
}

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

interface TurnClock {
  readonly startedAtMs: number
  elapsedMs(now?: number): number
  pausedMs(now?: number): number
  pauseTimerFor(step: number): (reason: string) => () => void
}

function createTurnClock(onEvent?: (event: AgentEvent) => void): TurnClock {
  const startedAtMs = telemetryNowMs()
  let activePauseCount = 0
  let pauseStartedAtMs: number | undefined
  let activePauseReason: string | undefined
  let accumulatedPausedMs = 0

  const rawPausedMs = (now: number): number =>
    accumulatedPausedMs + (pauseStartedAtMs !== undefined ? Math.max(0, now - pauseStartedAtMs) : 0)
  const elapsedMs = (now: number = telemetryNowMs()): number =>
    Math.max(0, Math.round(now - startedAtMs - rawPausedMs(now)))
  const pausedMs = (now: number = telemetryNowMs()): number =>
    Math.max(0, Math.round(rawPausedMs(now)))

  const pauseTimerFor =
    (step: number) =>
    (reason: string): (() => void) => {
      let resumed = false
      activePauseCount += 1
      if (activePauseCount === 1) {
        pauseStartedAtMs = telemetryNowMs()
        activePauseReason = reason
        onEvent?.({ type: 'loop_paused', step, reason })
      }
      return () => {
        if (resumed) return
        resumed = true
        if (activePauseCount <= 0) return
        activePauseCount -= 1
        if (activePauseCount === 0) {
          const now = telemetryNowMs()
          const intervalMs =
            pauseStartedAtMs !== undefined ? Math.max(0, now - pauseStartedAtMs) : 0
          accumulatedPausedMs += intervalMs
          const resumedReason = activePauseReason ?? reason
          pauseStartedAtMs = undefined
          activePauseReason = undefined
          onEvent?.({
            type: 'loop_resumed',
            step,
            reason: resumedReason,
            pausedMs: Math.max(0, Math.round(intervalMs))
          })
        }
      }
    }

  return { startedAtMs, elapsedMs, pausedMs, pauseTimerFor }
}

interface TurnTelemetry {
  readonly childContext?: TelemetryContext
  recordError(error: Error | undefined, aborted: boolean): void
  end(completedSteps: number): void
}

function classifyTurnError(error: Error | undefined): TelemetrySpanEnd['errorKind'] {
  if (error instanceof StepLimitError) return 'step_limit'
  if (error instanceof ToolLoopError) return 'tool_loop'
  if (error instanceof OutputTokenLimitError) return 'output_limit'
  if (error instanceof ProviderError) return 'provider'
  return 'execution'
}

function createTurnTelemetry(
  telemetry: TelemetryContext | undefined,
  clock: TurnClock
): TurnTelemetry {
  if (!telemetry) {
    return { recordError() {}, end() {} }
  }
  const spanId = createTelemetryId('turn')
  const startSpan: TelemetrySpanStart = {
    traceId: telemetry.traceId,
    spanId,
    kind: 'turn',
    name: 'model_loop',
    startedAtMs: clock.startedAtMs
  }
  if (telemetry.parentSpanId !== undefined) startSpan.parentSpanId = telemetry.parentSpanId
  emitSpanStart(telemetry, startSpan)

  let status: TelemetrySpanStatus = 'ok'
  let errorKind: TelemetrySpanEnd['errorKind']
  return {
    childContext: createChildTelemetryContext(telemetry, spanId),
    recordError(error: Error | undefined, aborted: boolean): void {
      if (aborted) {
        status = 'aborted'
        errorKind = 'aborted'
      } else {
        status = 'error'
        errorKind = classifyTurnError(error)
      }
    },
    end(completedSteps: number): void {
      const finishedAtMs = telemetryNowMs()
      const totalPausedMs = clock.pausedMs(finishedAtMs)
      const endSpan: TelemetrySpanEnd = {
        traceId: telemetry.traceId,
        spanId,
        kind: 'turn',
        name: 'model_loop',
        startedAtMs: clock.startedAtMs,
        finishedAtMs,
        durationMs: Math.max(0, Math.round(finishedAtMs - clock.startedAtMs)),
        status,
        step: completedSteps
      }
      if (totalPausedMs > 0) endSpan.pausedMs = totalPausedMs
      if (telemetry.parentSpanId !== undefined) endSpan.parentSpanId = telemetry.parentSpanId
      if (errorKind !== undefined) endSpan.errorKind = errorKind
      emitSpanEnd(telemetry, endSpan)
    }
  }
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
  signal = new AbortController().signal,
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
      try {
        telemetry?.sink.onRetry?.(event)
      } catch {
        // Observers must never disrupt retries.
      }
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

  const clock = createTurnClock(onEvent)
  const turnTelemetry = createTurnTelemetry(telemetry, clock)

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
        telemetry: turnTelemetry.childContext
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
    turnTelemetry.recordError(error instanceof Error ? error : undefined, signal.aborted)
    throw error
  } finally {
    turnTelemetry.end(completedSteps)
  }
}

export { runModelLoop, OutputTokenLimitError, StepLimitError }
export type {
  AfterStepContext,
  AfterStepDecision,
  LoopProgress,
  ModelLoopInput,
  ModelLoopPrepareStepContext,
  PreparedStepInput,
  SteeringSnapshot,
  StepLimitKind
}
