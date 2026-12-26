import type { Chat } from '@ai-sdk/react'
import type {
  ChatMessage,
  ContextMeasurement,
  SessionRecovery,
  SteeringReceipt
} from '@mico/protocol'
import { desktopApi } from '@renderer/api'
import { type Conversation, isActiveChatResponse, type MicoUIMessage } from '@renderer/types/chat'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { FollowUp } from '@shared/ipc/schemas/follow-ups'
import * as React from 'react'
import {
  type ChatSession,
  type ChatSessionActions,
  type ChatSessionsStore,
  type ChatSessionView,
  createChatSessionInstance,
  type SessionRequestConfig,
  toSessionView
} from './chat-session-factory'
import { reconcileSessionRecovery, stopFailedResponse } from './chat-session-recovery'
import type { FollowUpQueue, FollowUpQueueView } from './follow-up-queue'
import type { PendingApprovalStore } from './pending-approvals'
import { useChatActivity } from './use-chat-activity'

function useChatSessions(): ChatSessionsStore {
  // Keep sessions alive across selection changes so background responses can continue.
  const sessionsRef = React.useRef(new Map<string, ChatSession>())
  const isClosing = React.useCallback((id: string): boolean => {
    const instance = sessionsRef.current.get(id)
    return Boolean(instance?.stopping || instance?.deleting)
  }, [])
  const {
    responses,
    respondingConversationIds,
    getResponse,
    onResponseState,
    onResponseSettled,
    compactions,
    isCompacting,
    clearCompaction
  } = useChatActivity(isClosing)
  const [pendingMessage, setPendingMessage] = React.useState<{
    chat: Chat<MicoUIMessage>
    parts: MicoUIMessage['parts']
  } | null>(null)
  // Latest per-conversation approximate input observation; cleared when a conversation
  // starts a new request and never persisted as durable user text.
  const contextEstimatesRef = React.useRef(new Map<string, ContextMeasurement>())
  const [contextEstimates, setContextEstimates] = React.useState<Map<string, ContextMeasurement>>(
    () => new Map()
  )

  React.useEffect(() => {
    if (pendingMessage) void pendingMessage.chat.sendMessage({ parts: pendingMessage.parts })
  }, [pendingMessage])
  const [awaitingApprovalIds, setAwaitingApprovalIds] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  const [queues, setQueues] = React.useState<ReadonlyMap<string, FollowUpQueueView>>(
    () => new Map()
  )

  const getSession = React.useCallback((conversationId: string): ChatSessionView | undefined => {
    const instance = sessionsRef.current.get(conversationId)
    return instance && toSessionView(instance)
  }, [])

  const removeSession = React.useCallback(
    (conversationId: string): void => {
      sessionsRef.current.delete(conversationId)
      setQueues((current) => {
        if (!current.has(conversationId)) return current
        const next = new Map(current)
        next.delete(conversationId)
        return next
      })
      clearCompaction(conversationId)
      if (contextEstimatesRef.current.delete(conversationId)) {
        setContextEstimates(new Map(contextEstimatesRef.current))
      }
    },
    [clearCompaction]
  )

  const setContextEstimate = React.useCallback(
    (conversationId: string, measurement: ContextMeasurement | null): void => {
      if (measurement === null) {
        if (!contextEstimatesRef.current.delete(conversationId)) return
      } else {
        contextEstimatesRef.current.set(conversationId, measurement)
      }
      setContextEstimates(new Map(contextEstimatesRef.current))
    },
    []
  )

  const forgetIdleSession = React.useCallback(
    (id: string): boolean => {
      const response = getResponse(id)
      if (isClosing(id) || isCompacting(id) || (response && isActiveChatResponse(response)))
        return false
      removeSession(id)
      onResponseSettled(id)
      return true
    },
    [getResponse, isClosing, isCompacting, removeSession, onResponseSettled]
  )

  const setRequestConfig = React.useCallback(
    (conversationId: string, config: Partial<SessionRequestConfig>): void => {
      const instance = sessionsRef.current.get(conversationId)
      if (!instance) return
      if (config.modelEntryId !== undefined) instance.modelEntryId = config.modelEntryId
      if (config.thinkingEffort !== undefined) instance.thinkingEffort = config.thinkingEffort
      if (config.sandboxMode !== undefined) instance.sandboxMode = config.sandboxMode
      if (config.approvalMode !== undefined) instance.approvalMode = config.approvalMode
    },
    []
  )

  const updateConversationTitle = React.useCallback(
    (conversationId: string, title: string): void => {
      const instance = sessionsRef.current.get(conversationId)
      if (instance) instance.conversation = { ...instance.conversation, title }
    },
    []
  )

  const refreshRecovery = React.useCallback(
    (conversationId: string, admissionError?: string): Promise<void> =>
      reconcileSessionRecovery(
        conversationId,
        {
          sessionsMap: sessionsRef.current,
          getResponse,
          isCompacting,
          onResponseState,
          onResponseSettled
        },
        admissionError
      ),
    [getResponse, isCompacting, onResponseState, onResponseSettled]
  )

  const handleQueuePublish = React.useCallback(
    (conversationId: string, queue: FollowUpQueue, view: FollowUpQueueView): void => {
      if (sessionsRef.current.get(conversationId)?.queue === queue)
        setQueues((current) => new Map(current).set(conversationId, view))
    },
    []
  )

  const handleApprovalPendingChange = React.useCallback(
    (conversationId: string, approvals: PendingApprovalStore, pending: boolean): void => {
      if (sessionsRef.current.get(conversationId)?.approvals !== approvals) return
      setAwaitingApprovalIds((current) => {
        if (current.has(conversationId) === pending) return current
        const next = new Set(current)
        if (pending) next.add(conversationId)
        else next.delete(conversationId)
        return next
      })
    },
    []
  )

  const createSession = React.useCallback(
    (
      conversation: Conversation,
      messages: ChatMessage[] = [],
      selection: SessionRequestConfig = {
        modelEntryId: null,
        thinkingEffort: null,
        sandboxMode: 'workspace-write',
        approvalMode: 'ask'
      },
      project: WorkspaceProject | null = null,
      recovery?: SessionRecovery | null,
      followUps: FollowUp[] = [],
      receipts: SteeringReceipt[] = []
    ): ChatSessionView => {
      const session = createChatSessionInstance(
        { conversation, messages, selection, project, recovery, followUps, receipts },
        {
          sessionsMap: sessionsRef.current,
          getResponse,
          onResponseState,
          onResponseSettled,
          onQueuePublish: handleQueuePublish,
          onApprovalPendingChange: handleApprovalPendingChange,
          setContextEstimate,
          refreshRecovery
        }
      )
      sessionsRef.current.set(conversation.id, session)
      const initialQueue = session.queue.snapshot()
      setQueues((current) => new Map(current).set(conversation.id, initialQueue))
      if (recovery)
        onResponseState({
          status: 'error',
          conversationId: conversation.id,
          message: recovery.blockedReason ?? recovery.failure.message,
          canRetry: recovery.canRetry,
          needsToolReview: !recovery.canRetry && recovery.retryVia !== 'goals',
          failureCode: recovery.failure.code
        })
      return toSessionView(session)
    },
    [
      getResponse,
      handleApprovalPendingChange,
      handleQueuePublish,
      onResponseState,
      onResponseSettled,
      refreshRecovery,
      setContextEstimate
    ]
  )

  React.useEffect(
    () => () => {
      // Sessions may continue streaming after navigation; stop all of them when the workspace unmounts.
      for (const { chat } of sessionsRef.current.values()) {
        void chat.stop()
      }
    },
    []
  )

  const sendMessage = React.useCallback(
    (
      conversationId: string,
      parts: MicoUIMessage['parts'],
      restoreDraft?: ChatSession['restoreDraft'],
      followUpId?: string
    ): boolean => {
      const instance = sessionsRef.current.get(conversationId)
      const current = getResponse(conversationId)
      if (
        !instance ||
        instance.stopping ||
        instance.deleting ||
        isCompacting(conversationId) ||
        (current && isActiveChatResponse(current))
      )
        return false
      instance.recoveryRevision = (instance.recoveryRevision ?? 0) + 1
      instance.recovery = null
      instance.recoveryNeedsRefresh = false
      instance.retryInProgress = false
      instance.restoreDraft = restoreDraft
      setContextEstimate(conversationId, null)
      onResponseState({ status: 'submitted', conversationId })
      if (followUpId) instance.queue.dispatch(followUpId)
      void instance.chat.sendMessage({ parts }, followUpId ? { body: { followUpId } } : undefined)
      return true
    },
    [getResponse, isCompacting, onResponseState, setContextEstimate]
  )

  // Defer dispatch until the SDK has released its previous stream. Read live state again
  // because a save, stop, navigation or duplicate effect may have won the race.
  React.useEffect(() => {
    for (const [id, view] of queues) {
      if (!view.items.length || isActiveChatResponse(getResponse(id) ?? { status: 'idle' }))
        continue
      const instance = sessionsRef.current.get(id)
      const head = instance?.queue.next()
      if (head) sendMessage(id, [{ type: 'text', text: head.text }], undefined, head.id)
    }
  }, [queues, responses, compactions.states, getResponse, sendMessage])

  const queueFirstMessage = React.useCallback(
    (
      conversationId: string,
      parts: MicoUIMessage['parts'],
      restoreDraft?: ChatSession['restoreDraft']
    ): void => {
      const instance = sessionsRef.current.get(conversationId)
      if (!instance) return
      instance.restoreDraft = restoreDraft
      setContextEstimate(conversationId, null)
      onResponseState({ status: 'submitted', conversationId })
      // The newly active chat must reach subscribers before its first message starts.
      setPendingMessage({ chat: instance.chat, parts })
    },
    [onResponseState, setContextEstimate]
  )

  const stopResponse = React.useCallback(
    (conversationId: string): void => {
      const response = getResponse(conversationId)
      if (!response || response.status === 'settling') return
      const instance = sessionsRef.current.get(conversationId)
      if (!instance) {
        onResponseSettled(conversationId)
        return
      }
      if (instance.stopping) {
        if (instance.cancellationFailed && !instance.deleting) void refreshRecovery(conversationId)
        return
      }
      instance.recoveryRevision = (instance.recoveryRevision ?? 0) + 1
      const wasRetrying = instance.retryInProgress
      instance.retryInProgress = false
      instance.queue.pause()
      onResponseState({ status: 'settling', conversationId })
      instance.stopping = (async () => {
        await instance.chat.stop()
        await instance.transport.awaitCancellation()
        instance.steering.reconcile()
      })()
      void instance.stopping.then(
        () => {
          instance.chat.messages = instance.chat.messages.map((message, index, messages) =>
            index === messages.length - 1 && message.role === 'assistant'
              ? {
                  ...message,
                  metadata: { ...message.metadata, completionState: 'stopped' as const }
                }
              : message
          )
          instance.stopping = undefined
          const wasQueued = instance.queue.reconcile()
          // A stopped admission can leave an optimistic user message. Regeneration also
          // hides the previous attempt. Restore both before another turn can start.
          if (
            !instance.deleting &&
            (wasQueued || wasRetrying || instance.chat.messages.at(-1)?.role === 'user')
          )
            void refreshRecovery(conversationId)
          else onResponseSettled(conversationId)
        },
        () => {
          instance.cancellationFailed = true
          instance.recoveryNeedsRefresh = true
          onResponseState(stopFailedResponse(conversationId))
        }
      )
    },
    [getResponse, onResponseState, onResponseSettled, refreshRecovery]
  )

  const retryResponse = React.useCallback(
    (conversationId: string): void => {
      if (getResponse(conversationId)?.status !== 'error') return
      const instance = sessionsRef.current.get(conversationId)
      if (
        !instance?.recovery?.canRetry ||
        instance.stopping ||
        instance.deleting ||
        isCompacting(conversationId)
      )
        return
      instance.recoveryRevision = (instance.recoveryRevision ?? 0) + 1
      const revision = instance.recoveryRevision
      instance.retryInProgress = true
      setContextEstimate(conversationId, null)
      onResponseState({ status: 'submitted', conversationId })
      void instance.chat
        .regenerate()
        .then(async () => {
          if (
            instance.recoveryRevision !== revision ||
            sessionsRef.current.get(conversationId) !== instance
          )
            return
          instance.retryInProgress = false
          await refreshRecovery(conversationId)
        })
        .catch(() => {
          if (
            instance.recoveryRevision !== revision ||
            sessionsRef.current.get(conversationId) !== instance
          )
            return
          instance.retryInProgress = false
          void refreshRecovery(conversationId)
        })
    },
    [getResponse, isCompacting, onResponseState, refreshRecovery, setContextEstimate]
  )

  const refreshRecoveryIfStale = React.useCallback(
    (conversationId: string): void => {
      const instance = sessionsRef.current.get(conversationId)
      if (!instance?.recoveryNeedsRefresh) return
      void refreshRecovery(conversationId)
    },
    [refreshRecovery]
  )

  const deleteConversation = React.useCallback(
    async (conversationId: string): Promise<void> => {
      if (isCompacting(conversationId))
        throw new Error('Cancel the summary before deleting this conversation.')
      const instance = sessionsRef.current.get(conversationId)
      if (instance) instance.deleting = true
      try {
        if (instance && getResponse(conversationId)) {
          stopResponse(conversationId)
          await instance.stopping
        }
        await desktopApi.sessions.delete(conversationId)
        removeSession(conversationId)
      } catch (error) {
        if (instance) instance.deleting = false
        throw error
      }
    },
    [getResponse, isCompacting, removeSession, stopResponse]
  )

  const responseControl = React.useMemo(
    () => ({
      responses,
      respondingConversationIds,
      sendMessage,
      queueFirstMessage,
      stopResponse,
      retryResponse,
      deleteConversation
    }),
    [
      responses,
      respondingConversationIds,
      sendMessage,
      queueFirstMessage,
      stopResponse,
      retryResponse,
      deleteConversation
    ]
  )

  const actions = React.useMemo<ChatSessionActions>(
    () => ({
      getSession,
      refreshRecoveryIfStale,
      createSession,
      setRequestConfig,
      updateConversationTitle
    }),
    [getSession, refreshRecoveryIfStale, createSession, setRequestConfig, updateConversationTitle]
  )

  return React.useMemo<ChatSessionsStore>(
    () => ({
      actions,
      forgetIdleSession,
      refreshRecovery,
      awaitingApprovalIds,
      queues,
      getSession,
      refreshRecoveryIfStale,
      createSession,
      setRequestConfig,
      updateConversationTitle,
      responseControl,
      contextEstimates,
      compactions
    }),
    [
      actions,
      forgetIdleSession,
      refreshRecovery,
      awaitingApprovalIds,
      queues,
      getSession,
      refreshRecoveryIfStale,
      createSession,
      setRequestConfig,
      updateConversationTitle,
      responseControl,
      contextEstimates,
      compactions
    ]
  )
}

export { type ChatSessionActions, type ChatSessionView, useChatSessions }
