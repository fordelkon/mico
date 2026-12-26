import {
  type ChatUserMessage,
  type ContextMeasurement,
  type PermissionMode,
  type SessionExecutionModes,
  type SteeringReceipt,
  type ThinkingSelection,
  type ToolPermissionData,
  toLegacyPermissionMode,
  type TurnStartRequest
} from '@mico/protocol'
import { applyCodeModeEvent } from '@renderer/stores'
import type { MicoUIMessage } from '@renderer/types/chat'
import type { ChatAPI } from '@shared/ipc/contracts'
import type { ChatTransport, UIMessageChunk } from 'ai'
import {
  decodeToolPermissionData,
  FOLLOW_UP_PREFIX,
  parseFollowUpId
} from './tool-permission-decoder'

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
  getPermissionMode?: () => PermissionMode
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
  readonly #getPermissionMode?: () => PermissionMode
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
      getPermissionMode,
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
    this.#getPermissionMode = getPermissionMode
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
    const requestId =
      options.trigger === 'submit-message' && options.body && 'followUpId' in options.body
        ? FOLLOW_UP_PREFIX + parseFollowUpId(options.body.followUpId)
        : crypto.randomUUID()
    const thinkingEffort = this.#getThinkingEffort()
    const executionModes = this.#getExecutionModes?.()
    const permissionMode = this.#getPermissionMode
      ? this.#getPermissionMode()
      : executionModes
        ? toLegacyPermissionMode(executionModes)
        : 'default'
    let stop: (() => void) | undefined

    return new ReadableStream<UIMessageChunk>({
      cancel: () => stop?.(),
      start: (controller) => {
        let active = true
        let pendingTextDelta: Extract<UIMessageChunk, { type: 'text-delta' }> | undefined
        let flushTimer: ReturnType<typeof setTimeout> | undefined
        const clearPendingTextDelta = (): void => {
          // A cancelled stream has no consumer, so retaining its batch only prolongs its lifetime.
          if (flushTimer) clearTimeout(flushTimer)
          flushTimer = undefined
          pendingTextDelta = undefined
        }
        const flushPendingTextDelta = (): void => {
          if (flushTimer) clearTimeout(flushTimer)
          flushTimer = undefined
          if (!active || !pendingTextDelta) return

          controller.enqueue(pendingTextDelta)
          pendingTextDelta = undefined
        }
        const enqueueTextDelta = (chunk: Extract<UIMessageChunk, { type: 'text-delta' }>): void => {
          let remainingDelta = chunk.delta
          while (remainingDelta) {
            if (pendingTextDelta && pendingTextDelta.id !== chunk.id) flushPendingTextDelta()

            const pendingLength = pendingTextDelta?.delta.length ?? 0
            const deltaLength = Math.min(
              TEXT_DELTA_BATCH_MAX_CHARS - pendingLength,
              remainingDelta.length
            )
            const delta = remainingDelta.slice(0, deltaLength)
            remainingDelta = remainingDelta.slice(deltaLength)

            pendingTextDelta = pendingTextDelta
              ? { ...pendingTextDelta, delta: pendingTextDelta.delta + delta }
              : { ...chunk, delta }

            if (pendingTextDelta.delta.length === TEXT_DELTA_BATCH_MAX_CHARS)
              flushPendingTextDelta()
            else if (!flushTimer)
              flushTimer = setTimeout(flushPendingTextDelta, TEXT_DELTA_BATCH_DELAY_MS)
          }
        }
        const enqueueChunk = (chunk: UIMessageChunk): void => {
          if (chunk.type !== 'text-delta') {
            flushPendingTextDelta()
            controller.enqueue(chunk)
            return
          }

          enqueueTextDelta(chunk)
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
            this.#onStatusChange?.({ type: 'streaming' })
            if (event.chunk.type === 'data-tool-permission') {
              const permission = decodeToolPermissionData(event.chunk.data)
              if (permission) this.#onApproval?.({ type: 'permission', data: permission })
            } else if (
              event.chunk.type === 'tool-output-available' ||
              event.chunk.type === 'tool-output-error' ||
              event.chunk.type === 'tool-output-denied'
            ) {
              this.#onApproval?.({ type: 'tool-settled', toolCallId: event.chunk.toolCallId })
            }
            enqueueChunk(event.chunk)
            return
          }

          if (event.type === 'retry') {
            this.#onStatusChange?.({
              type: 'retrying',
              attempt: event.attempt,
              maxAttempts: event.maxAttempts,
              retryDelayMs: event.retryDelayMs
            })
            return
          }

          // Terminal events must not discard the last batched text delta.
          flushPendingTextDelta()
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

          clearPendingTextDelta()
          stop?.()
          this.#cancelledRequestId = requestId
          this.#cancellation = this.#api.abortTurn(requestId)
          void this.#cancellation.catch(() => undefined)
          controller.close()
        }

        stop = (): void => {
          if (!active) return

          active = false
          this.#onRequestChange?.(undefined)
          this.#onApproval?.({ type: 'clear' })
          clearPendingTextDelta()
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
            thinkingEffort,
            permissionMode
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
            request.retry = true
            request.retryRunId = retryRunId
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

export { ElectronChatTransport, type ApprovalTransportEvent, type TurnTransportStatus }
