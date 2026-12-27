import type {
  ChatProvider,
  ChatProviderMessage,
  ChatProviderStreamInput,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'
import { ProviderError } from '@mico/ai-providers'
import type { UIMessageChunk } from 'ai'
import {
  addProviderUsage,
  emptyAggregatedUsage,
  type AgentEvent,
  type AgentStep,
  type AggregatedUsage,
  type ExecutionJournal,
  type RetryEvent,
  type ToolExecutionPort,
  type ToolExecutionTrace
} from '../contracts'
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
} from '../telemetry'
import { readAssistantStream } from './assistant-stream'
import { ModelStepRetry } from './model-step-retry'
import { RepeatedToolFailures, ToolLoopError } from './repeated-tool-failures'
import { prepareToolBatch } from './tool-batch'

const MAX_OUTPUT_TOKEN_RECOVERIES = 1
const OUTPUT_TOKEN_RECOVERY_MESSAGE =
  'Output token limit hit. Resume directly from where you stopped. Do not apologize or recap.'

class OutputTokenLimitError extends Error {}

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
}

interface ModelLoopPrepareStepContext {
  readonly step: number
  readonly toolsAllowed: boolean
  readonly maxSteps?: number
  readonly remainingSteps?: number
  readonly elapsedMs?: number
  readonly pausedMs?: number
  readonly totalUsage?: AggregatedUsage
  readonly toolCallsCount?: number
}

interface NextStepContext {
  step: number
  history: readonly ChatProviderMessage[]
  lastStep: AgentStep
  toolsAllowed: boolean
  maxSteps?: number
  remainingSteps?: number
  elapsedMs?: number
  readonly pausedMs: number
  readonly totalUsage: AggregatedUsage
  readonly toolCallsCount: number
}

interface AfterStepContext {
  history: readonly ChatProviderMessage[]
  usage?: ProviderUsage
  maxSteps?: number
  remainingSteps?: number
  elapsedMs?: number
  readonly pausedMs: number
  readonly totalUsage: AggregatedUsage
  readonly toolCallsCount: number
}

interface StepLimitContext {
  readonly step: number
  readonly maxSteps: number
  readonly elapsedMs: number
  readonly pausedMs: number
  readonly totalUsage: AggregatedUsage
  readonly toolCallsCount: number
  readonly messages: readonly ChatProviderMessage[]
}

type StepLimitDecision = { action: 'wrap_up'; prompt: string } | { action: 'throw' }

interface AfterStepDecision {
  action: 'continue' | 'stop'
  /** Withdraw tool access for the rest of this loop, including unsolicited provider calls. */
  disableTools?: boolean
  /** Optional user-role guidance appended to history when `action === 'continue'`. */
  continuationPrompt?: string
}

interface SteeringSnapshot {
  texts: readonly string[]
  apply(): void
  readonly disableTools?: boolean
}

interface ModelLoopInput {
  provider: ChatProvider
  messages: readonly ChatProviderMessage[]
  registry?: ToolExecutionPort
  thinkingEffort: ThinkingSelection
  signal: AbortSignal
  emit?: (chunk: UIMessageChunk) => void
  onStep?: (step: AgentStep) => void
  onToolResult?: (trace: ToolExecutionTrace) => void
  onEvent?: (event: AgentEvent) => void
  journal?: ExecutionJournal
  /** Snapshot updates after the preceding step settles. Commit after request admission, once per logical step. */
  getSteering?: () => SteeringSnapshot | undefined
  prepareStep?: (
    history: readonly ChatProviderMessage[],
    toolsAllowed: boolean,
    context: ModelLoopPrepareStepContext
  ) => PreparedStepInput
  prepareNextStep?: (
    context: NextStepContext
  ) => Promise<ChatProviderMessage[] | void> | ChatProviderMessage[] | void
  onAfterStep?: (
    step: AgentStep,
    context: AfterStepContext,
    pauseTimer: (reason: string) => () => void
  ) => Promise<AfterStepDecision | void> | AfterStepDecision | void
  onStepLimit?: (
    context: StepLimitContext
  ) => Promise<StepLimitDecision | void> | StepLimitDecision | void
  maxSteps?: number
  maxAttempts?: number
  retryDelayMs?: number
  maxRetryAfterMs?: number
  /** Optional per-attempt idle/stall watchdog in ms; resets on every received chunk. */
  stepStallTimeoutMs?: number
  onRetry?: (event: RetryEvent) => void
  telemetry?: TelemetryContext
}

