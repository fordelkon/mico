import type { ChatToolChoice, ProviderUsage, ThinkingSelection } from '@mico/ai-providers'
import type { RetryEvent, ToolErrorKind } from './contracts'

type TelemetrySpanKind = 'turn' | 'model_step' | 'tool_batch' | 'tool_execution'
type TelemetrySpanStatus = 'ok' | 'error' | 'aborted'
type TelemetryFinishReason = 'stop' | 'length' | 'tool-calls' | 'unknown'
type UsageCoverageStatus = 'complete' | 'partial' | 'missing'

/** Content-free span start event. Never carries prompts, tool arguments, or outputs. */
interface TelemetrySpanStart {
  traceId: string
  spanId: string
  parentSpanId?: string
  kind: TelemetrySpanKind
  name: string
  startedAtMs: number
  step?: number
  toolName?: string
  attempt?: number
}

/** Content-free span completion event with latency, outcome, and optional usage counters. */
interface TelemetrySpanEnd {
  /** Explicit identity for auxiliary steps that may use a different model than their parent. */
  providerId?: string
  modelId?: string
  traceId: string
  spanId: string
  parentSpanId?: string
  kind: TelemetrySpanKind
  name: string
  startedAtMs: number
  finishedAtMs: number
  durationMs: number
  pausedMs?: number
  status: TelemetrySpanStatus
  step?: number
  toolName?: string
  errorKind?: ToolErrorKind | 'step_limit' | 'tool_loop' | 'output_limit' | 'provider'
  finishReason?: TelemetryFinishReason
  timeToFirstTokenMs?: number
  thinkingEffort?: ThinkingSelection
  toolChoice?: ChatToolChoice
  usage?: ProviderUsage
}

interface TelemetrySink {
  onSpanStart?: (span: TelemetrySpanStart) => void
  onSpanEnd?: (span: TelemetrySpanEnd) => void
  onRetry?: (event: RetryEvent) => void
}

/** Explicit zero-ALS telemetry context passed across L0–L5 boundaries. */
interface TelemetryContext {
  readonly traceId: string
  readonly parentSpanId?: string
  readonly sink: TelemetrySink
}

/**
 * Usage aggregation that keeps unavailable fields strictly `null` rather than coercing them to `0`.
 * Partial or missing reporting is tracked explicitly through `usageStatus` and per-field step counts.
 */
interface NullableUsageSummary {
  readonly inputTokens: number | null
  readonly cachedInputTokens: number | null
  readonly cacheWriteTokens: number | null
  readonly outputTokens: number | null
  readonly reasoningTokens: number | null
  readonly totalTokens: number | null
  readonly totalInputTokens: number | null
  readonly cacheHitRate: number | null
  readonly stepsTotal: number
  readonly stepsWithUsage: number
  readonly stepsReportingCacheRead: number
  readonly stepsReportingCacheWrite: number
  readonly stepsReportingReasoning: number
  readonly usageStatus: UsageCoverageStatus
}

interface TelemetryRunSummary {
  readonly traceId: string
  readonly durationMs: number | null
  readonly ttftMs: number | null
  readonly stepCount: number
  readonly stepDurationsMs: readonly number[]
  readonly toolCalls: number
  readonly toolSuccesses: number
  readonly toolFailures: number
  readonly toolErrorCounts: Readonly<Record<string, number>>
  readonly toolDurationsMs: readonly number[]
  readonly retries: number
  readonly finishReasons: readonly TelemetryFinishReason[]
  readonly usage: NullableUsageSummary
  readonly spans: readonly TelemetrySpanEnd[]
}

interface TelemetryCollector {
  readonly traceId: string
  readonly sink: TelemetrySink
  readonly context: TelemetryContext
  recordRetry(): void
  snapshot(): TelemetryRunSummary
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
        status,
        thinkingEffort
      }
      if (firstTokenAtMs !== undefined) {
        end.timeToFirstTokenMs = Math.max(0, Math.round(firstTokenAtMs - attemptStartedAtMs))
      }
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

function validNonNegativeNumber(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined
}

