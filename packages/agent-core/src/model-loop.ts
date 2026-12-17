import type {
  ChatProvider,
  ChatProviderAssistantMessage,
  ChatProviderMessage,
  ChatProviderReasoningPart,
  ChatProviderStreamInput,
  ChatProviderToolResultPart,
  JsonObject,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'
import { isProviderFinish, ProviderError } from '@mico/ai-providers'
import type { ProviderMetadata, UIMessageChunk } from 'ai'
import * as z from 'zod'
import { ModelStepRetry, type RetryEvent } from './model-step-retry'
import { RepeatedToolFailures, ToolLoopError } from './repeated-tool-failures'
import {
  addProviderUsage,
  emptyAggregatedUsage,
  type AgentEvent,
  type AgentStep,
  type ExecutionJournal,
  type ToolCall,
  type ToolErrorKind,
  type ToolExecution,
  type ToolExecutionPort,
  type ToolExecutionTrace
} from './contracts'
import {
  createTelemetryId,
  telemetryNowMs,
  type TelemetryContext,
  type TelemetrySpanEnd,
  type TelemetrySpanStart,
  type TelemetrySpanStatus
} from './telemetry'

const MAX_OUTPUT_TOKEN_RECOVERIES = 1
const OUTPUT_TOKEN_RECOVERY_MESSAGE =
  'Output token limit hit. Resume directly from where you stopped. Do not apologize or recap.'
const TRUNCATED_TOOL_CALL_MESSAGE =
  'This tool call was truncated by the model output token limit and was not executed. Retry with concise arguments.'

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
}

interface NextStepContext {
  step: number
  history: readonly ChatProviderMessage[]
  lastStep: AgentStep
  toolsAllowed: boolean
  maxSteps?: number
  remainingSteps?: number
  elapsedMs?: number
}

interface AfterStepContext {
  history: readonly ChatProviderMessage[]
  usage?: ProviderUsage
  maxSteps?: number
  remainingSteps?: number
  elapsedMs?: number
}

interface AfterStepDecision {
  action: 'continue' | 'stop'
  /** Optional user-role guidance appended to history when `action === 'continue'`. */
  continuationPrompt?: string
}

interface InvalidToolEntry {
  result: ChatProviderToolResultPart
  input: JsonObject
  errorKind: ToolErrorKind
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
  getSteering?: () => { texts: readonly string[]; apply(): void } | undefined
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
    context: AfterStepContext
  ) => Promise<AfterStepDecision | void> | AfterStepDecision | void
  maxSteps?: number
  maxAttempts?: number
  retryDelayMs?: number
  maxRetryAfterMs?: number
  onRetry?: (event: RetryEvent) => void
  telemetry?: TelemetryContext
}

const ToolOutputDeltaSchema = z.object({
  toolCallId: z.string().trim().min(1).max(200),
  toolName: z.string().trim().min(1).max(100),
  stream: z.enum(['preview', 'stderr', 'stdout']),
  delta: z
    .string()
    .min(1)
    .max(64 * 1024)
})
const ToolInputAvailableChunkSchema = z.object({
  type: z.literal('tool-input-available'),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  input: z.record(z.string(), z.json())
})
const ReasoningStartChunkSchema = z.object({
  type: z.literal('reasoning-start'),
  id: z.string().min(1),
  providerMetadata: z.custom<ProviderMetadata>().optional()
})
const ReasoningDeltaChunkSchema = z.object({
  type: z.literal('reasoning-delta'),
  id: z.string().min(1),
  delta: z.string()
})
const ReasoningEndChunkSchema = z.object({
  type: z.literal('reasoning-end'),
  id: z.string().min(1),
  providerMetadata: z.custom<ProviderMetadata>().optional()
})
const FinishChunkSchema = z.object({
  type: z.literal('finish'),
  finishReason: z.enum(['length', 'stop', 'tool-calls', 'unknown']).optional()
})

function toToolCall(chunk: UIMessageChunk): ToolCall | null {
  const parsed = ToolInputAvailableChunkSchema.safeParse(chunk)
  return parsed.success ? parsed.data : null
}