function buildStepEndEvent(step: AgentStep, usage: ProviderUsage | undefined): AgentEvent {
  return usage === undefined ? { type: 'step_end', step } : { type: 'step_end', step, usage }
}

function buildAfterStepContext(
  history: readonly ChatProviderMessage[],
  usage: ProviderUsage | undefined,
  maxSteps: number | undefined,
  completedSteps: number,
  elapsedMs: number,
  pausedMs: number,
  totalUsage: AggregatedUsage,
  toolCallsCount: number
): AfterStepContext {
  const context: AfterStepContext = {
    history,
    elapsedMs,
    pausedMs,
    totalUsage: { ...totalUsage },
    toolCallsCount
  }
  if (usage !== undefined) context.usage = usage
  if (maxSteps !== undefined) {
    context.maxSteps = maxSteps
    context.remainingSteps = Math.max(0, maxSteps - completedSteps)
  }
  return context
}

function noopEmit(): void {}

async function runModelLoop({
  provider,
  messages,
  registry,
  thinkingEffort,
  signal,
  emit = noopEmit,
  onStep,
  onToolResult,
  onEvent,
  journal,
  getSteering,
  prepareStep = (history) => ({ messages: [...history] }),
  prepareNextStep,
  onAfterStep,
  onStepLimit,
  maxSteps,
  maxAttempts = 5,
  retryDelayMs = 1_000,
  maxRetryAfterMs,
  stepStallTimeoutMs,
  onRetry,
  telemetry
}: ModelLoopInput): Promise<void> {
  if (maxSteps !== undefined && (!Number.isInteger(maxSteps) || maxSteps < 1)) {
    throw new RangeError('maxSteps must be a positive integer.')
  }
  signal.throwIfAborted()
  let history: ChatProviderMessage[] = [...messages]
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
      onRetry?.(event)
      onEvent?.({ type: 'retry', ...event })
    }
  })
  const failures = new RepeatedToolFailures()
  let toolsWithdrawn = false
  let stepLimitWrapUpUsed = false
  let outputTokenRecoveries = 0
  let responseCount = 0
  let currentStepNumber = 0
  let toolCallsCount = 0
  let finished = false
  let lastStep: AgentStep | undefined

  const emitAgentEnd = (): void => {
    onEvent?.({
      type: 'agent_end',
      steps: responseCount,
      messages: [...history],
      usage: totalUsage
    })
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
  const getElapsedMs = (now: number = telemetryNowMs()): number =>
    Math.max(0, Math.round(now - turnStartedAtMs - getRawPausedMs(now)))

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
          emitAgentEnd()
          return
        }
        finished = false
      }
      if (maxSteps !== undefined && responseCount >= maxSteps) {
        if (!stepLimitWrapUpUsed && onStepLimit !== undefined) {
          const limitNow = telemetryNowMs()
          const decision = await onStepLimit({
            step: responseCount,
            maxSteps,
            elapsedMs: getElapsedMs(limitNow),
            pausedMs: getPausedMs(limitNow),
            totalUsage: { ...totalUsage },
            toolCallsCount,
            messages: [...history]
          })
          signal.throwIfAborted()
          const wrapUpPrompt = decision?.action === 'wrap_up' ? decision.prompt.trim() : ''
          if (wrapUpPrompt.length > 0) {
            stepLimitWrapUpUsed = true
            toolsWithdrawn = true
            journal?.recordContinuationPrompt?.({ index: responseCount, text: wrapUpPrompt })
            history = [...history, { role: 'user', parts: [{ type: 'text', text: wrapUpPrompt }] }]
            onEvent?.({ type: 'continuation_injected', step: responseCount, text: wrapUpPrompt })
          } else {
            throw new StepLimitError(
              `The agent reached its step limit (${maxSteps} steps). Review progress and continue if more work is needed.`
            )
          }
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
      const stepHistory = steeringMessages.length > 0 ? [...history, ...steeringMessages] : history
      const toolsAllowed = !toolsWithdrawn && failures.toolsAllowed
      if (lastStep !== undefined && prepareNextStep !== undefined) {
        const nextNow = telemetryNowMs()
        const nextStepContext: NextStepContext = {
          step: responseCount + 1,
          history: stepHistory,
          lastStep,
          toolsAllowed,
          elapsedMs: getElapsedMs(nextNow),
          pausedMs: getPausedMs(nextNow),
          totalUsage: { ...totalUsage },
          toolCallsCount
        }
        if (maxSteps !== undefined) {
          nextStepContext.maxSteps = maxSteps
          nextStepContext.remainingSteps = Math.max(0, maxSteps - responseCount)
        }
        const nextHistory = await prepareNextStep(nextStepContext)
        signal.throwIfAborted()
        if (nextHistory) history = [...nextHistory]
        else if (steeringMessages.length > 0) history = stepHistory
      } else if (steeringMessages.length > 0) {
        history = stepHistory
      }
      const stepNumber = responseCount + 1
      currentStepNumber = stepNumber
      const prepareNow = telemetryNowMs()
      const prepareContext: ModelLoopPrepareStepContext =
        maxSteps !== undefined
          ? {
              step: stepNumber,
              toolsAllowed,
              maxSteps,
              remainingSteps: Math.max(0, maxSteps - responseCount),
              elapsedMs: getElapsedMs(prepareNow),
              pausedMs: getPausedMs(prepareNow),
              totalUsage: { ...totalUsage },
              toolCallsCount
            }
          : {
              step: stepNumber,
              toolsAllowed,
              elapsedMs: getElapsedMs(prepareNow),
              pausedMs: getPausedMs(prepareNow),
              totalUsage: { ...totalUsage },
              toolCallsCount
            }
      // Projection runs once per logical step; retries reuse this exact request.
      const preparedStep = prepareStep(history, toolsAllowed, prepareContext)
      const request: ChatProviderStreamInput = {
        ...preparedStep,
        thinkingEffort: preparedStep.thinkingEffort ?? thinkingEffort,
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
      const toolResults = batch
        ? await batch.execute({
            step: stepNumber,
            signal,
            journal,
            onToolResult,
            onEvent,
            emit,
            pauseTimer
          })
        : []
      toolCallsCount += toolResults.length
      const step: AgentStep = { index: stepNumber, assistant, toolResults }
      const truncatedText = !batch && finishReason === 'length'
      const prompt = batch && toolsAllowed ? failures.observe(batch.calls, toolResults) : undefined
      if (truncatedText && outputTokenRecoveries < MAX_OUTPUT_TOKEN_RECOVERIES) {
        step.continuationPrompt = OUTPUT_TOKEN_RECOVERY_MESSAGE
      } else if (prompt) {
        step.continuationPrompt = prompt
      }

      // Facts and history retain complete evidence. Only prepareStep budgets the next request.
      history = batch
        ? [...history, assistant, { role: 'tool', parts: toolResults }]
        : [...history, assistant]
      onStep?.(step)
      onEvent?.(buildStepEndEvent(step, usage))
      if (batch && !toolsAllowed)
        throw new ToolLoopError(
          toolsWithdrawn
            ? 'The model requested tools during a text-only continuation. No calls were executed.'
            : 'The model kept requesting tools after repeated tool failures. Review the failed calls and provide more details before continuing.'
        )
      const afterNow = telemetryNowMs()
      const afterDecision = await onAfterStep?.(
        step,
        buildAfterStepContext(
          history,
          usage,
          maxSteps,
          responseCount,
          getElapsedMs(afterNow),
          getPausedMs(afterNow),
          totalUsage,
          toolCallsCount
        ),
        pauseTimer
      )
      signal.throwIfAborted()
      lastStep = step
      if (afterDecision?.action === 'stop') {
        emitAgentEnd()
        return
      }
      if (afterDecision?.disableTools) toolsWithdrawn = true
      if (truncatedText) {
        if (outputTokenRecoveries >= MAX_OUTPUT_TOKEN_RECOVERIES)
          throw new OutputTokenLimitError(
            'The model reached its output token limit twice. Lower thinking effort or increase the model output limit and try again.'
          )
        history = [
          ...history,
          { role: 'user', parts: [{ type: 'text', text: OUTPUT_TOKEN_RECOVERY_MESSAGE }] }
        ]
        outputTokenRecoveries += 1
        continue
      }
      if (prompt) {
        history = [...history, { role: 'user', parts: [{ type: 'text', text: prompt }] }]
      }
      if (afterDecision?.action === 'continue') {
        const injected = afterDecision.continuationPrompt?.trim()
        if (injected) {
          journal?.recordContinuationPrompt?.({ index: step.index, text: injected })
          history = [...history, { role: 'user', parts: [{ type: 'text', text: injected }] }]
          onEvent?.({ type: 'continuation_injected', step: step.index, text: injected })
        }
      }
      if (!batch && afterDecision?.action !== 'continue') {
        if (!getSteering) {
          emitAgentEnd()
          return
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
  ModelLoopInput,
  ModelLoopPrepareStepContext,
  NextStepContext,
  PreparedStepInput,
  StepLimitContext,
  StepLimitDecision
}
