import { ProviderError } from '@mico/ai-providers'
import {
  OutputTokenLimitError,
  StepLimitError,
  TextGenerationRejected,
  ToolLoopError
} from '../contracts/errors'
import type { RetryEvent } from '../contracts/events'
import type { ToolCall, ToolExecutionTrace } from '../contracts/tools'
import type {
  TelemetryContext,
  TelemetrySpanEnd,
  TelemetrySpanStart,
  TelemetrySpanStatus
} from './types'

interface SpanFailure {
  readonly status: TelemetrySpanStatus
  readonly errorKind: TelemetrySpanEnd['errorKind']
}

interface ModelStepSpan {
  readonly children: TelemetryContext
  startAttempt: () => void
  firstToken(): void
  end(
    result: Pick<
      TelemetrySpanEnd,
      | 'status'
      | 'errorKind'
      | 'finishReason'
      | 'usage'
      | 'thinkingEffort'
      | 'toolChoice'
      | 'providerId'
      | 'modelId'
    >
  ): void
}

interface TurnSpan {
  readonly childContext?: TelemetryContext
  recordError(cause: unknown, aborted: boolean): void
  end(completedSteps: number): void
}

interface ToolSpanTracker {
  start(call: Pick<ToolCall, 'toolCallId' | 'toolName'>): void
  settle(trace: ToolExecutionTrace, toolCallId?: string): void
  closePendingOnError(aborted: boolean): void
}

let fallbackSpanSequence = 0

function createTelemetryId(prefix: string): string {
  fallbackSpanSequence += 1
  if (globalThis.crypto && 'randomUUID' in globalThis.crypto) {
    return `${prefix}_${globalThis.crypto.randomUUID().slice(0, 12)}`
  }
  return `${prefix}_${Date.now().toString(36)}_${fallbackSpanSequence.toString(36)}`
}

function telemetryNowMs(): number {
  return performance.now()
}

function createChildTelemetryContext(
  parent: TelemetryContext,
  parentSpanId: string
): TelemetryContext {
  return {
    traceId: parent.traceId,
    parentSpanId,
    sink: parent.sink
  }
}

function emitSpanStart(context: TelemetryContext, span: TelemetrySpanStart): void {
  try {
    context.sink.onSpanStart?.(span)
  } catch {
    // Observers must never disrupt model or tool execution.
  }
}

function emitSpanEnd(context: TelemetryContext, span: TelemetrySpanEnd): void {
  try {
    context.sink.onSpanEnd?.(span)
  } catch {
    // Preserve the original outcome even when an observer fails.
  }
}

function emitRetry(context: TelemetryContext | undefined, event: RetryEvent): void {
  try {
    context?.sink.onRetry?.(event)
  } catch {
    // Observers must never disrupt retries.
  }
}

function classifySpanFailure(cause: unknown, aborted: boolean): SpanFailure {
  if (aborted) {
    return { status: 'aborted', errorKind: 'aborted' }
  }
  if (cause instanceof StepLimitError) {
    return { status: 'error', errorKind: 'step_limit' }
  }
  if (cause instanceof ToolLoopError) {
    return { status: 'error', errorKind: 'tool_loop' }
  }
  if (cause instanceof OutputTokenLimitError) {
    return { status: 'error', errorKind: 'output_limit' }
  }
  if (cause instanceof TextGenerationRejected && cause.reason === 'output-limit') {
    return { status: 'error', errorKind: 'output_limit' }
  }
  if (cause instanceof ProviderError) {
    return { status: 'error', errorKind: 'provider' }
  }
  return { status: 'error', errorKind: 'execution' }
}

/** Duration includes retries and backoff. The first token is timed from the final attempt. */
function startModelStepSpan(
  context: TelemetryContext | undefined,
  name: string,
  step?: number
): ModelStepSpan | undefined {
  if (!context) return undefined
  const spanId = createTelemetryId('step')
  const startedAtMs = telemetryNowMs()
  const start: TelemetrySpanStart = {
    traceId: context.traceId,
    spanId,
    kind: 'model_step',
    name,
    startedAtMs
  }
  if (context.parentSpanId !== undefined) start.parentSpanId = context.parentSpanId
  if (step !== undefined) start.step = step
  emitSpanStart(context, { ...start })
  let attemptStartedAtMs = startedAtMs
  let firstTokenAtMs: number | undefined
  return {
    children: createChildTelemetryContext(context, spanId),
    startAttempt() {
      attemptStartedAtMs = telemetryNowMs()
    },
    firstToken() {
      firstTokenAtMs ??= telemetryNowMs()
    },
    end({
      status,
      errorKind,
      finishReason,
      usage,
      thinkingEffort,
      toolChoice,
      providerId,
      modelId
    }) {
      const finishedAtMs = telemetryNowMs()
      const end: TelemetrySpanEnd = {
        ...start,
        finishedAtMs,
        durationMs: Math.max(0, Math.round(finishedAtMs - startedAtMs)),
        status
      }
      if (firstTokenAtMs !== undefined) {
        end.timeToFirstTokenMs = Math.max(0, Math.round(firstTokenAtMs - attemptStartedAtMs))
      }
      if (thinkingEffort !== undefined) end.thinkingEffort = thinkingEffort
      if (errorKind !== undefined) end.errorKind = errorKind
      if (finishReason !== undefined) end.finishReason = finishReason
      if (usage !== undefined) end.usage = usage
      if (toolChoice !== undefined) end.toolChoice = toolChoice
      if (providerId !== undefined) end.providerId = providerId
      if (modelId !== undefined) end.modelId = modelId
      emitSpanEnd(context, end)
    }
  }
}

