import { summarizeStepUsages } from '../usage/provider-usage'
import { createTelemetryId } from './spans'
import type {
  TelemetryCollector,
  TelemetryContext,
  TelemetryFinishReason,
  TelemetryRunSummary,
  TelemetrySink,
  TelemetrySpanEnd
} from './types'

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

export { createTelemetryCollector }
