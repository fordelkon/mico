import type {
  ChatProvider,
  ChatProviderMessage,
  ChatProviderStreamInput,
  ChatProviderTool,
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
  type AgentTool,
  type AggregatedUsage,
  type ExecutionJournal,
  type FailureGuardOptions,
  type RetryEvent,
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
import { createToolExecutor } from './tool-executor'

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
}

interface LoopProgress {
  readonly elapsedMs: number
  readonly pausedMs: number
  readonly totalUsage: AggregatedUsage
  readonly toolCallsCount: number
}

interface StepProgress extends Omit<LoopProgress, 'elapsedMs'> {
  readonly elapsedMs?: number
  readonly maxSteps?: number
  readonly remainingSteps?: number
}

interface ModelLoopPrepareStepContext extends Partial<StepProgress> {
  readonly step: number
  readonly toolsAllowed: boolean
}

interface NextStepContext extends StepProgress {
  step: number
  history: readonly ChatProviderMessage[]
  lastStep: AgentStep
  toolsAllowed: boolean
}

interface AfterStepContext extends StepProgress {
  history: readonly ChatProviderMessage[]
  usage?: ProviderUsage
}

interface StepLimitContext extends LoopProgress {
  readonly step: number
  readonly maxSteps: number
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
  thinkingEffort?: ThinkingSelection
  signal?: AbortSignal
  emit?: (chunk: AgentStreamChunk) => void
  onStep?: (step: AgentStep) => void
  onToolResult?: (trace: ToolExecutionTrace) => void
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
  /** Configure or disable the repeated-tool-failure loop breaker. */
  failureGuard?: false | FailureGuardOptions
  maxSteps?: number
  maxAttempts?: number
  retryDelayMs?: number
  maxRetryAfterMs?: number
  /** Optional per-attempt idle/stall watchdog in ms; resets on every received chunk. */
  stepStallTimeoutMs?: number
  onRetry?: (event: RetryEvent) => void
  telemetry?: TelemetryContext
}

interface RunAgentInput {
  readonly provider: ChatProvider
  /** Single user prompt shorthand (appended after `system` / `messages` if provided). */
  readonly prompt?: string
  readonly messages?: readonly ChatProviderMessage[]
  readonly system?: string
  /** Simple declarative tools (automatically adapted to a `ToolExecutionPort`). */
  readonly tools?: readonly AgentTool[]
  /** Advanced batch executor port; overrides `tools` dispatch when provided. */
  readonly registry?: ToolExecutionPort
  readonly thinkingEffort?: ThinkingSelection
  readonly signal?: AbortSignal
  readonly limits?: {
    readonly maxSteps?: number
    readonly maxAttempts?: number
    readonly retryDelayMs?: number
    readonly maxRetryAfterMs?: number
    readonly stepStallTimeoutMs?: number
  }
  readonly failureGuard?: false | FailureGuardOptions
  readonly getSteering?: () => SteeringSnapshot | undefined
  readonly prepareStep?: ModelLoopInput['prepareStep']
  readonly onAfterStep?: ModelLoopInput['onAfterStep']
  readonly onStepLimit?: ModelLoopInput['onStepLimit']
  readonly onEvent?: (event: AgentEvent) => void
  readonly emit?: (chunk: AgentStreamChunk) => void
  readonly journal?: ExecutionJournal
  readonly telemetry?: TelemetryContext
}

function buildStepEndEvent(step: AgentStep, usage: ProviderUsage | undefined): AgentEvent {
  return usage === undefined ? { type: 'step_end', step } : { type: 'step_end', step, usage }
}

function noopEmit(): void {}

