import type {
  ChatToolChoice,
  ProviderFinishReason,
  ProviderUsage,
  ThinkingSelection
} from '@mico/ai-providers'
import type { RetryEvent } from '../contracts/events'
import type { ToolErrorKind } from '../contracts/tools'
import type { NullableUsageSummary } from '../usage/provider-usage'

type TelemetrySpanKind = 'turn' | 'model_step' | 'tool_execution'
type TelemetrySpanStatus = 'ok' | 'error' | 'aborted'
type TelemetryFinishReason = 'stop' | 'length' | 'tool-calls' | 'unknown'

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

function toTelemetryFinishReason(reason: ProviderFinishReason): TelemetryFinishReason {
  if (reason === 'stop' || reason === 'length' || reason === 'tool-calls') return reason
  return 'unknown'
}

export type {
  TelemetryCollector,
  TelemetryContext,
  TelemetryFinishReason,
  TelemetryRunSummary,
  TelemetrySink,
  TelemetrySpanEnd,
  TelemetrySpanKind,
  TelemetrySpanStart,
  TelemetrySpanStatus
}
export { toTelemetryFinishReason }
