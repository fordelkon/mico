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
  type AgentStreamChunk,
  type AggregatedUsage,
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

class StepLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StepLimitError'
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
  readonly step: number
  readonly toolsAllowed: boolean
  readonly lastStep?: AgentStep
}

interface AfterStepContext extends LoopProgress {
  readonly history: readonly ChatProviderMessage[]
  readonly usage?: ProviderUsage
  readonly pendingContinuation?: string
}

type AfterStepDecision =
  | { readonly action: 'stop' }
  | {
      readonly action: 'continue'
      /** Withdraw tool access for the rest of this loop, including unsolicited provider calls. */
      readonly disableTools?: boolean
      /** Optional user-role guidance appended to history. */
      readonly continuationPrompt?: string
    }
  | {
      /** Withdraw tools and authorize at most ONE final synthesis step even if `maxSteps` is reached. */
      readonly action: 'wrap_up'
      /** Non-blank user-role wrap-up guidance appended to history. */
      readonly continuationPrompt: string
    }

interface SteeringSnapshot {
  texts: readonly string[]
  apply(): void
  readonly disableTools?: boolean
}

interface ModelLoopInput {
  provider: ChatProvider
  messages: readonly ChatProviderMessage[]
  /** Optional batch executor port for tool dispatch. */
  registry?: ToolExecutionPort
  thinkingEffort?: ThinkingSelection
  signal?: AbortSignal
  emit?: (chunk: AgentStreamChunk) => void
  onEvent?: (event: AgentEvent) => void
  journal?: ExecutionJournal
  /** Snapshot updates after the preceding step settles. Commit after request admission, once per logical step. */
  getSteering?: () => SteeringSnapshot | undefined
  /** Prepare the model request for each logical step (Step 1..N). May be synchronous or asynchronous. */
  prepareStep?: (
    history: readonly ChatProviderMessage[],
    toolsAllowed: boolean,
    context: ModelLoopPrepareStepContext
  ) => Promise<PreparedStepInput> | PreparedStepInput
  onAfterStep?: (
    step: AgentStep,
    context: AfterStepContext,
    pauseTimer: (reason: string) => () => void
  ) => Promise<AfterStepDecision | void> | AfterStepDecision | void
  /** Configure or disable the repeated-tool-failure loop breaker. */
  failureGuard?: false | FailureGuardOptions
  maxSteps?: number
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
  pendingContinuation: string | undefined
): AfterStepContext {
  let context: AfterStepContext = { ...base, history }
  if (usage !== undefined) context = { ...context, usage }
  if (pendingContinuation !== undefined) context = { ...context, pendingContinuation }
  return context
}

function resolvePostStepContinuations({
  truncatedText,
  failurePrompt,
  afterDecision
}: {
  truncatedText: boolean
  failurePrompt: string | undefined
  afterDecision: AfterStepDecision | void
}): string[] {
  const wrapUpPrompt =
    afterDecision?.action === 'wrap_up' ? afterDecision.continuationPrompt.trim() : ''
  if (truncatedText) {
    return [wrapUpPrompt.length > 0 ? wrapUpPrompt : OUTPUT_TOKEN_RECOVERY_MESSAGE]
  }
  if (afterDecision?.action === 'wrap_up' && wrapUpPrompt.length > 0) {
    return [wrapUpPrompt]
  }
  const continuations: string[] = []
  if (failurePrompt) continuations.push(failurePrompt)
  if (afterDecision?.action === 'continue') {
    const injected = afterDecision.continuationPrompt?.trim()
    if (injected) continuations.push(injected)
  }
  return continuations
}