function extractAssistantText(step: AgentStep | undefined): string {
  if (!step) return ''
  return step.assistant.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

async function executeModelLoop({
  provider,
  messages,
  registry,
  thinkingEffort = 'none',
  signal = new AbortController().signal,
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
  failureGuard,
  maxSteps,
  maxAttempts = 5,
  retryDelayMs = 1_000,
  maxRetryAfterMs,
  stepStallTimeoutMs,
  onRetry,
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
  let stopReason: AgentStopReason = 'completed'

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
  const failures = failureGuard === false ? undefined : new RepeatedToolFailures(failureGuard)
  let toolsWithdrawn = false
  let stepLimitWrapUpUsed = false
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
  // Snapshot at each hook. Work done by an async hook counts towards the next check.
  const progress = (): LoopProgress => {
    const now = telemetryNowMs()
    return {
      elapsedMs: Math.max(0, Math.round(now - turnStartedAtMs - getRawPausedMs(now))),
      pausedMs: getPausedMs(now),
      totalUsage: { ...totalUsage },
      toolCallsCount
    }
  }

  const stepProgress = (): StepProgress =>
    maxSteps === undefined
      ? progress()
      : { ...progress(), maxSteps, remainingSteps: Math.max(0, maxSteps - responseCount) }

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
          return {
            text: extractAssistantText(lastStep),
            messages: [...history],
            steps,
            toolTraces,
            usage: { ...totalUsage },
            aborted: false,
            stopReason
          }
        }
        finished = false
      }
      if (maxSteps !== undefined && responseCount >= maxSteps) {
        if (!stepLimitWrapUpUsed && onStepLimit !== undefined) {
          const decision = await onStepLimit({
            ...progress(),
            step: responseCount,
            maxSteps,
            messages: [...history]
          })
          signal.throwIfAborted()
          const wrapUpPrompt = decision?.action === 'wrap_up' ? decision.prompt.trim() : ''
          if (wrapUpPrompt.length > 0) {
            stepLimitWrapUpUsed = true
            toolsWithdrawn = true
            appendContinuation(responseCount, wrapUpPrompt)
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
      if (steeringMessages.length) history = [...history, ...steeringMessages]
      const stepNumber = responseCount + 1
      const toolsAllowed = !toolsWithdrawn && (failures?.toolsAllowed ?? true)
      if (lastStep !== undefined && prepareNextStep !== undefined) {
        const nextHistory = await prepareNextStep({
          ...stepProgress(),
          step: stepNumber,
          history,
          lastStep,
          toolsAllowed
        })
        signal.throwIfAborted()
        if (nextHistory) history = [...nextHistory]
      }
      currentStepNumber = stepNumber
      const prepareContext = { ...stepProgress(), step: stepNumber, toolsAllowed }
      // Projection runs once per logical step; retries reuse this exact request.
      const preparedStep = await prepareStep(history, toolsAllowed, prepareContext)
      signal.throwIfAborted()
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
            onToolResult: (trace) => {
              toolTraces.push(trace)
              onToolResult?.(trace)
            },
            onEvent,
            emit,
            pauseTimer
          })
        : []
      toolCallsCount += toolResults.length
      const step: AgentStep = { index: stepNumber, assistant, toolResults }
      steps.push(step)
      const truncatedText = !batch && finishReason === 'length'
      const prompt =
        batch && toolsAllowed && failures !== undefined
          ? failures.observe(batch.calls, toolResults)
          : undefined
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
      const afterContext: AfterStepContext = { ...stepProgress(), history }
      if (usage !== undefined) afterContext.usage = usage
      const afterDecision = await onAfterStep?.(step, afterContext, pauseTimer)
      signal.throwIfAborted()
      lastStep = step
      if (afterDecision?.action === 'stop') {
        stopReason = 'stopped_by_hook'
        emitAgentEnd()
        return {
          text: extractAssistantText(lastStep),
          messages: [...history],
          steps,
          toolTraces,
          usage: { ...totalUsage },
          aborted: false,
          stopReason
        }
      }
      if (afterDecision?.disableTools) toolsWithdrawn = true
      if (truncatedText) {
        if (outputTokenRecoveries >= MAX_OUTPUT_TOKEN_RECOVERIES)
          throw new OutputTokenLimitError(
            'The model reached its output token limit twice. Lower thinking effort or increase the model output limit and try again.'
          )
        appendContinuation(step.index, OUTPUT_TOKEN_RECOVERY_MESSAGE)
        outputTokenRecoveries += 1
        continue
      }
      if (prompt) appendContinuation(step.index, prompt)
      if (afterDecision?.action === 'continue') {
        const injected = afterDecision.continuationPrompt?.trim()
        if (injected) appendContinuation(step.index, injected)
      }
      if (!batch && afterDecision?.action !== 'continue') {
        if (!getSteering) {
          emitAgentEnd()
          return {
            text: extractAssistantText(lastStep),
            messages: [...history],
            steps,
            toolTraces,
            usage: { ...totalUsage },
            aborted: false,
            stopReason
          }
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

async function runModelLoop(input: ModelLoopInput): Promise<void> {
  await executeModelLoop(input)
}

/**
 * Policy-free, batteries-included Layer 1 agent execution loop.
 * Accepts simple `prompt` + `tools[]` directly or full `messages` + `registry` + `prepareStep`,
 * and returns the structured `AgentRunResult` (`text`, `messages`, `steps`, `toolTraces`, `usage`).
 */
async function runAgent(input: RunAgentInput): Promise<AgentRunResult> {
  const initialMessages: ChatProviderMessage[] = []
  if (input.system !== undefined && input.system.length > 0) {
    initialMessages.push({ role: 'system', parts: [{ type: 'text', text: input.system }] })
  }
  if (input.messages) {
    initialMessages.push(...input.messages)
  }
  if (input.prompt !== undefined) {
    initialMessages.push({ role: 'user', parts: [{ type: 'text', text: input.prompt }] })
  }

  const providerTools: ChatProviderTool[] | undefined = input.tools?.length
    ? input.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema
      }))
    : undefined
  const registry =
    input.registry ?? (input.tools?.length ? createToolExecutor(input.tools) : undefined)
  const prepareStep: ModelLoopInput['prepareStep'] = input.prepareStep
    ? input.prepareStep
    : (history, toolsAllowed) => ({
        messages: [...history],
        tools: toolsAllowed ? providerTools : undefined,
        collectPerformanceMetrics: true
      })

  return executeModelLoop({
    provider: input.provider,
    messages: initialMessages,
    registry,
    thinkingEffort: input.thinkingEffort,
    signal: input.signal,
    emit: input.emit,
    onEvent: input.onEvent,
    journal: input.journal,
    getSteering: input.getSteering,
    prepareStep,
    onAfterStep: input.onAfterStep,
    onStepLimit: input.onStepLimit,
    failureGuard: input.failureGuard,
    maxSteps: input.limits?.maxSteps,
    maxAttempts: input.limits?.maxAttempts,
    retryDelayMs: input.limits?.retryDelayMs,
    maxRetryAfterMs: input.limits?.maxRetryAfterMs,
    stepStallTimeoutMs: input.limits?.stepStallTimeoutMs,
    telemetry: input.telemetry
  })
}

export { runAgent, runModelLoop, OutputTokenLimitError, StepLimitError }
export type {
  AfterStepContext,
  AfterStepDecision,
  ModelLoopInput,
  ModelLoopPrepareStepContext,
  NextStepContext,
  PreparedStepInput,
  RunAgentInput,
  SteeringSnapshot,
  StepLimitContext,
  StepLimitDecision
}
