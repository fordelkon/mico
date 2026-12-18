import type {
  ChatProvider,
  ChatProviderAssistantMessage,
  ChatProviderReasoningPart,
  ChatProviderStreamInput,
  ChatProviderToolResultPart,
  JsonObject,
  ProviderUsage
} from '@mico/ai-providers'
import { isProviderFinish, ProviderError } from '@mico/ai-providers'
import type { ProviderMetadata, UIMessageChunk } from 'ai'
import * as z from 'zod'
import type { AgentEvent, ToolCall, ToolErrorKind } from '../contracts'
import {
  startModelStepSpan,
  type TelemetryContext,
  type TelemetryFinishReason,
  type TelemetrySpanEnd,
  type TelemetrySpanStatus
} from '../telemetry'
import type { ModelStepRetry } from './model-step-retry'

interface InvalidToolEntry {
  result: ChatProviderToolResultPart
  input: JsonObject
  errorKind: ToolErrorKind
}

interface AssistantResponse {
  assistant: ChatProviderAssistantMessage
  calls: ToolCall[]
  invalidEntries: InvalidToolEntry[]
  finishReason?: TelemetryFinishReason
  usage?: ProviderUsage
  toolTelemetry?: TelemetryContext
}

interface AssistantStreamInput {
  provider: ChatProvider
  request: ChatProviderStreamInput
  retry: ModelStepRetry
  stepNumber: number
  emit: (chunk: UIMessageChunk) => void
  onEvent?: (event: AgentEvent) => void
  telemetry?: TelemetryContext
}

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

function shouldKeepReasoningPart(part: ChatProviderReasoningPart): boolean {
  return Boolean(part.text || part.redacted || part.signature || part.providerMetadata)
}

function appendTextPart(parts: ChatProviderAssistantMessage['parts'], delta: string): void {
  const previous = parts.at(-1)
  if (previous?.type === 'text') {
    previous.text += delta
    return
  }
  parts.push({ type: 'text', text: delta })
}

/** Consume one logical request and retain its replay facts separately from live output. */
async function readAssistantStream({
  provider,
  request,
  retry,
  stepNumber,
  emit,
  onEvent,
  telemetry
}: AssistantStreamInput): Promise<AssistantResponse> {
  const span = startModelStepSpan(telemetry, `model_step:${stepNumber}`, stepNumber)
  const stream = retry.stream(provider, request, span?.startAttempt)
  const invalidEntries: InvalidToolEntry[] = []
  const calls: ToolCall[] = []
  const parts: ChatProviderAssistantMessage['parts'] = []
  const reasoningParts = new Map<string, ChatProviderReasoningPart>()
  let finishReason: TelemetryFinishReason | undefined
  let continuation: ChatProviderAssistantMessage['replay']
  let usage: ProviderUsage | undefined
  let status: TelemetrySpanStatus = 'ok'
  let errorKind: TelemetrySpanEnd['errorKind']
  try {
    for await (const chunk of stream) {
      if (
        chunk.type === 'text-delta' ||
        chunk.type === 'reasoning-delta' ||
        chunk.type === 'tool-input-start' ||
        chunk.type === 'tool-input-available'
      ) {
        span?.firstToken()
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
  } catch (error) {
    status = request.signal.aborted ? 'aborted' : 'error'
    errorKind =
      error instanceof ProviderError ? 'provider' : request.signal.aborted ? 'aborted' : 'execution'
    throw error
  } finally {
    span?.end({
      status,
      errorKind,
      finishReason,
      usage,
      thinkingEffort: request.thinkingEffort,
      toolChoice: request.toolChoice
    })
  }

  const assistant: ChatProviderAssistantMessage = {
    role: 'assistant',
    parts: parts.filter((part) => part.type !== 'reasoning' || shouldKeepReasoningPart(part))
  }
  if (provider.provider !== undefined) assistant.provider = provider.provider
  if (provider.modelId !== undefined) assistant.modelId = provider.modelId
  if (continuation) assistant.replay = continuation
  return { assistant, calls, invalidEntries, finishReason, usage, toolTelemetry: span?.children }
}

export { readAssistantStream, type AssistantResponse, type InvalidToolEntry }
