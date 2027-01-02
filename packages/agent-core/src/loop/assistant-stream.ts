import type {
  ChatProvider,
  ChatProviderAssistantMessage,
  ChatProviderReasoningPart,
  ChatProviderStreamInput,
  ProviderMetadata,
  ProviderUsage
} from '@mico/ai-providers'
import { isProviderFinish, ProviderError } from '@mico/ai-providers'
import type { AgentEvent } from '../contracts/events'
import type { ToolCall } from '../contracts/tools'
import type { ModelStepRetry } from '../retry/model-step-retry'
import { classifySpanFailure, startModelStepSpan } from '../telemetry/spans'
import {
  type TelemetryContext,
  type TelemetryFinishReason,
  type TelemetrySpanEnd,
  type TelemetrySpanStatus,
  toTelemetryFinishReason
} from '../telemetry/types'
import { StepToolCallIds } from './tool-call-ids'
import type { AssistantResponse } from './types'

interface AssistantStreamInput {
  provider: ChatProvider
  request: ChatProviderStreamInput
  retry: ModelStepRetry
  stepNumber: number
  onEvent?: (event: AgentEvent) => void
  telemetry?: TelemetryContext
}

type StreamPartEvent = Extract<
  AgentEvent,
  {
    type:
      | 'text_start'
      | 'text_delta'
      | 'text_end'
      | 'thinking_start'
      | 'thinking_delta'
      | 'thinking_end'
  }
>

function withProviderMetadata<T extends StreamPartEvent>(
  event: T,
  providerMetadata: ProviderMetadata | undefined
): T {
  if (providerMetadata !== undefined) {
    event.providerMetadata = providerMetadata
  }
  return event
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
  onEvent,
  telemetry
}: AssistantStreamInput): Promise<AssistantResponse> {
  const span = startModelStepSpan(telemetry, `model_step:${stepNumber}`, stepNumber)
  const stream = retry.stream(provider, request, span?.startAttempt)
  const callIds = new StepToolCallIds(stepNumber)
  const toolEntries: AssistantResponse['toolEntries'] = []
  const parts: ChatProviderAssistantMessage['parts'] = []
  const reasoningParts = new Map<string, ChatProviderReasoningPart>()
  let finishReason: TelemetryFinishReason | undefined
  let continuation: ChatProviderAssistantMessage['replay']
  let usage: ProviderUsage | undefined
  let status: TelemetrySpanStatus = 'ok'
  let errorKind: TelemetrySpanEnd['errorKind']
  try {
    for await (const rawChunk of stream) {
      const chunk = callIds.normalize(rawChunk)
      if (!chunk) continue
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
        finishReason = toTelemetryFinishReason(chunk.reason)
        continue
      }
      switch (chunk.type) {
        case 'text-start':
          onEvent?.(
            withProviderMetadata(
              { type: 'text_start', step: stepNumber, id: chunk.id },
              chunk.providerMetadata
            )
          )
          break
        case 'text-delta':
          appendTextPart(parts, chunk.delta)
          onEvent?.(
            withProviderMetadata(
              { type: 'text_delta', step: stepNumber, id: chunk.id, delta: chunk.delta },
              chunk.providerMetadata
            )
          )
          break
        case 'text-end':
          onEvent?.(
            withProviderMetadata(
              { type: 'text_end', step: stepNumber, id: chunk.id },
              chunk.providerMetadata
            )
          )
          break
        case 'reasoning-start': {
          const part: ChatProviderReasoningPart = { type: 'reasoning', text: '' }
          if (chunk.providerMetadata) part.providerMetadata = chunk.providerMetadata
          reasoningParts.set(chunk.id, part)
          parts.push(part)
          onEvent?.(
            withProviderMetadata(
              { type: 'thinking_start', step: stepNumber, id: chunk.id },
              chunk.providerMetadata
            )
          )
          break
        }
        case 'reasoning-delta': {
          const part = reasoningParts.get(chunk.id)
          if (part) part.text += chunk.delta
          onEvent?.(
            withProviderMetadata(
              { type: 'thinking_delta', step: stepNumber, id: chunk.id, delta: chunk.delta },
              chunk.providerMetadata
            )
          )
          break
        }
        case 'reasoning-end': {
          const part = reasoningParts.get(chunk.id)
          if (part && chunk.providerMetadata) part.providerMetadata = chunk.providerMetadata
          onEvent?.(
            withProviderMetadata(
              { type: 'thinking_end', step: stepNumber, id: chunk.id },
              chunk.providerMetadata
            )
          )
          break
        }
        case 'tool-input-start':
          onEvent?.({
            type: 'tool_input_start',
            step: stepNumber,
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName
          })
          break
        case 'tool-input-delta':
          onEvent?.({
            type: 'tool_input_delta',
            step: stepNumber,
            toolCallId: chunk.toolCallId,
            delta: chunk.inputTextDelta
          })
          break
        case 'tool-input-error':
          if (!chunk.toolCallId || !chunk.toolName) break
          parts.push({
            type: 'tool-call',
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName,
            argumentsJson: '{}'
          })
          toolEntries.push({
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
          onEvent?.({
            type: 'tool_call_error',
            step: stepNumber,
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName,
            input: chunk.input,
            errorText: chunk.errorText
          })
          break
        case 'tool-input-available': {
          if (!chunk.toolCallId || !chunk.toolName) break
          const call: ToolCall = {
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolName,
            input: chunk.input
          }
          toolEntries.push(call)
          parts.push({
            type: 'tool-call',
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            argumentsJson: JSON.stringify(call.input)
          })
          onEvent?.({ type: 'tool_call', step: stepNumber, call })
          break
        }
      }
    }
  } catch (error) {
    const failure = classifySpanFailure(error, request.signal?.aborted ?? false)
    status = failure.status
    errorKind = failure.errorKind
    throw error
  } finally {
    span?.end({
      status,
      providerId: provider.provider,
      modelId: provider.modelId,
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
  if (Object.keys(callIds.originals).length) {
    assistant.providerMetadata = { mico: { originalToolCallIds: callIds.originals } }
    // The server's saved response has the ambiguous IDs. Replay the corrected
    // assistant calls together with their results instead of sending results alone.
    const invalidatesContinuation =
      provider.getProtocolCapabilities?.().continuationRequiresOriginalToolCallIds ??
      continuation?.provider === 'openai-responses'
    if (invalidatesContinuation) continuation = undefined
  }
  if (continuation) assistant.replay = continuation
  return { assistant, toolEntries, finishReason, usage, toolTelemetry: span?.children }
}

export { readAssistantStream }