function buildStepEndEvent(step: AgentStep, usage: ProviderUsage | undefined): AgentEvent {
  return usage === undefined ? { type: 'step_end', step } : { type: 'step_end', step, usage }
}

function buildAfterStepContext(
  history: readonly ChatProviderMessage[],
  usage: ProviderUsage | undefined,
  maxSteps: number | undefined,
  completedSteps: number,
  elapsedMs: number
): AfterStepContext {
  const context: AfterStepContext = { history, elapsedMs }
  if (usage !== undefined) context.usage = usage
  if (maxSteps !== undefined) {
    context.maxSteps = maxSteps
    context.remainingSteps = Math.max(0, maxSteps - completedSteps)
  }
  return context
}

interface StartedToolSpan {
  readonly spanId: string
  readonly startedAtMs: number
  readonly toolName: string
}

function shouldKeepReasoningPart(part: ChatProviderReasoningPart): boolean {
  return Boolean(part.text || part.redacted || part.signature || part.providerMetadata)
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
  maxSteps,
  maxAttempts = 5,
  retryDelayMs = 1_000,
  maxRetryAfterMs,
  onRetry,
  telemetry
}: ModelLoopInput): Promise<void> {
  if (maxSteps !== undefined && (!Number.isInteger(maxSteps) || maxSteps < 1)) {
    throw new RangeError('maxSteps must be a positive integer.')
  }
  signal.throwIfAborted()
  let history: ChatProviderMessage[] = [...messages]
  let totalUsage = emptyAggregatedUsage()
  let attemptStartedAtMs = 0

  const emitRetryTelemetry = (event: RetryEvent): void => {
    try {
      telemetry?.sink.onRetry?.(event)
    } catch {
      // Telemetry observers must never disrupt the model loop.
    }
  }

  const retryOptions: ConstructorParameters<typeof ModelStepRetry>[0] = {
    maxAttempts,
    retryDelayMs,
    onAttemptStart: () => {
      attemptStartedAtMs = telemetryNowMs()
    },
    onRetry: (event) => {
      emitRetryTelemetry(event)
      onRetry?.(event)
      onEvent?.({ type: 'retry', ...event })
    }
  }
  if (maxRetryAfterMs !== undefined) retryOptions.maxRetryAfterMs = maxRetryAfterMs
  const retry = new ModelStepRetry(retryOptions)
  const failures = new RepeatedToolFailures()
  let outputTokenRecoveries = 0
  let responseCount = 0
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

  const emitSpanStart = (span: TelemetrySpanStart): void => {
    try {
      telemetry?.sink.onSpanStart?.(span)
    } catch {
      // Telemetry observers must never disrupt the model loop.
    }
  }

  const emitSpanEnd = (span: TelemetrySpanEnd): void => {
    try {
      telemetry?.sink.onSpanEnd?.(span)
    } catch {
      // Telemetry observers must never disrupt the model loop.
    }
  }

  const recordToolSpan = (
    parentSpanId: string | undefined,
    stepNum: number,
    trace: ToolExecutionTrace,
    started?: StartedToolSpan
  ): void => {
    if (!telemetry) return
    const spanId = started?.spanId ?? createTelemetryId('tool')
    const finishedAtMs = telemetryNowMs()
    const durationMs =
      trace.durationMs !== undefined
        ? Math.max(0, Math.round(trace.durationMs))
        : started !== undefined
          ? Math.max(0, Math.round(finishedAtMs - started.startedAtMs))
          : Math.max(0, trace.finishedAt - trace.startedAt)
    const status: TelemetrySpanStatus = trace.isError
      ? trace.errorKind === 'aborted'
        ? 'aborted'
        : 'error'
      : 'ok'
    const startedAtMs = started?.startedAtMs ?? Math.max(0, finishedAtMs - durationMs)
    const spanEnd: TelemetrySpanEnd = {
      traceId: telemetry.traceId,
      spanId,
      kind: 'tool_execution',
      name: `tool:${trace.toolName}`,
      startedAtMs,
      finishedAtMs,
      durationMs,
      status,
      step: stepNum,
      toolName: trace.toolName
    }
    if (parentSpanId !== undefined) spanEnd.parentSpanId = parentSpanId
    if (trace.errorKind !== undefined) spanEnd.errorKind = trace.errorKind
    emitSpanEnd(spanEnd)
  }

  const turnSpanId = telemetry ? createTelemetryId('turn') : undefined
  const turnStartedAtMs = telemetryNowMs()
  const getElapsedMs = (): number => Math.max(0, Math.round(telemetryNowMs() - turnStartedAtMs))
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
    emitSpanStart(startSpan)
  }

  onEvent?.({ type: 'agent_start' })

  try {
    for (;;) {
      signal.throwIfAborted()
      let steering: { texts: readonly string[]; apply(): void } | undefined
      if (finished) {
        steering = responseCount > 0 ? getSteering?.() : undefined
        if (!steering?.texts.length) {
          emitAgentEnd()
          return
        }
        finished = false
      }
      if (maxSteps !== undefined && responseCount >= maxSteps) {
        throw new StepLimitError(
          `The agent reached its step limit (${maxSteps} steps). Review progress and continue if more work is needed.`
        )
      }
      if (!steering && responseCount > 0) {
        steering = getSteering?.()
      }
      const steeringMessages: ChatProviderMessage[] = steering?.texts.length
        ? steering.texts.map(
            (text): ChatProviderMessage => ({ role: 'user', parts: [{ type: 'text', text }] })
          )
        : []
      const stepHistory = steeringMessages.length > 0 ? [...history, ...steeringMessages] : history
      const { toolsAllowed } = failures
      if (lastStep !== undefined && prepareNextStep !== undefined) {
        const nextStepContext: NextStepContext = {
          step: responseCount + 1,
          history: stepHistory,
          lastStep,
          toolsAllowed,
          elapsedMs: getElapsedMs()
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
      const prepareContext: ModelLoopPrepareStepContext =
        maxSteps !== undefined
          ? {
              step: stepNumber,
              toolsAllowed,
              maxSteps,
              remainingSteps: Math.max(0, maxSteps - responseCount),
              elapsedMs: getElapsedMs()
            }
          : {
              step: stepNumber,
              toolsAllowed,
              elapsedMs: getElapsedMs()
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
      const stepSpanId = telemetry ? createTelemetryId('step') : undefined
      const stepStartedAtMs = telemetryNowMs()
      attemptStartedAtMs = stepStartedAtMs
      let firstTokenAtMs: number | undefined
      if (telemetry && stepSpanId !== undefined) {
        const stepStart: TelemetrySpanStart = {
          traceId: telemetry.traceId,
          spanId: stepSpanId,
          kind: 'model_step',
          name: `model_step:${stepNumber}`,
          startedAtMs: stepStartedAtMs,
          step: stepNumber
        }
        if (turnSpanId !== undefined) stepStart.parentSpanId = turnSpanId
        emitSpanStart(stepStart)
      }
      const stream = retry.stream(provider, request)
      const invalidEntries: InvalidToolEntry[] = []
      const calls: ToolCall[] = []
      const parts: ChatProviderAssistantMessage['parts'] = []
      const reasoningParts = new Map<string, ChatProviderReasoningPart>()
      let finishReason: 'length' | 'stop' | 'tool-calls' | 'unknown' | undefined
      let continuation: ChatProviderAssistantMessage['replay']
      let usage: ProviderUsage | undefined
      let stepSpanClosed = false
      const closeStepSpan = (
        status: TelemetrySpanStatus,
        errorKind?: TelemetrySpanEnd['errorKind']
      ): void => {
        if (!telemetry || stepSpanId === undefined || stepSpanClosed) return
        stepSpanClosed = true
        const finishedAtMs = telemetryNowMs()
        const stepEnd: TelemetrySpanEnd = {
          traceId: telemetry.traceId,
          spanId: stepSpanId,
          kind: 'model_step',
          name: `model_step:${stepNumber}`,
          startedAtMs: stepStartedAtMs,
          finishedAtMs,
          durationMs: Math.max(0, Math.round(finishedAtMs - stepStartedAtMs)),
          status,
          step: stepNumber,
          thinkingEffort: request.thinkingEffort
        }
        if (turnSpanId !== undefined) stepEnd.parentSpanId = turnSpanId
        if (finishReason !== undefined) stepEnd.finishReason = finishReason
        if (firstTokenAtMs !== undefined) {
          stepEnd.timeToFirstTokenMs = Math.max(0, Math.round(firstTokenAtMs - attemptStartedAtMs))
        }
        if (request.toolChoice !== undefined) stepEnd.toolChoice = request.toolChoice
        if (usage !== undefined) stepEnd.usage = usage
        if (errorKind !== undefined) stepEnd.errorKind = errorKind
        emitSpanEnd(stepEnd)
      }
      try {
        for await (const chunk of stream) {
          if (
            firstTokenAtMs === undefined &&
            (chunk.type === 'text-delta' ||
              chunk.type === 'reasoning-delta' ||
              chunk.type === 'tool-input-start' ||
              chunk.type === 'tool-input-available')
          ) {
            firstTokenAtMs = telemetryNowMs()
          }
          if (isProviderFinish(chunk)) {
            if (chunk.reason === 'unknown' || chunk.reason === 'content-filter')
              throw new ProviderError('provider')
            continuation = chunk.continuation
            usage = chunk.usage
            finishReason =
              chunk.reason === 'length'
                ? 'length'
                : chunk.reason === 'tool-calls'
                  ? 'tool-calls'
                  : 'stop'
            continue
          }
          if (chunk.type === 'text-delta') {
            appendTextPart(parts, chunk.delta)
            emit(chunk)
            onEvent?.({ type: 'text_delta', step: stepNumber, delta: chunk.delta })
            continue
          }
          if (chunk.type === 'tool-input-start') {
            emit({ ...chunk, dynamic: true })
            continue
          }
          const finish = FinishChunkSchema.safeParse(chunk)
          if (finish.success) {
            if (finish.data.finishReason === 'unknown') throw new ProviderError('provider')
            finishReason = finish.data.finishReason ?? 'stop'
            continue
          }
          const reasoningStart = ReasoningStartChunkSchema.safeParse(chunk)
          if (reasoningStart.success) {
            const part: ChatProviderReasoningPart = { type: 'reasoning', text: '' }
            if (reasoningStart.data.providerMetadata) {
              part.providerMetadata = reasoningStart.data.providerMetadata
            }
            reasoningParts.set(reasoningStart.data.id, part)
            parts.push(part)
            emit(chunk)
            continue
          }
          const reasoningDelta = ReasoningDeltaChunkSchema.safeParse(chunk)
          if (reasoningDelta.success) {
            const part = reasoningParts.get(reasoningDelta.data.id)
            if (part) part.text += reasoningDelta.data.delta
            emit(chunk)
            onEvent?.({
              type: 'thinking_delta',
              step: stepNumber,
              delta: reasoningDelta.data.delta
            })
            continue
          }
          const reasoningEnd = ReasoningEndChunkSchema.safeParse(chunk)
          if (reasoningEnd.success) {
            const part = reasoningParts.get(reasoningEnd.data.id)
            if (part && reasoningEnd.data.providerMetadata) {
              part.providerMetadata = reasoningEnd.data.providerMetadata
            }
            emit(chunk)
            continue
          }
          if (chunk.type === 'tool-input-error' && chunk.toolCallId && chunk.toolName) {
            parts.push({
              type: 'tool-call',
              toolCallId: chunk.toolCallId,
              toolName: chunk.toolName,
              argumentsJson: '{}'
            })
            invalidEntries.push({
              result: {
                type: 'tool-result',
                toolCallId: chunk.toolCallId,
                toolName: chunk.toolName,
                output: `Invalid tool arguments. ${chunk.errorText} Submit valid JSON object arguments.`,
                isError: true
              },
              input: {},
              errorKind: 'validation'
            })
            emit({ ...chunk, dynamic: true })
            continue
          }
          if (chunk.type !== 'tool-input-available') {
            emit(chunk)
            continue
          }
          const call = toToolCall(chunk)
          if (!call) {
            emit(chunk)
            continue
          }
          calls.push(call)
          parts.push({
            type: 'tool-call',
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            argumentsJson: JSON.stringify(call.input)
          })
          emit({ ...chunk, dynamic: true })
          onEvent?.({ type: 'tool_call', step: stepNumber, call })
        }
        closeStepSpan('ok')
      } catch (stepError) {
        closeStepSpan(
          signal.aborted ? 'aborted' : 'error',
          stepError instanceof ProviderError ? 'provider' : signal.aborted ? 'aborted' : 'execution'
        )
        throw stepError
      }
      const assistant: ChatProviderAssistantMessage = {
        role: 'assistant',
        parts: parts.filter((part) => part.type !== 'reasoning' || shouldKeepReasoningPart(part))
      }
      if (assistant.provider === undefined && provider.provider !== undefined) {
        assistant.provider = provider.provider
      }
      if (assistant.modelId === undefined && provider.modelId !== undefined) {
        assistant.modelId = provider.modelId
      }
      const replayAssistant: ChatProviderAssistantMessage = continuation
        ? { ...assistant, replay: continuation }
        : assistant
      journal?.recordModelStep(
        usage === undefined
          ? { index: stepNumber, assistant: replayAssistant }
          : { index: stepNumber, assistant: replayAssistant, usage }
      )
      totalUsage = addProviderUsage(totalUsage, usage)
      if (!calls.length && !invalidEntries.length) {
        const shouldContinue =
          finishReason === 'length' && outputTokenRecoveries < MAX_OUTPUT_TOKEN_RECOVERIES
        const step: AgentStep = {
          index: ++responseCount,
          assistant: replayAssistant,
          toolResults: []
        }
        if (shouldContinue) step.continuationPrompt = OUTPUT_TOKEN_RECOVERY_MESSAGE
        history = [...history, replayAssistant]
        onStep?.(step)
        onEvent?.(buildStepEndEvent(step, usage))
        const afterDecision = await onAfterStep?.(
          step,
          buildAfterStepContext(history, usage, maxSteps, responseCount, getElapsedMs())
        )
        signal.throwIfAborted()
        lastStep = step
        if (afterDecision?.action === 'stop') {
          emitAgentEnd()
          return
        }
        if (finishReason === 'length') {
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
        if (afterDecision?.action === 'continue') {
          const injected = afterDecision.continuationPrompt?.trim()
          if (injected) {
            journal?.recordContinuationPrompt?.({ index: step.index, text: injected })
            history = [...history, { role: 'user', parts: [{ type: 'text', text: injected }] }]
            onEvent?.({ type: 'continuation_injected', step: step.index, text: injected })
          }
          continue
        }
        if (!getSteering) {
          emitAgentEnd()
          return
        }
        finished = true
        continue
      }
      if (!toolsAllowed) {
        // A provider can still emit calls after definitions are withdrawn.
        // Settle those intents without recording a start or invoking the dispatcher.
        for (const call of calls) {
          invalidEntries.push({
            result: {
              type: 'tool-result',
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              output: 'This call did not run. Tools were disabled after repeated tool failures.',
              isError: true
            },
            input: call.input,
            errorKind: 'blocked'
          })
        }
        calls.length = 0
      } else if (finishReason === 'length' && calls.length > 0) {
        // Truncated responses may emit partial tool arguments; refuse execution and let the model retry.
        for (const call of calls) {
          invalidEntries.push({
            result: {
              type: 'tool-result',
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              output: TRUNCATED_TOOL_CALL_MESSAGE,
              isError: true
            },
            input: call.input,
            errorKind: 'execution'
          })
        }
        calls.length = 0
      } else if (!registry && calls.length) {
        throw new Error('The model requested a tool outside a project session.')
      }
      responseCount += 1
      for (const entry of invalidEntries) {
        const now = Date.now()
        const trace: ToolExecutionTrace = {
          toolCallId: entry.result.toolCallId,
          toolName: entry.result.toolName,
          input: entry.input,
          output: entry.result.output,
          isError: true,
          startedAt: now,
          finishedAt: now,
          durationMs: 0,
          errorKind: entry.errorKind
        }
        const execution: ToolExecution = { result: entry.result, trace }
        journal?.recordToolExecutionSettled({ index: responseCount, ...execution })
        recordToolSpan(stepSpanId, responseCount, trace)
        onToolResult?.(trace)
        onEvent?.({ type: 'tool_execution_end', step: responseCount, execution })
        emitToolResult(entry.result, emit)
      }
      const settledToolCallCounts = new Map<string, number>()
      const startedToolSpans = new Map<string, StartedToolSpan[]>()
      const popStartedToolSpan = (toolCallId: string): StartedToolSpan | undefined => {
        const queue = startedToolSpans.get(toolCallId)
        if (!queue?.length) return undefined
        const next = queue.shift()
        if (queue.length === 0) startedToolSpans.delete(toolCallId)
        return next
      }
      let executions: ToolExecution[] = []
      if (registry && toolsAllowed && calls.length) {
        try {
          executions = await registry.executeBatch(
            calls,
            signal,
            (delta) => {
              const parsed = ToolOutputDeltaSchema.safeParse(delta)
              if (!parsed.success) return
              emit({ type: 'data-tool-output-delta', data: parsed.data })
              onEvent?.({
                type: 'tool_execution_update',
                step: responseCount,
                delta: parsed.data
              })
            },
            {
              onExecutionStarted: (call, startedAt) => {
                journal?.recordToolExecutionStarted({
                  index: responseCount,
                  toolCallId: call.toolCallId,
                  startedAt
                })
                if (telemetry) {
                  const spanId = createTelemetryId('tool')
                  const startedAtMs = telemetryNowMs()
                  const entry: StartedToolSpan = {
                    spanId,
                    startedAtMs,
                    toolName: call.toolName
                  }
                  const queue = startedToolSpans.get(call.toolCallId)
                  if (queue) queue.push(entry)
                  else startedToolSpans.set(call.toolCallId, [entry])
                  const toolStart: TelemetrySpanStart = {
                    traceId: telemetry.traceId,
                    spanId,
                    kind: 'tool_execution',
                    name: `tool:${call.toolName}`,
                    startedAtMs,
                    step: responseCount,
                    toolName: call.toolName
                  }
                  if (stepSpanId !== undefined) toolStart.parentSpanId = stepSpanId
                  emitSpanStart(toolStart)
                }
                onEvent?.({ type: 'tool_execution_start', step: responseCount, call, startedAt })
              },
              onExecutionSettled: (execution) => {
                journal?.recordToolExecutionSettled({ index: responseCount, ...execution })
                recordToolSpan(
                  stepSpanId,
                  responseCount,
                  execution.trace,
                  popStartedToolSpan(execution.result.toolCallId)
                )
                onToolResult?.(execution.trace)
                onEvent?.({ type: 'tool_execution_end', step: responseCount, execution })
                const id = execution.result.toolCallId
                settledToolCallCounts.set(id, (settledToolCallCounts.get(id) ?? 0) + 1)
                emitToolResult(execution.result, emit)
              }
            }
          )
        } catch (batchError) {
          if (telemetry && startedToolSpans.size > 0) {
            const finishedAtMs = telemetryNowMs()
            const status: TelemetrySpanStatus = signal.aborted ? 'aborted' : 'error'
            const errorKind: TelemetrySpanEnd['errorKind'] = signal.aborted
              ? 'aborted'
              : 'execution'
            for (const queue of startedToolSpans.values()) {
              for (const started of queue) {
                const spanEnd: TelemetrySpanEnd = {
                  traceId: telemetry.traceId,
                  spanId: started.spanId,
                  kind: 'tool_execution',
                  name: `tool:${started.toolName}`,
                  startedAtMs: started.startedAtMs,
                  finishedAtMs,
                  durationMs: Math.max(0, Math.round(finishedAtMs - started.startedAtMs)),
                  status,
                  step: responseCount,
                  toolName: started.toolName,
                  errorKind
                }
                if (stepSpanId !== undefined) spanEnd.parentSpanId = stepSpanId
                emitSpanEnd(spanEnd)
              }
            }
            startedToolSpans.clear()
          }
          throw batchError
        }
      }
      for (const execution of executions) {
        const id = execution.result.toolCallId
        const settledCount = settledToolCallCounts.get(id) ?? 0
        if (settledCount > 0) {
          settledToolCallCounts.set(id, settledCount - 1)
          continue
        }
        journal?.recordToolExecutionSettled({ index: responseCount, ...execution })
        recordToolSpan(
          stepSpanId,
          responseCount,
          execution.trace,
          popStartedToolSpan(execution.result.toolCallId)
        )
        onToolResult?.(execution.trace)
        onEvent?.({ type: 'tool_execution_end', step: responseCount, execution })
        emitToolResult(execution.result, emit)
      }
      const invalidResults = invalidEntries.map((entry) => entry.result)
      const allResults = [...invalidResults, ...executions.map((execution) => execution.result)]
      const resultsByToolCallId = new Map<string, ChatProviderToolResultPart[]>()
      for (const result of allResults) {
        const queue = resultsByToolCallId.get(result.toolCallId)
        if (queue) queue.push(result)
        else resultsByToolCallId.set(result.toolCallId, [result])
      }
      const results: ChatProviderToolResultPart[] = []
      for (const part of parts) {
        if (part.type !== 'tool-call') continue
        const next = resultsByToolCallId.get(part.toolCallId)?.shift()
        if (next) results.push(next)
      }
      // Facts and history retain complete evidence; prepareStep owns request-only budgets.
      const step: AgentStep = {
        index: responseCount,
        assistant: replayAssistant,
        toolResults: results
      }
      const prompt = toolsAllowed ? failures.observe(calls, results) : undefined
      if (prompt) step.continuationPrompt = prompt
      history = [...history, replayAssistant, { role: 'tool', parts: results }]
      onStep?.(step)
      onEvent?.(buildStepEndEvent(step, usage))
      if (!toolsAllowed)
        throw new ToolLoopError(
          'The model kept requesting tools after repeated tool failures. Review the failed calls and provide more details before continuing.'
        )
      const afterDecision = await onAfterStep?.(
        step,
        buildAfterStepContext(history, usage, maxSteps, responseCount, getElapsedMs())
      )
      signal.throwIfAborted()
      lastStep = step
      if (afterDecision?.action === 'stop') {
        emitAgentEnd()
        return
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
      if (telemetry.parentSpanId !== undefined) endSpan.parentSpanId = telemetry.parentSpanId
      if (turnErrorKind !== undefined) endSpan.errorKind = turnErrorKind
      emitSpanEnd(endSpan)
    }
  }
}

function appendTextPart(parts: ChatProviderAssistantMessage['parts'], delta: string): void {
  const previous = parts.at(-1)
  if (previous?.type === 'text') {
    previous.text += delta
    return
  }
  parts.push({ type: 'text', text: delta })
}

function emitToolResult(
  result: ChatProviderToolResultPart,
  emit: (chunk: UIMessageChunk) => void
): void {
  if (result.isError) {
    emit({
      type: 'tool-output-error',
      toolCallId: result.toolCallId,
      errorText: result.output,
      dynamic: true
    })
    return
  }
  emit({
    type: 'tool-output-available',
    toolCallId: result.toolCallId,
    output: result.output,
    dynamic: true
  })
}

export { runModelLoop, OutputTokenLimitError, StepLimitError }
export type {
  AfterStepContext,
  AfterStepDecision,
  ModelLoopInput,
  ModelLoopPrepareStepContext,
  NextStepContext,
  PreparedStepInput
}
