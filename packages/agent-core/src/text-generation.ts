import {
  type ChatProvider,
  type ChatProviderStreamInput,
  ProviderError,
  type ProviderFinishReason,
  type ProviderUsage
} from '@mico/ai-providers'
import type { RetryEvent } from './execution/contracts'
import { ModelStepRetry } from './execution/model-step-retry'
import {
  startModelStepSpan,
  type TelemetryContext,
  type TelemetryFinishReason,
  type TelemetrySpanEnd,
  type TelemetrySpanStatus
} from './execution/telemetry'

const MAX_STREAM_PARTS = 100_000
const DEFAULT_MIN_REASONING_CHARS = 32_000

interface TextGenerationRequest {
  provider: ChatProvider
  request: ChatProviderStreamInput
  maxOutputChars: number
  maxReasoningChars?: number
  /** Optional retry budget before first chunk (defaults to 1 = no retry). */
  maxAttempts?: number
  retryDelayMs?: number
  maxRetryAfterMs?: number
  /** Optional per-attempt idle/stall watchdog in ms. */
  stepStallTimeoutMs?: number
  onRetry?: (event: RetryEvent) => void
  telemetry?: TelemetryContext
  telemetrySpanName?: string
  onUsage?: (usage: ProviderUsage) => void
}

interface TextGenerationExecution {
  controller: AbortController
  settled: Promise<void>
}

/** The model response cannot be accepted as bounded, tool-free text. */
type TextGenerationRejection =
  'stream-limit' | 'output-limit' | 'tools' | 'finish' | 'incomplete' | 'empty'
class TextGenerationRejected extends Error {
  constructor(
    message: string,
    readonly reason: TextGenerationRejection
  ) {
    super(message)
    this.name = 'TextGenerationRejected'
  }
}

function toTelemetryFinishReason(reason: ProviderFinishReason): TelemetryFinishReason {
  if (reason === 'stop' || reason === 'length' || reason === 'tool-calls') return reason
  return 'unknown'
}

function resolveMaxReasoningChars(maxOutputChars: number, maxReasoningChars?: number): number {
  if (
    maxReasoningChars !== undefined &&
    Number.isFinite(maxReasoningChars) &&
    maxReasoningChars >= 0
  ) {
    return maxReasoningChars
  }
  return Math.max(maxOutputChars * 2, DEFAULT_MIN_REASONING_CHARS)
}

/** Owns bounded text requests and their actual provider lifetime, including acquisition. */
class TextGeneration {
  readonly #executions = new Set<TextGenerationExecution>()
  #isDisposed = false