function summarizeStepUsages(
  stepUsages: readonly (ProviderUsage | undefined)[]
): NullableUsageSummary {
  const stepsTotal = stepUsages.length
  let stepsWithUsage = 0
  let stepsReportingInput = 0
  let stepsReportingCacheRead = 0
  let stepsReportingCacheWrite = 0
  let stepsReportingOutput = 0
  let stepsReportingReasoning = 0
  let stepsReportingTotal = 0
  let stepsReportingAnyInput = 0

  let inputSum = 0
  let cacheReadSum = 0
  let cacheWriteSum = 0
  let outputSum = 0
  let reasoningSum = 0
  let totalSum = 0
  let totalInputSum = 0
  let cacheAlignedTotalInputSum = 0

  for (const usage of stepUsages) {
    if (!usage) continue
    const input = validNonNegativeNumber(usage.inputTokens)
    const cacheRead = validNonNegativeNumber(usage.cachedInputTokens)
    const cacheWrite = validNonNegativeNumber(usage.cacheWriteTokens)
    const output = validNonNegativeNumber(usage.outputTokens)
    const reasoning = validNonNegativeNumber(usage.reasoningTokens)
    const total = validNonNegativeNumber(usage.totalTokens)

    const hasAny =
      input !== undefined ||
      cacheRead !== undefined ||
      cacheWrite !== undefined ||
      output !== undefined ||
      reasoning !== undefined ||
      total !== undefined
    if (!hasAny) continue

    stepsWithUsage += 1
    if (input !== undefined) {
      inputSum += input
      stepsReportingInput += 1
    }
    if (cacheRead !== undefined) {
      cacheReadSum += cacheRead
      stepsReportingCacheRead += 1
      cacheAlignedTotalInputSum += (input ?? 0) + cacheRead + (cacheWrite ?? 0)
    }
    if (cacheWrite !== undefined) {
      cacheWriteSum += cacheWrite
      stepsReportingCacheWrite += 1
    }
    if (output !== undefined) {
      outputSum += output
      stepsReportingOutput += 1
    }
    if (reasoning !== undefined) {
      reasoningSum += reasoning
      stepsReportingReasoning += 1
    }
    if (total !== undefined) {
      totalSum += total
      stepsReportingTotal += 1
    }
    if (input !== undefined || cacheRead !== undefined || cacheWrite !== undefined) {
      totalInputSum += (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
      stepsReportingAnyInput += 1
    }
  }

  let usageStatus: UsageCoverageStatus = 'missing'
  if (
    stepsTotal > 0 &&
    stepsWithUsage === stepsTotal &&
    stepsReportingInput === stepsTotal &&
    stepsReportingOutput === stepsTotal
  ) {
    usageStatus = 'complete'
  } else if (stepsWithUsage > 0) {
    usageStatus = 'partial'
  }

  const totalInputTokens = stepsReportingAnyInput > 0 ? totalInputSum : null
  const cachedInputTokens = stepsReportingCacheRead > 0 ? cacheReadSum : null
  const cacheHitRate =
    cachedInputTokens !== null && cacheAlignedTotalInputSum > 0
      ? cachedInputTokens / cacheAlignedTotalInputSum
      : null

  return {
    inputTokens: stepsReportingInput > 0 ? inputSum : null,
    cachedInputTokens,
    cacheWriteTokens: stepsReportingCacheWrite > 0 ? cacheWriteSum : null,
    outputTokens: stepsReportingOutput > 0 ? outputSum : null,
    reasoningTokens: stepsReportingReasoning > 0 ? reasoningSum : null,
    totalTokens: stepsReportingTotal > 0 ? totalSum : null,
    totalInputTokens,
    cacheHitRate,
    stepsTotal,
    stepsWithUsage,
    stepsReportingCacheRead,
    stepsReportingCacheWrite,
    stepsReportingReasoning,
    usageStatus
  }
}

function createTelemetryCollector(options?: { traceId?: string }): TelemetryCollector {
  const traceId = options?.traceId ?? createTelemetryId('trace')
  const spans: TelemetrySpanEnd[] = []
  let sinkRetries = 0
  let manualRetries = 0

  const sink: TelemetrySink = {
    onSpanEnd(span) {
      spans.push(span)
    },
    onRetry() {
      sinkRetries += 1
    }
  }

  const context: TelemetryContext = { traceId, sink }

  return {
    traceId,
    sink,
    context,
    recordRetry() {
      manualRetries += 1
    },
    snapshot(): TelemetryRunSummary {
      const turnSpans = spans.filter((span) => span.kind === 'turn')
      const stepSpans = spans.filter((span) => span.kind === 'model_step')
      const toolSpans = spans.filter((span) => span.kind === 'tool_execution')

      const durationMs =
        turnSpans.length > 0
          ? turnSpans.reduce((sum, span) => sum + span.durationMs, 0)
          : stepSpans.length > 0
            ? stepSpans.reduce((sum, span) => sum + span.durationMs, 0)
            : null

      const firstTtft = stepSpans.find((span) => span.timeToFirstTokenMs !== undefined)
      const ttftMs = firstTtft?.timeToFirstTokenMs ?? null

      const toolErrorCounts: Record<string, number> = {}
      let toolSuccesses = 0
      let toolFailures = 0
      const toolDurationsMs: number[] = []
      for (const span of toolSpans) {
        toolDurationsMs.push(span.durationMs)
        if (span.status === 'ok') {
          toolSuccesses += 1
        } else {
          toolFailures += 1
          const key = span.errorKind ?? 'execution'
          toolErrorCounts[key] = (toolErrorCounts[key] ?? 0) + 1
        }
      }

      const finishReasons: TelemetryFinishReason[] = []
      for (const span of stepSpans) {
        if (span.finishReason !== undefined) finishReasons.push(span.finishReason)
      }

      return {
        traceId,
        durationMs,
        ttftMs,
        stepCount: stepSpans.length,
        stepDurationsMs: stepSpans.map((span) => span.durationMs),
        toolCalls: toolSpans.length,
        toolSuccesses,
        toolFailures,
        toolErrorCounts,
        toolDurationsMs,
        retries: Math.max(sinkRetries, manualRetries),
        finishReasons,
        usage: summarizeStepUsages(stepSpans.map((span) => span.usage)),
        spans: [...spans]
      }
    }
  }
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

export type {
  NullableUsageSummary,
  TelemetryCollector,
  TelemetryContext,
  TelemetryFinishReason,
  TelemetryRunSummary,
  TelemetrySink,
  TelemetrySpanEnd,
  TelemetrySpanKind,
  TelemetrySpanStart,
  TelemetrySpanStatus,
  UsageCoverageStatus
}
export {
  createChildTelemetryContext,
  createTelemetryCollector,
  createTelemetryId,
  emitSpanEnd,
  emitSpanStart,
  startModelStepSpan,
  summarizeStepUsages,
  telemetryNowMs
}
