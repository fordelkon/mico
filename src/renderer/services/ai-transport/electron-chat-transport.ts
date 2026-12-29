import {
  type ChatUserMessage,
  type ContextMeasurement,
  decodeToolOutputDeltaData,
  queuedTurnRequestId,
  type SessionExecutionModes,
  type SteeringReceipt,
  type ThinkingSelection,
  type ToolPermissionData,
  type TurnStartRequest
} from '@mico/protocol'
import {
  appendToolOutputDelta,
  applyCodeModeEvent,
  clearSessionToolOutputs,
  clearToolOutput
} from '@renderer/stores'
import type { MicoUIMessage } from '@renderer/types/chat'
import type { ChatAPI } from '@shared/ipc/contracts'
import type { ChatTransport, UIMessageChunk } from 'ai'
import { decodeToolPermissionData, parseFollowUpId } from './tool-permission-decoder'

type CoalesceableStreamDeltaChunk =
  | Extract<UIMessageChunk, { type: 'text-delta' }>
  | Extract<UIMessageChunk, { type: 'reasoning-delta' }>
  | Extract<UIMessageChunk, { type: 'tool-input-delta' }>

const STREAMING_STATUS: TurnTransportStatus = Object.freeze({ type: 'streaming' })

function isCoalesceableStreamDelta(chunk: UIMessageChunk): chunk is CoalesceableStreamDeltaChunk {
  if (chunk.type === 'tool-input-delta') return true
  return (
    (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') &&
    chunk.providerMetadata === undefined
  )
}

function getStreamDeltaKey(chunk: CoalesceableStreamDeltaChunk): string {
  return chunk.type === 'tool-input-delta' ? chunk.toolCallId : chunk.id
}

function getStreamDeltaText(chunk: CoalesceableStreamDeltaChunk): string {
  return chunk.type === 'tool-input-delta' ? chunk.inputTextDelta : chunk.delta
}

function withStreamDeltaText(
  chunk: CoalesceableStreamDeltaChunk,
  text: string
): CoalesceableStreamDeltaChunk {
  return chunk.type === 'tool-input-delta'
    ? { ...chunk, inputTextDelta: text }
    : { ...chunk, delta: text }
}

function toLatestUserMessage(messages: MicoUIMessage[]): ChatUserMessage {
  const message = messages.findLast(({ role }) => role === 'user')
  if (!message) throw new Error('Chat request must include a user message.')

  const parts: ChatUserMessage['parts'] = []
  for (const part of message.parts) {
    if (part.type === 'data-document') parts.push(part.data)
    if (part.type === 'data-skill-invocation') parts.push({ type: part.type, data: part.data })
    if (part.type === 'text' && part.text.trim()) parts.push({ type: 'text', text: part.text })
    if (part.type === 'reasoning' && part.text) {
      const reasoningPart: ChatUserMessage['parts'][number] = {
        type: 'reasoning',
        text: part.text
      }
      if (part.providerMetadata) reasoningPart.providerMetadata = part.providerMetadata
      parts.push(reasoningPart)
    }
  }
  if (!parts.length) throw new Error('Chat request must include message content.')

  const userMessage: ChatUserMessage = { role: 'user', parts }
  if (message.metadata?.providerMetadata)
    userMessage.providerMetadata = message.metadata.providerMetadata
  return userMessage
}

type TurnTransportStatus =
  | { type: 'retrying'; attempt: number; maxAttempts: number; retryDelayMs: number }
  | { type: 'streaming' }

type ApprovalTransportEvent =
  | { type: 'permission'; data: ToolPermissionData }
  | { type: 'tool-settled'; toolCallId: string }
  | { type: 'clear' }

type ElectronChatTransportOptions = {
  sessionId: string
  getThinkingEffort: () => ThinkingSelection
  getExecutionModes?: () => SessionExecutionModes | undefined
  getRetryRunId?: () => string | undefined
  onStatusChange?: (status: TurnTransportStatus) => void
  onApproval?: (event: ApprovalTransportEvent) => void
  onCancelled?: () => void
  onAdmissionRejected?: () => void
  onRequestChange?: (requestId: string | undefined) => void
  onSteering?: (receipt: SteeringReceipt) => void
  onContextMeasurement?: (measurement: ContextMeasurement) => void
}

const TEXT_DELTA_BATCH_DELAY_MS = 16
const TEXT_DELTA_BATCH_MAX_CHARS = 4 * 1024

class ElectronChatTransport implements ChatTransport<MicoUIMessage> {
  #cancellation: Promise<void> = Promise.resolve()
  #cancelledRequestId: string | undefined
  readonly #api: ChatAPI
  readonly #sessionId: string
  readonly #getThinkingEffort: () => ThinkingSelection
  readonly #getExecutionModes?: () => SessionExecutionModes | undefined
  readonly #getRetryRunId: () => string | undefined
  readonly #onStatusChange?: ElectronChatTransportOptions['onStatusChange']
  readonly #onApproval?: ElectronChatTransportOptions['onApproval']
  readonly #onCancelled?: () => void
  readonly #onAdmissionRejected?: () => void
  readonly #onRequestChange?: ElectronChatTransportOptions['onRequestChange']
  readonly #onSteering?: ElectronChatTransportOptions['onSteering']
  readonly #onContextMeasurement?: ElectronChatTransportOptions['onContextMeasurement']

  constructor(
    api: ChatAPI,
    {
      sessionId,
      getThinkingEffort,
      getExecutionModes,
      getRetryRunId = () => undefined,
      onStatusChange,
      onApproval,
      onCancelled,
      onAdmissionRejected,
      onRequestChange,
      onSteering,
      onContextMeasurement
    }: ElectronChatTransportOptions
  ) {
    this.#api = api
    this.#sessionId = sessionId
    this.#getThinkingEffort = getThinkingEffort
    this.#getExecutionModes = getExecutionModes
    this.#getRetryRunId = getRetryRunId
    this.#onStatusChange = onStatusChange
    this.#onApproval = onApproval
    this.#onCancelled = onCancelled
    this.#onAdmissionRejected = onAdmissionRejected
    this.#onRequestChange = onRequestChange
    this.#onSteering = onSteering
    this.#onContextMeasurement = onContextMeasurement
  }

  async retryCancellation(): Promise<void> {
    if (this.#cancelledRequestId) this.#cancellation = this.#api.abortTurn(this.#cancelledRequestId)
    await this.#cancellation
  }

  async awaitCancellation(): Promise<void> {
    await this.#cancellation
  }

  async reconnectToStream(): Promise<ReadableStream<UIMessageChunk> | null> {
    return null
  }

  async sendMessages(
    options: Parameters<ChatTransport<MicoUIMessage>['sendMessages']>[0]
  ): Promise<ReadableStream<UIMessageChunk>> {
    const itemId =
      options.trigger === 'submit-message' && options.body && 'followUpId' in options.body
        ? parseFollowUpId(options.body.followUpId)
        : undefined
    const requestId = itemId === undefined ? crypto.randomUUID() : queuedTurnRequestId(itemId)
    const thinkingEffort = this.#getThinkingEffort()
    const executionModes = this.#getExecutionModes?.()
    let stop: (() => void) | undefined

    return new ReadableStream<UIMessageChunk>({
      cancel: () => stop?.(),
      start: (controller) => {
        let active = true
        let reportedStreaming = false
        let pendingDelta: CoalesceableStreamDeltaChunk | undefined
        let flushTimer: ReturnType<typeof setTimeout> | undefined
        const activeToolOutputIds = new Set<string>()
        const clearPendingDelta = (): void => {
          // A cancelled stream has no consumer, so retaining its batch only prolongs its lifetime.
          if (flushTimer) clearTimeout(flushTimer)
          flushTimer = undefined
          pendingDelta = undefined
        }
        const flushPendingDelta = (): void => {
          if (flushTimer) clearTimeout(flushTimer)
          flushTimer = undefined
          if (!active || !pendingDelta) return

          controller.enqueue(pendingDelta)
          pendingDelta = undefined
        }
        const enqueueStreamDelta = (chunk: CoalesceableStreamDeltaChunk): void => {
          let remainingDelta = getStreamDeltaText(chunk)
          const chunkKey = getStreamDeltaKey(chunk)
          while (remainingDelta) {
            if (
              pendingDelta &&
              (pendingDelta.type !== chunk.type || getStreamDeltaKey(pendingDelta) !== chunkKey)
            )
              flushPendingDelta()

            const pendingText = pendingDelta ? getStreamDeltaText(pendingDelta) : ''
            const deltaLength = Math.min(
              TEXT_DELTA_BATCH_MAX_CHARS - pendingText.length,
              remainingDelta.length
            )
            const slice = remainingDelta.slice(0, deltaLength)
            remainingDelta = remainingDelta.slice(deltaLength)
            const combined = pendingText + slice

            pendingDelta = withStreamDeltaText(pendingDelta ?? chunk, combined)

            if (combined.length === TEXT_DELTA_BATCH_MAX_CHARS) flushPendingDelta()
            else if (!flushTimer)
              flushTimer = setTimeout(flushPendingDelta, TEXT_DELTA_BATCH_DELAY_MS)
          }
        }
        const enqueueChunk = (chunk: UIMessageChunk): void => {
          if (!isCoalesceableStreamDelta(chunk)) {
            flushPendingDelta()
            controller.enqueue(chunk)
            return
          }

          enqueueStreamDelta(chunk)
        }
        const unsubscribe = this.#api.onTurnEvent((event) => {
          if (!active || event.requestId !== requestId) return

          if (event.type === 'steering') {
            if (
              event.receipt.requestId !== requestId ||
              event.receipt.sessionId !== this.#sessionId
            )
              return
            if (event.receipt.status === 'applied')
              enqueueChunk({ type: 'data-steering', id: event.receipt.id, data: event.receipt })
            this.#onSteering?.(event.receipt)
            return
          }
          if (event.type === 'context-measurement') {
            this.#onRequestChange?.(requestId)
            this.#onContextMeasurement?.(event.measurement)
            return
          }
          if (event.type === 'code-mode') {
            applyCodeModeEvent(event.event)
            return
          }
          if (event.type === 'chunk') {
            if (!reportedStreaming) {
              reportedStreaming = true
              this.#onStatusChange?.(STREAMING_STATUS)
            }
            if (event.chunk.type === 'data-tool-output-delta') {
              const outputDelta = decodeToolOutputDeltaData(event.chunk.data)
              if (!outputDelta) return
              const { toolCallId, stream, delta, nestedCall } = outputDelta
              activeToolOutputIds.add(toolCallId)
              appendToolOutputDelta(toolCallId, stream, delta, nestedCall)
              return
            }
            if (event.chunk.type === 'data-tool-permission') {
              const permission = decodeToolPermissionData(event.chunk.data)
              if (permission) this.#onApproval?.({ type: 'permission', data: permission })
            } else if (
              event.chunk.type === 'tool-output-available' ||
              event.chunk.type === 'tool-output-error' ||
              event.chunk.type === 'tool-output-denied'
            ) {
              activeToolOutputIds.delete(event.chunk.toolCallId)
              clearToolOutput(event.chunk.toolCallId)
              this.#onApproval?.({ type: 'tool-settled', toolCallId: event.chunk.toolCallId })
            }
            enqueueChunk(event.chunk)
            return
          }

          if (event.type === 'retry') {
            reportedStreaming = false
            this.#onStatusChange?.({
              type: 'retrying',
              attempt: event.attempt,
              maxAttempts: event.maxAttempts,
              retryDelayMs: event.retryDelayMs
            })
            return
          }

          // Worker progress is delivered separately via agents.onEvent. Keep the
          // parent subscribed for pending approvals and subsequent tool results.
          if (event.type !== 'finish' && event.type !== 'error' && event.type !== 'cancelled')
            return
          // Terminal events must not discard the last batched delta.
          flushPendingDelta()
          stop?.()
          switch (event.type) {
            case 'error':
              if (event.admissionRejected) this.#onAdmissionRejected?.()
              controller.error(new Error(event.message))
              return
            case 'cancelled':
              this.#onCancelled?.()
              controller.close()
              return
            case 'finish':
              controller.close()
          }
        })
        const abort = (): void => {
          if (!active) return

          clearPendingDelta()
          stop?.()
          this.#cancelledRequestId = requestId
          this.#cancellation = this.#api.abortTurn(requestId)
          void this.#cancellation.catch(() => undefined)
          controller.close()
        }

        stop = (): void => {
          if (!active) return

          active = false
          if (activeToolOutputIds.size > 0) {
            clearSessionToolOutputs(activeToolOutputIds)
            activeToolOutputIds.clear()
          }
          this.#onRequestChange?.(undefined)
          this.#onApproval?.({ type: 'clear' })
          clearPendingDelta()
          options.abortSignal?.removeEventListener('abort', abort)
          unsubscribe()
        }

        options.abortSignal?.addEventListener('abort', abort, { once: true })
        if (options.abortSignal?.aborted) abort()
        else {
          const request: TurnStartRequest = {
            sessionId: this.#sessionId,
            requestId,
            userMessage: toLatestUserMessage(options.messages),
            thinkingEffort
          }
          if (executionModes) {
            request.sandboxMode = executionModes.sandboxMode
            request.approvalMode = executionModes.approvalMode
          }
          if (options.trigger === 'regenerate-message') {
            const retryRunId = this.#getRetryRunId()
            if (!retryRunId) {
              stop?.()
              controller.error(
                new Error(
                  'Recovery details are unavailable. Reopen this conversation before retrying.'
                )
              )
              return
            }
            request.source = { kind: 'retry', runId: retryRunId }
          } else if (itemId !== undefined) {
            request.source = { kind: 'queued', itemId }
          }
          void this.#api.startTurn(request).catch(() => {
            if (!active) return

            stop?.()
            this.#onAdmissionRejected?.()
            controller.error(new Error('Unable to start chat. Please try again.'))
          })
        }
      }
    })
  }
}

export { type ApprovalTransportEvent, ElectronChatTransport, type TurnTransportStatus }