function startTurnSpan(
  telemetry: TelemetryContext | undefined,
  startedAtMs: number,
  getPausedMs: (nowMs: number) => number
): TurnSpan {
  if (!telemetry) {
    return { recordError() {}, end() {} }
  }
  const spanId = createTelemetryId('turn')
  const startSpan: TelemetrySpanStart = {
    traceId: telemetry.traceId,
    spanId,
    kind: 'turn',
    name: 'model_loop',
    startedAtMs
  }
  if (telemetry.parentSpanId !== undefined) startSpan.parentSpanId = telemetry.parentSpanId
  emitSpanStart(telemetry, startSpan)

  let status: TelemetrySpanStatus = 'ok'
  let errorKind: TelemetrySpanEnd['errorKind']
  return {
    childContext: createChildTelemetryContext(telemetry, spanId),
    recordError(cause: unknown, aborted: boolean): void {
      const failure = classifySpanFailure(cause, aborted)
      status = failure.status
      errorKind = failure.errorKind
    },
    end(completedSteps: number): void {
      const finishedAtMs = telemetryNowMs()
      const totalPausedMs = getPausedMs(finishedAtMs)
      const endSpan: TelemetrySpanEnd = {
        traceId: telemetry.traceId,
        spanId,
        kind: 'turn',
        name: 'model_loop',
        startedAtMs,
        finishedAtMs,
        durationMs: Math.max(0, Math.round(finishedAtMs - startedAtMs)),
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

function createToolSpanTracker(
  telemetry: TelemetryContext | undefined,
  step: number
): ToolSpanTracker {
  if (!telemetry) {
    return {
      start() {},
      settle() {},
      closePendingOnError() {}
    }
  }
  const started = new Map<string, TelemetrySpanStart>()
  return {
    start(call) {
      const span: TelemetrySpanStart = {
        traceId: telemetry.traceId,
        spanId: createTelemetryId('tool'),
        kind: 'tool_execution',
        name: `tool:${call.toolName}`,
        startedAtMs: telemetryNowMs(),
        step,
        toolName: call.toolName
      }
      if (telemetry.parentSpanId !== undefined) span.parentSpanId = telemetry.parentSpanId
      started.set(call.toolCallId, span)
      emitSpanStart(telemetry, { ...span })
    },
    settle(trace, toolCallId = trace.toolCallId) {
      const startSpan = started.get(toolCallId)
      started.delete(toolCallId)
      const spanId = startSpan?.spanId ?? createTelemetryId('tool')
      const finishedAtMs = telemetryNowMs()
      const durationMs =
        trace.durationMs !== undefined
          ? Math.max(0, Math.round(trace.durationMs))
          : startSpan !== undefined
            ? Math.max(0, Math.round(finishedAtMs - startSpan.startedAtMs))
            : Math.max(0, trace.finishedAt - trace.startedAt)
      const status: TelemetrySpanStatus = trace.isError
        ? trace.errorKind === 'aborted'
          ? 'aborted'
          : 'error'
        : 'ok'
      const startedAtMs = startSpan?.startedAtMs ?? Math.max(0, finishedAtMs - durationMs)
      const spanEnd: TelemetrySpanEnd = {
        traceId: telemetry.traceId,
        spanId,
        kind: 'tool_execution',
        name: `tool:${trace.toolName}`,
        startedAtMs,
        finishedAtMs,
        durationMs,
        status,
        step,
        toolName: trace.toolName
      }
      if (telemetry.parentSpanId !== undefined) spanEnd.parentSpanId = telemetry.parentSpanId
      if (trace.errorKind !== undefined) spanEnd.errorKind = trace.errorKind
      emitSpanEnd(telemetry, spanEnd)
    },
    closePendingOnError(aborted) {
      if (!started.size) return
      const finishedAtMs = telemetryNowMs()
      for (const span of started.values()) {
        emitSpanEnd(telemetry, {
          ...span,
          finishedAtMs,
          durationMs: Math.max(0, Math.round(finishedAtMs - span.startedAtMs)),
          status: aborted ? 'aborted' : 'error',
          errorKind: aborted ? 'aborted' : 'execution'
        })
      }
      started.clear()
    }
  }
}

export type { ModelStepSpan, SpanFailure, ToolSpanTracker, TurnSpan }
export {
  classifySpanFailure,
  createChildTelemetryContext,
  createTelemetryId,
  createToolSpanTracker,
  emitRetry,
  emitSpanEnd,
  emitSpanStart,
  startModelStepSpan,
  startTurnSpan,
  telemetryNowMs
}