  async generate(input: TextGenerationRequest): Promise<string> {
    if (this.#isDisposed)
      throw new Error('Text generation has been disposed. New requests cannot start.')
    const { request } = input
    const parentSignal = request.signal ?? new AbortController().signal
    const controller = new AbortController()
    const abort = (): void => controller.abort(parentSignal.reason)
    parentSignal.addEventListener('abort', abort, { once: true })
    if (parentSignal.aborted) abort()
    let settle = (): void => {}
    const settled = new Promise<void>((resolve) => {
      settle = resolve
    })
    const execution = { controller, settled }
    // Register before invoking the provider, which may synchronously initiate shutdown.
    this.#executions.add(execution)
    try {
      return await this.#generate({
        ...input,
        request: { ...request, signal: controller.signal }
      })
    } finally {
      parentSignal.removeEventListener('abort', abort)
      this.#executions.delete(execution)
      settle()
    }
  }

  dispose(): void {
    this.#isDisposed = true
    for (const execution of this.#executions) execution.controller.abort()
  }

  /** Waits for the current executions to settle, even if their providers ignore abort. */
  async drain(): Promise<void> {
    await Promise.all([...this.#executions].map((execution) => execution.settled))
  }

  async #generate({
    provider,
    request,
    maxOutputChars,
    maxReasoningChars,
    maxAttempts = 1,
    retryDelayMs = 1_000,
    maxRetryAfterMs,
    stepStallTimeoutMs,
    onRetry,
    telemetry,
    telemetrySpanName,
    onUsage
  }: TextGenerationRequest): Promise<string> {
    const signal = request.signal ?? new AbortController().signal
    signal.throwIfAborted()

    const effectiveMaxReasoningChars = resolveMaxReasoningChars(maxOutputChars, maxReasoningChars)
    const spanName = telemetrySpanName ?? 'text_generation'
    const span = startModelStepSpan(telemetry, spanName)
    let usage: ProviderUsage | undefined
    let telemetryFinishReason: TelemetryFinishReason | undefined
    let spanStatus: TelemetrySpanStatus = 'ok'
    let spanErrorKind: TelemetrySpanEnd['errorKind']
    let usageReported = false

    const reportUsage = (suppressErrors: boolean): void => {
      if (usageReported || usage === undefined || onUsage === undefined) return
      usageReported = true
      if (suppressErrors) {
        try {
          onUsage(usage)
        } catch {
          // Usage observer failures must not mask the primary error.
        }
        return
      }
      onUsage(usage)
    }

    const streamRequest: ChatProviderStreamInput =
      (telemetry !== undefined || onUsage !== undefined) &&
      request.collectPerformanceMetrics === undefined
        ? { ...request, collectPerformanceMetrics: true }
        : request

    const useRetry = maxAttempts > 1 || stepStallTimeoutMs !== undefined
    const retry = useRetry
      ? new ModelStepRetry({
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
          }
        })
      : undefined

    try {
      const stream = retry
        ? retry.stream(provider, streamRequest, span?.startAttempt)
        : await provider.stream(streamRequest)
      if (signal.aborted) {
        await stream[Symbol.asyncIterator]().return?.()
        signal.throwIfAborted()
      }
      let text = ''
      let finishReason: ProviderFinishReason | null = null
      let partCount = 0
      let textChars = 0
      let reasoningChars = 0
      for await (const part of stream) {
        signal.throwIfAborted()
        partCount += 1
        if (partCount > MAX_STREAM_PARTS)
          throw new TextGenerationRejected(
            'The generated text stream exceeded its resource limit. Try again.',
            'stream-limit'
          )
        if (part.type === 'text-delta' || part.type === 'reasoning-delta') span?.firstToken()
        if (part.type === 'text-delta') {
          textChars += part.delta.length
          if (textChars > maxOutputChars)
            throw new TextGenerationRejected(
              `The generated text exceeded the maximum length of ${maxOutputChars} characters. Try again.`,
              'output-limit'
            )
          text += part.delta
        } else if (part.type === 'reasoning-delta') {
          reasoningChars += part.delta.length
          if (reasoningChars > effectiveMaxReasoningChars)
            throw new TextGenerationRejected(
              `The generated reasoning exceeded the maximum length of ${effectiveMaxReasoningChars} characters. Try again.`,
              'output-limit'
            )
        } else if (part.type.startsWith('tool-')) {
          throw new TextGenerationRejected(
            'The model tried to run tools instead of writing text. Try again.',
            'tools'
          )
        } else if (part.type === 'provider-finish') {
          if (part.usage !== undefined) usage = part.usage
          telemetryFinishReason = toTelemetryFinishReason(part.reason)
          if (part.reason === 'tool-calls')
            throw new TextGenerationRejected(
              'The model tried to run tools instead of writing text. Try again.',
              'tools'
            )
          if (part.reason !== 'stop')
            throw new TextGenerationRejected(
              `The model stopped generating text early (${part.reason}). Try again.`,
              'finish'
            )
          finishReason = part.reason
        }
      }
      signal.throwIfAborted()
      if (finishReason === null)
        throw new TextGenerationRejected(
          'The generated text stream ended without completing. Try again.',
          'incomplete'
        )
      const generated = text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').trim()
      if (!generated)
        throw new TextGenerationRejected('The model returned empty text. Try again.', 'empty')
      reportUsage(false)
      return generated
    } catch (error) {
      reportUsage(true)
      if (signal.aborted) {
        spanStatus = 'aborted'
        spanErrorKind = 'aborted'
      } else {
        spanStatus = 'error'
        if (error instanceof TextGenerationRejected && error.reason === 'output-limit') {
          spanErrorKind = 'output_limit'
        } else if (error instanceof ProviderError) {
          spanErrorKind = 'provider'
        } else {
          spanErrorKind = 'execution'
        }
      }
      throw error
    } finally {
      span?.end({
        status: spanStatus,
        providerId: provider.provider,
        modelId: provider.modelId,
        errorKind: spanErrorKind,
        finishReason: telemetryFinishReason,
        usage,
        thinkingEffort: request.thinkingEffort,
        toolChoice: request.toolChoice
      })
    }
  }
}

/** One-shot bounded tool-free text generation convenience helper. */
async function generateText(input: TextGenerationRequest): Promise<string> {
  const generator = new TextGeneration()
  return generator.generate(input)
}

export type { TextGenerationRejection, TextGenerationRequest }
export { generateText, TextGeneration, TextGenerationRejected }