function noopEmit(): void {}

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
  emit = noopEmit,
  onEvent,
  journal,
  getSteering,
  prepareStep = (history) => ({ messages: [...history] }),
  onAfterStep,
  failureGuard,
  maxSteps,
  maxAttempts = 5,
  retryDelayMs = 1_000,
  maxRetryAfterMs,
  stepStallTimeoutMs,
  telemetry
}: ModelLoopInput): Promise<AgentRunResult> {
  if (maxSteps !== undefined && (!Number.isInteger(maxSteps) || maxSteps < 1)) {
    throw new RangeError('maxSteps must be a positive integer.')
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
  let toolsWithdrawn = false
  let stepLimitWrapUp: 'unused' | 'authorized' | 'used' = 'unused'
  let outputTokenRecoveries = 0
  let responseCount = 0
  let currentStepNumber = 0
  let toolCallsCount = 0
  let finished = false
  let lastStep: AgentStep | undefined

  // The step can suggest recovery before a stop or cancellation vetoes it.
  // Only continuations actually appended to history belong in the journal.
  const appendContinuation = (index: number, text: string): void => {
    journal?.recordContinuationPrompt?.({ index, text })
    history = [...history, { role: 'user', parts: [{ type: 'text', text }] }]
    onEvent?.({ type: 'continuation_injected', step: index, text })
  }

  const finish = (stopReason: AgentStopReason): AgentRunResult => {
    onEvent?.({
      type: 'agent_end',
      steps: responseCount,
      messages: [...history],
      usage: totalUsage
    })
    return {
      text: extractAssistantText(lastStep),
      messages: [...history],
      steps,
      toolTraces,
      usage: { ...totalUsage },
      stopReason
    }
  }

  const turnSpanId = telemetry ? createTelemetryId('turn') : undefined
  const turnStartedAtMs = telemetryNowMs()
  let activePauseCount = 0
  let pauseStartedAtMs: number | undefined
  let activePauseReason: string | undefined
  let accumulatedPausedMs = 0

  const getRawPausedMs = (now: number): number =>
    accumulatedPausedMs + (pauseStartedAtMs !== undefined ? Math.max(0, now - pauseStartedAtMs) : 0)
  const getPausedMs = (now: number = telemetryNowMs()): number =>
    Math.max(0, Math.round(getRawPausedMs(now)))
  // Snapshot at each hook. Work done by an async hook counts towards the next check.
  const stepProgress = (): LoopProgress => {
    const now = telemetryNowMs()
    const base: LoopProgress = {
      elapsedMs: Math.max(0, Math.round(now - turnStartedAtMs - getRawPausedMs(now))),
      pausedMs: getPausedMs(now),
      totalUsage: { ...totalUsage },
      toolCallsCount
    }
    return maxSteps === undefined
      ? base
      : { ...base, maxSteps, remainingSteps: Math.max(0, maxSteps - responseCount) }
  }

  const pauseTimer = (reason: string): (() => void) => {
    let resumed = false
    activePauseCount += 1
    if (activePauseCount === 1) {
      pauseStartedAtMs = telemetryNowMs()
      activePauseReason = reason
      onEvent?.({ type: 'loop_paused', step: currentStepNumber, reason })
    }
    return () => {
      if (resumed) return
      resumed = true
      if (activePauseCount <= 0) return
      activePauseCount -= 1
      if (activePauseCount === 0) {
        const now = telemetryNowMs()
        const intervalMs = pauseStartedAtMs !== undefined ? Math.max(0, now - pauseStartedAtMs) : 0
        accumulatedPausedMs += intervalMs
        const resumedReason = activePauseReason ?? reason
        pauseStartedAtMs = undefined
        activePauseReason = undefined
        onEvent?.({
          type: 'loop_resumed',
          step: currentStepNumber,
          reason: resumedReason,
          pausedMs: Math.max(0, Math.round(intervalMs))
        })
      }
    }
  }
  let turnStatus: TelemetrySpanStatus = 'ok'
  let turnErrorKind: TelemetrySpanEnd['errorKind']
  if (telemetry && turnSpanId !== undefined) {
    const startSpan: TelemetrySpanStart = {
      traceId: telemetry.traceId,
      spanId: turnSpanId,
      kind: 'turn',
      name: 'model_loop',
      startedAtMs: turnStartedAtMs
    }
    if (telemetry.parentSpanId !== undefined) startSpan.parentSpanId = telemetry.parentSpanId
    emitSpanStart(telemetry, startSpan)
  }
  const turnTelemetry =
    telemetry && turnSpanId !== undefined
      ? createChildTelemetryContext(telemetry, turnSpanId)
      : undefined

  onEvent?.({ type: 'agent_start' })

  try {
    for (;;) {
      signal.throwIfAborted()
      let steering: SteeringSnapshot | undefined
      if (finished) {
        steering = responseCount > 0 ? getSteering?.() : undefined
        if (!steering?.texts.length) {
          return finish('completed')
        }
        finished = false
      }
      if (maxSteps !== undefined && responseCount >= maxSteps) {
        if (stepLimitWrapUp === 'authorized') {
          stepLimitWrapUp = 'used'
        } else {
          throw new StepLimitError(
            `The agent reached its step limit (${maxSteps} steps). Review progress and continue if more work is needed.`
          )
        }
      }
      if (!steering && responseCount > 0) {
        steering = getSteering?.()
      }
      if (steering?.disableTools === true) {
        toolsWithdrawn = true
      }
      const steeringMessages: ChatProviderMessage[] = steering?.texts.length
        ? steering.texts.map(
            (text): ChatProviderMessage => ({ role: 'user', parts: [{ type: 'text', text }] })
          )
        : []
      if (steeringMessages.length) history = [...history, ...steeringMessages]
      const stepNumber = responseCount + 1
      const toolsAllowed = !toolsWithdrawn && (failures?.toolsAllowed ?? true)
      currentStepNumber = stepNumber
      const prepareContext: ModelLoopPrepareStepContext =
        lastStep === undefined
          ? { ...stepProgress(), step: stepNumber, toolsAllowed }
          : { ...stepProgress(), step: stepNumber, toolsAllowed, lastStep }
      // Projection runs once per logical step; retries reuse this exact request.
      const preparedStep = await prepareStep(history, toolsAllowed, prepareContext)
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
        if (steering.texts.length) {
          onEvent?.({ type: 'steering_applied', step: stepNumber, texts: [...steering.texts] })
        }
      }
      onEvent?.({ type: 'step_start', step: stepNumber })
      const response = await readAssistantStream({
        provider,
        request,
        retry,
        stepNumber,
        emit,
        onEvent,
        telemetry: turnTelemetry
      })
      const { assistant, usage, finishReason } = response
      journal?.recordModelStep(
        usage === undefined
          ? { index: stepNumber, assistant }
          : { index: stepNumber, assistant, usage }
      )
      totalUsage = addProviderUsage(totalUsage, usage)

      const batch = prepareToolBatch(response, toolsAllowed, registry)
      responseCount = stepNumber
      const batchResult = batch
        ? await batch.execute({
            step: stepNumber,
            signal,
            journal,
            onEvent,
            emit,
            pauseTimer
          })
        : undefined
      const toolResults = batchResult?.results ?? []
      if (batchResult?.traces.length) toolTraces.push(...batchResult.traces)
      toolCallsCount += toolResults.length
      const step: AgentStep = { index: stepNumber, assistant, toolResults }
      steps.push(step)
      const truncatedText = !batch && finishReason === 'length'
      const prompt =
        batch && toolsAllowed && failures !== undefined
          ? failures.observe(batch.calls, toolResults)
          : undefined
      const pendingContinuation =
        truncatedText && outputTokenRecoveries < MAX_OUTPUT_TOKEN_RECOVERIES
          ? OUTPUT_TOKEN_RECOVERY_MESSAGE
          : prompt

      // Facts and history retain complete evidence. Only prepareStep budgets the next request.
      history = batch
        ? [...history, assistant, { role: 'tool', parts: toolResults }]
        : [...history, assistant]
      onEvent?.(buildStepEndEvent(step, usage))
      if (batch && !toolsAllowed)
        throw new ToolLoopError(
          toolsWithdrawn
            ? 'The model requested tools during a text-only continuation. No calls were executed.'
            : 'The model kept requesting tools after repeated tool failures. Review the failed calls and provide more details before continuing.'
        )
      const afterContext = buildAfterStepContext(
        stepProgress(),
        history,
        usage,
        pendingContinuation
      )
      const afterDecision = await onAfterStep?.(step, afterContext, pauseTimer)
      signal.throwIfAborted()
      lastStep = step
      if (afterDecision?.action === 'stop') {
        return finish('stopped_by_hook')
      }
      if (
        afterDecision?.action === 'wrap_up' ||
        (afterDecision?.action === 'continue' && afterDecision.disableTools)
      ) {
        toolsWithdrawn = true
      }
      if (truncatedText && outputTokenRecoveries >= MAX_OUTPUT_TOKEN_RECOVERIES) {
        throw new OutputTokenLimitError(
          'The model reached its output token limit twice. Lower thinking effort or increase the model output limit and try again.'
        )
      }
      const wrapUpPrompt =
        afterDecision?.action === 'wrap_up' ? afterDecision.continuationPrompt.trim() : ''
      const wantsContinue = Boolean(
        batch ||
          truncatedText ||
          afterDecision?.action === 'continue' ||
          afterDecision?.action === 'wrap_up'
      )
      if (wantsContinue && maxSteps !== undefined && responseCount >= maxSteps) {
        if (
          afterDecision?.action === 'wrap_up' &&
          stepLimitWrapUp === 'unused' &&
          wrapUpPrompt.length > 0
        ) {
          stepLimitWrapUp = 'authorized'
        } else {
          throw new StepLimitError(
            `The agent reached its step limit (${maxSteps} steps). Review progress and continue if more work is needed.`
          )
        }
      }
      for (const text of resolvePostStepContinuations({
        truncatedText,
        failurePrompt: prompt,
        afterDecision
      })) {
        appendContinuation(step.index, text)
      }
      if (truncatedText) {
        outputTokenRecoveries += 1
      }
      if (!wantsContinue) {
        if (!getSteering) {
          return finish('completed')
        }
        finished = true
      }
    }
  } catch (error) {
    if (signal.aborted) {
      turnStatus = 'aborted'
      turnErrorKind = 'aborted'
    } else {
      turnStatus = 'error'
      if (error instanceof StepLimitError) turnErrorKind = 'step_limit'
      else if (error instanceof ToolLoopError) turnErrorKind = 'tool_loop'
      else if (error instanceof OutputTokenLimitError) turnErrorKind = 'output_limit'
      else if (error instanceof ProviderError) turnErrorKind = 'provider'
      else turnErrorKind = 'execution'
    }
    throw error
  } finally {
    if (telemetry && turnSpanId !== undefined) {
      const finishedAtMs = telemetryNowMs()
      const totalPausedMs = getPausedMs(finishedAtMs)
      const endSpan: TelemetrySpanEnd = {
        traceId: telemetry.traceId,
        spanId: turnSpanId,
        kind: 'turn',
        name: 'model_loop',
        startedAtMs: turnStartedAtMs,
        finishedAtMs,
        durationMs: Math.max(0, Math.round(finishedAtMs - turnStartedAtMs)),
        status: turnStatus,
        step: responseCount
      }
      if (totalPausedMs > 0) endSpan.pausedMs = totalPausedMs
      if (telemetry.parentSpanId !== undefined) endSpan.parentSpanId = telemetry.parentSpanId
      if (turnErrorKind !== undefined) endSpan.errorKind = turnErrorKind
      emitSpanEnd(telemetry, endSpan)
    }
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
  SteeringSnapshot
}
