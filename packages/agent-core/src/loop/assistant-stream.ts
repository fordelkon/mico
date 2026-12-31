import type {
  ChatProvider,
  ChatProviderAssistantMessage,
  ChatProviderReasoningPart,
  ChatProviderStreamInput,
  ChatProviderToolResultPart,
  JsonObject,
  ProviderStreamPart,
  ProviderUsage
} from '@mico/ai-providers'
import { isProviderFinish, ProviderError } from '@mico/ai-providers'
import type { AgentEvent, ToolCall, ToolErrorKind } from '../execution/contracts'
import type { ModelStepRetry } from '../execution/model-step-retry'
import {
  startModelStepSpan,
  type TelemetryContext,
  type TelemetryFinishReason,
  type TelemetrySpanEnd,
  type TelemetrySpanStatus
} from '../execution/telemetry'

interface InvalidToolEntry {
  result: ChatProviderToolResultPart
  input: JsonObject
  errorKind: ToolErrorKind
}

interface AssistantResponse {
  assistant: ChatProviderAssistantMessage
  toolEntries: (ToolCall | InvalidToolEntry)[]
  finishReason?: TelemetryFinishReason
  usage?: ProviderUsage
  toolTelemetry?: TelemetryContext
}

interface AssistantStreamInput {
  provider: ChatProvider
  request: ChatProviderStreamInput
  retry: ModelStepRetry
  stepNumber: number
  onEvent?: (event: AgentEvent) => void
  telemetry?: TelemetryContext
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

/** Assign the same step-local ID to a call's preview, journal entry, execution and replay. */
class StepToolCallIds {
  readonly originals: Record<string, string> = {}
  private readonly used = new Set<string>()
  private readonly open = new Map<string, { id: string; name: string }>()
  private serial = 0

  constructor(private readonly step: number) {}

  normalize(chunk: ProviderStreamPart): ProviderStreamPart | undefined {
    if (chunk.type === 'tool-input-delta') {
      // Some adapters suppress a second start for a reused ID. Drop unowned
      // previews. Dispatch uses the complete arguments on the terminal chunk.
      const active = this.open.get(chunk.toolCallId)
      if (!active) return undefined
      return active.id === chunk.toolCallId ? chunk : { ...chunk, toolCallId: active.id }
    }
    if (
      chunk.type !== 'tool-input-start' &&
      chunk.type !== 'tool-input-available' &&
      chunk.type !== 'tool-input-error'
    )
      return chunk

    const raw = chunk.toolCallId
    const active = this.open.get(raw)
    if (active && (chunk.type === 'tool-input-start' || active.name !== chunk.toolName)) {
      // Overlapping streams with the same ID have no unambiguous owner.
      throw new ProviderError('provider')
    }
    let id = active?.id ?? raw
    if (!active) {
      while (this.used.has(id)) id = `call_mico_${this.step}_${++this.serial}`
      this.used.add(id)
      if (id !== raw) this.originals[id] = raw
    }
    if (chunk.type === 'tool-input-start') this.open.set(raw, { id, name: chunk.toolName })
    else this.open.delete(raw)
    return id === raw ? chunk : { ...chunk, toolCallId: id }
  }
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
        finishReason =
          chunk.reason === 'length'
            ? 'length'
            : chunk.reason === 'tool-calls'
              ? 'tool-calls'
              : 'stop'
        continue
      }
      switch (chunk.type) {
        case 'text-start':
          onEvent?.(
            chunk.providerMetadata !== undefined
              ? {
                  type: 'text_start',
                  step: stepNumber,
                  id: chunk.id,
                  providerMetadata: chunk.providerMetadata
                }
              : { type: 'text_start', step: stepNumber, id: chunk.id }
          )
          break
        case 'text-delta':
          appendTextPart(parts, chunk.delta)
          onEvent?.(
            chunk.providerMetadata !== undefined
              ? {
                  type: 'text_delta',
                  step: stepNumber,
                  id: chunk.id,
                  delta: chunk.delta,
                  providerMetadata: chunk.providerMetadata
                }
              : { type: 'text_delta', step: stepNumber, id: chunk.id, delta: chunk.delta }
          )
          break
        case 'text-end':
          onEvent?.(
            chunk.providerMetadata !== undefined
              ? {
                  type: 'text_end',
                  step: stepNumber,
                  id: chunk.id,
                  providerMetadata: chunk.providerMetadata
                }
              : { type: 'text_end', step: stepNumber, id: chunk.id }
          )
          break
        case 'reasoning-start': {
          const part: ChatProviderReasoningPart = { type: 'reasoning', text: '' }
          if (chunk.providerMetadata) part.providerMetadata = chunk.providerMetadata
          reasoningParts.set(chunk.id, part)
          parts.push(part)
          onEvent?.(
            chunk.providerMetadata !== undefined
              ? {
                  type: 'thinking_start',
                  step: stepNumber,
                  id: chunk.id,
                  providerMetadata: chunk.providerMetadata
                }
              : { type: 'thinking_start', step: stepNumber, id: chunk.id }
          )
          break
        }
        case 'reasoning-delta': {
          const part = reasoningParts.get(chunk.id)
          if (part) part.text += chunk.delta
          onEvent?.(
            chunk.providerMetadata !== undefined
              ? {
                  type: 'thinking_delta',
                  step: stepNumber,
                  id: chunk.id,
                  delta: chunk.delta,
                  providerMetadata: chunk.providerMetadata
                }
              : { type: 'thinking_delta', step: stepNumber, id: chunk.id, delta: chunk.delta }
          )
          break
        }
        case 'reasoning-end': {
          const part = reasoningParts.get(chunk.id)
          if (part && chunk.providerMetadata) part.providerMetadata = chunk.providerMetadata
          onEvent?.(
            chunk.providerMetadata !== undefined
              ? {
                  type: 'thinking_end',
                  step: stepNumber,
                  id: chunk.id,
                  providerMetadata: chunk.providerMetadata
                }
              : { type: 'thinking_end', step: stepNumber, id: chunk.id }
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
    const aborted = request.signal?.aborted ?? false
    status = aborted ? 'aborted' : 'error'
    errorKind = error instanceof ProviderError ? 'provider' : aborted ? 'aborted' : 'execution'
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

export { readAssistantStream, type AssistantResponse, type InvalidToolEntry }
