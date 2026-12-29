import { desktopApi } from '@renderer/api'
import { type ChatResponseState, isActiveChatResponse } from '@renderer/types/chat'
import type { ChatSession } from './chat-session-factory'
import { toUiMessages } from './conversation-transcript'
import type { ChatResponseUpdate } from './use-chat-activity'

interface SessionRecoveryDeps {
  readonly sessionsMap: Map<string, ChatSession>
  readonly getResponse: (conversationId: string) => ChatResponseState | undefined
  readonly isCompacting: (conversationId: string) => boolean
  readonly onResponseState: (state: ChatResponseUpdate) => void
  readonly onResponseSettled: (conversationId: string) => void
}

function stopFailedResponse(conversationId: string): ChatResponseUpdate {
  return {
    status: 'error',
    conversationId,
    canRetry: false,
    stopFailed: true,
    message:
      'Could not confirm that the response stopped. Retry stop before sending or deleting this conversation.'
  }
}

async function reconcileSessionRecovery(
  conversationId: string,
  deps: SessionRecoveryDeps,
  admissionError?: string
): Promise<void> {
  const instance = deps.sessionsMap.get(conversationId)
  if (!instance) return
  const cancellationRevision = instance.recoveryRevision
  if (instance.cancellationFailed) {
    const pending: ChatResponseUpdate = { status: 'settling', conversationId }
    deps.onResponseState(pending)
    try {
      await instance.transport.retryCancellation()
    } catch {
      if (
        deps.sessionsMap.get(conversationId) === instance &&
        deps.getResponse(conversationId) === pending
      )
        deps.onResponseState(stopFailedResponse(conversationId))
      return
    }
    if (
      deps.sessionsMap.get(conversationId) !== instance ||
      instance.recoveryRevision !== cancellationRevision ||
      !instance.cancellationFailed
    )
      return
    instance.stopping = undefined
    instance.cancellationFailed = false
    instance.steering.reconcile()
    instance.queue.reconcile()
    // A confirmed stop still needs the saved transcript to determine whether
    // the optimistic user message should return to the draft.
    if (deps.getResponse(conversationId) !== pending) deps.onResponseState(pending)
  }
  const currentResponse = deps.getResponse(conversationId)
  const reconcilingStop = currentResponse?.status === 'settling' && !instance.stopping
  if (
    instance.stopping ||
    instance.deleting ||
    deps.isCompacting(conversationId) ||
    (!reconcilingStop && currentResponse && isActiveChatResponse(currentResponse))
  )
    return
  const revision = instance.recoveryRevision
  const isCurrent = (): boolean =>
    deps.sessionsMap.get(conversationId) === instance &&
    instance.recoveryRevision === revision &&
    !instance.stopping &&
    !instance.deleting &&
    (reconcilingStop
      ? deps.getResponse(conversationId) === currentResponse
      : !isActiveChatResponse(deps.getResponse(conversationId) ?? { status: 'idle' }))
  try {
    const persisted = await desktopApi.sessions.load(conversationId)
    if (!isCurrent()) return
    if (
      reconcilingStop &&
      instance.restoreDraft &&
      instance.chat.messages.at(-1)?.role === 'user' &&
      persisted.messages.filter((item) => item.role === 'user').length <
        instance.chat.messages.filter((item) => item.role === 'user').length
    ) {
      instance.restoreDraft(conversationId)
    }
    instance.restoreDraft = undefined
    instance.modelEntryId ??= persisted.defaultProfile?.modelEntryId ?? null
    instance.chat.messages = toUiMessages(persisted.messages, persisted.steering, {
      conversationId,
      branchId: instance.conversation.branchId,
      existingMessages: instance.chat.messages
    })
    for (const receipt of persisted.steering ?? []) instance.steering.receive(receipt)
    instance.recovery = persisted.recovery
    instance.recoveryNeedsRefresh = false
    if (persisted.recovery)
      deps.onResponseState({
        status: 'error',
        conversationId,
        message: persisted.recovery.blockedReason ?? persisted.recovery.failure.message,
        canRetry: persisted.recovery.canRetry,
        needsToolReview: !persisted.recovery.canRetry && persisted.recovery.retryVia !== 'goals',
        failureCode: persisted.recovery.failure.code
      })
    else if (admissionError)
      deps.onResponseState({
        status: 'error',
        conversationId,
        message: admissionError,
        canRetry: false
      })
    else deps.onResponseSettled(conversationId)
  } catch {
    if (!isCurrent()) return
    instance.recoveryNeedsRefresh = true
    deps.onResponseState({
      status: 'error',
      conversationId,
      message:
        'Could not reload the saved conversation. Select this conversation again to restore its messages and recovery details.',
      canRetry: false
    })
  }
}

export { reconcileSessionRecovery, stopFailedResponse }
