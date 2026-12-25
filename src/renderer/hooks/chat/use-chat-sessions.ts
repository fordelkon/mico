import { Chat } from '@ai-sdk/react'
import { ElectronChatTransport } from '@renderer/services/ai-transport/electron-chat-transport'
import { type Conversation, isActiveChatResponse, type MicoUIMessage } from '@renderer/types/chat'
import type {
  PermissionMode,
  ChatMessage,
  ContextMeasurement,
  SteeringReceipt,
  ThinkingSelection,
  SessionRecovery
} from '@mico/coding-agent/contracts'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { FollowUp } from '@shared/ipc/schemas/follow-ups'
import { FollowUpQueue, type FollowUpQueueView } from './follow-up-queue'
import { PendingApprovalStore } from './pending-approvals'
import { TurnSteering } from './turn-steering'
import {
  type ConversationTranscriptSource,
  createTranscriptSource,
  toUiMessages
} from './conversation-transcript'
import {
  type ChatCompactionsStore,
  type ChatResponseUpdate,
  useChatActivity
} from './use-chat-activity'
import * as React from 'react'

type SessionRequestConfig = {
  modelEntryId: string | null
  thinkingEffort: ThinkingSelection | null
  permissionMode: PermissionMode
}

type ChatSessionView = {
  readonly conversation: Conversation
  readonly transcript: ConversationTranscriptSource
  readonly project: WorkspaceProject | null
  readonly requestConfig: Readonly<SessionRequestConfig>
}

// SDK instances and lifecycle gates belong exclusively to the session owner.
type ChatSession = {
  conversation: Conversation
  transcript: ConversationTranscriptSource
  chat: Chat<MicoUIMessage>
  transport: ElectronChatTransport
  queue: FollowUpQueue
  steering: TurnSteering
  approvals: PendingApprovalStore
  stopping?: Promise<void>
  deleting?: boolean
  cancellationFailed?: boolean
  modelEntryId: string | null
  thinkingEffort: ThinkingSelection | null
  project: WorkspaceProject | null
  permissionMode: PermissionMode
  recovery?: SessionRecovery | null
  recoveryRevision?: number
  recoveryNeedsRefresh?: boolean
  retryInProgress?: boolean
  restoreDraft?: (conversationId: string) => void
}

// The public view of a session instance: no SDK object and no lifecycle flags.
function toSessionView(instance: ChatSession): ChatSessionView {
  return {
    conversation: { ...instance.conversation },
    transcript: instance.transcript,
    project: instance.project ? { ...instance.project } : null,
    requestConfig: {
      modelEntryId: instance.modelEntryId,
      thinkingEffort: instance.thinkingEffort,
      permissionMode: instance.permissionMode
    }
  }
}

type ChatResponseControl = {
  responses: ReadonlyMap<string, ChatResponseUpdate>
  respondingConversationIds: ReadonlySet<string>
  sendMessage: (
    conversationId: string,
    parts: MicoUIMessage['parts'],
    restoreDraft?: ChatSession['restoreDraft']
  ) => boolean
  queueFirstMessage: (
    conversationId: string,
    parts: MicoUIMessage['parts'],
    restoreDraft?: ChatSession['restoreDraft']
  ) => void
  stopResponse: (conversationId: string) => void
  retryResponse: (conversationId: string) => void
  deleteConversation: (conversationId: string) => Promise<void>
}

type ChatSessionActions = {
  getSession: (conversationId: string) => ChatSessionView | undefined
  refreshRecoveryIfStale: (conversationId: string) => void
  createSession: (
    conversation: Conversation,
    messages?: ChatMessage[],
    selection?: SessionRequestConfig,
    project?: WorkspaceProject | null,
    recovery?: SessionRecovery | null,
    followUps?: FollowUp[],
    receipts?: SteeringReceipt[]
  ) => ChatSessionView
  setRequestConfig: (conversationId: string, config: Partial<SessionRequestConfig>) => void
  updateConversationTitle: (conversationId: string, title: string) => void
}

type ChatSessionsStore = ChatSessionActions & {
  actions: ChatSessionActions
  forgetIdleSession: (conversationId: string) => boolean
  refreshRecovery: (conversationId: string) => Promise<void>
  awaitingApprovalIds: ReadonlySet<string>
  queues: ReadonlyMap<string, FollowUpQueueView>
  responseControl: ChatResponseControl
  compactions: ChatCompactionsStore
  contextEstimates: ReadonlyMap<string, ContextMeasurement>
}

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
      if (config.permissionMode !== undefined) instance.permissionMode = config.permissionMode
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
    async (conversationId: string, admissionError?: string): Promise<void> => {
      const instance = sessionsRef.current.get(conversationId)
      if (!instance) return
      const cancellationRevision = instance.recoveryRevision
      if (instance.cancellationFailed) {
        try {
          await instance.transport.retryCancellation()
          if (
            sessionsRef.current.get(conversationId) !== instance ||
            instance.recoveryRevision !== cancellationRevision ||
            !instance.cancellationFailed
          )
            return
          instance.stopping = undefined
          instance.cancellationFailed = false
          instance.queue.reconcile()
          onResponseSettled(conversationId)
        } catch {
          return
        }
      }
      const currentResponse = getResponse(conversationId)
      const reconcilingStop = currentResponse?.status === 'settling' && !instance.stopping
      if (
        instance.stopping ||
        instance.deleting ||
        isCompacting(conversationId) ||
        (!reconcilingStop && currentResponse && isActiveChatResponse(currentResponse))
      )
        return
      const revision = instance.recoveryRevision
      const isCurrent = (): boolean =>
        sessionsRef.current.get(conversationId) === instance &&
        instance.recoveryRevision === revision &&
        !instance.stopping &&
        !instance.deleting &&
        (reconcilingStop
          ? getResponse(conversationId) === currentResponse
          : !isActiveChatResponse(getResponse(conversationId) ?? { status: 'idle' }))
      try {
        const persisted = await window.api.sessions.load(conversationId)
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
        instance.chat.messages = toUiMessages(persisted.messages, persisted.steering)
        for (const receipt of persisted.steering ?? []) instance.steering.receive(receipt)
        instance.recovery = persisted.recovery
        instance.recoveryNeedsRefresh = false
        if (persisted.recovery)
          onResponseState({
            status: 'error',
            conversationId,
            message: persisted.recovery.blockedReason ?? persisted.recovery.failure.message,
            canRetry: persisted.recovery.canRetry,
            needsToolReview: !persisted.recovery.canRetry,
            failureCode: persisted.recovery.failure.code
          })
        else if (admissionError)
          onResponseState({
            status: 'error',
            conversationId,
            message: admissionError,
            canRetry: false
          })
        else onResponseSettled(conversationId)
      } catch {
        if (!isCurrent()) return
        instance.recoveryNeedsRefresh = true
        onResponseState({
          status: 'error',
          conversationId,
          message:
            'Could not reload the saved conversation. Select this conversation again to restore its messages and recovery details.',
          canRetry: false
        })
      }
    },
    [getResponse, isCompacting, onResponseState, onResponseSettled]
  )

  const createSession = React.useCallback(
    (
      conversation: Conversation,
      messages: ChatMessage[] = [],
      selection: SessionRequestConfig = {
        modelEntryId: null,
        thinkingEffort: null,
        permissionMode: 'default'
      },
      project: WorkspaceProject | null = null,
      recovery?: SessionRecovery | null,
      followUps: FollowUp[] = [],
      receipts: SteeringReceipt[] = []
    ): ChatSessionView => {
      const conversationId = conversation.id
      const queue = new FollowUpQueue(conversationId, followUps, (view) => {
        if (sessionsRef.current.get(conversationId)?.queue === queue)
          setQueues((current) => new Map(current).set(conversationId, view))
      })
      const steering = new TurnSteering(conversationId, receipts)
      const approvals = new PendingApprovalStore({
        onHasPendingChange: (pending) => {
          if (sessionsRef.current.get(conversationId)?.approvals !== approvals) return
          setAwaitingApprovalIds((current) => {
            if (current.has(conversationId) === pending) return current
            const next = new Set(current)
            if (pending) next.add(conversationId)
            else next.delete(conversationId)
            return next
          })
        }
      })
      // A host cancellation closes the SDK stream normally. Resolve optimistic
      // queued text against the journal once that stream has drained.
      let cancelledByHost = false
      const transport = new ElectronChatTransport(window.api.chat, {
        sessionId: conversationId,
        onRequestChange: steering.setRequest,
        onSteering: steering.receive,
        onApproval: (event) => {
          if (sessionsRef.current.get(conversationId)?.transport !== transport) return
          switch (event.type) {
            case 'permission':
              approvals.receive(event.data)
              return
            case 'tool-settled':
              approvals.settleToolCall(event.toolCallId)
              return
            case 'clear':
              approvals.clear()
          }
        },
        onCancelled: () => {
          cancelledByHost = true
        },
        onAdmissionRejected: () => {
          const instance = sessionsRef.current.get(conversationId)
          if (instance?.transport !== transport) return
          instance.restoreDraft?.(conversationId)
          instance.restoreDraft = undefined
        },
        getRetryRunId: () => sessionsRef.current.get(conversationId)?.recovery?.runId,
        getThinkingEffort: () =>
          sessionsRef.current.get(conversationId)?.thinkingEffort ?? 'default',
        getPermissionMode: () =>
          sessionsRef.current.get(conversationId)?.permissionMode ?? 'default',
        onStatusChange: (status) => {
          const currentResponse = getResponse(conversationId)
          if (
            !currentResponse ||
            currentResponse.status === 'error' ||
            currentResponse.status === 'settling'
          )
            return

          if (status.type === 'retrying') {
            onResponseState({
              status: 'retrying',
              conversationId,
              ...status,
              startedAt: Date.now()
            })
          } else if (
            currentResponse.status === 'submitted' ||
            currentResponse.status === 'retrying'
          ) {
            onResponseState({ status: 'streaming', conversationId })
          }
        },
        onContextMeasurement: (measurement) => {
          const instance = sessionsRef.current.get(conversationId)
          if (instance?.transport !== transport) return
          instance.restoreDraft = undefined
          if (!instance.retryInProgress && measurement.modelEntryId)
            instance.modelEntryId ??= measurement.modelEntryId
          setContextEstimate(conversationId, measurement)
        }
      })
      const chat = new Chat<MicoUIMessage>({
        id: conversationId,
        messages: toUiMessages(messages, receipts),
        transport,
        onFinish: ({ isError, isAbort, isDisconnect }) => {
          if (!sessionsRef.current.get(conversationId)?.stopping) steering.reconcile()
          const interrupted = isAbort || isDisconnect || cancelledByHost
          if (!interrupted) session.restoreDraft = undefined
          cancelledByHost = false
          if (!isError && !sessionsRef.current.get(conversationId)?.stopping) {
            const wasQueued = interrupted && queue.reconcile()
            if (!interrupted) queue.finish()
            if (wasQueued || (interrupted && chat.messages.at(-1)?.role === 'user')) {
              onResponseState({ status: 'settling', conversationId })
              void refreshRecovery(conversationId)
            } else onResponseSettled(conversationId)
          }
        },
        onError: (error) => {
          const instance = sessionsRef.current.get(conversationId)
          if (instance?.stopping) return
          queue.reconcile()
          onResponseState({
            status: 'error',
            conversationId,
            message: error.message,
            canRetry: false
          })
          // A retried attempt has one terminal refresh owned by its awaited regeneration.
          if (!instance?.retryInProgress) void refreshRecovery(conversationId, error.message)
        }
      })

      const session: ChatSession = {
        steering,
        approvals,
        queue,
        conversation,
        transcript: createTranscriptSource({ chat, steering, approvals }),
        chat,
        transport,
        project,
        recovery,
        recoveryRevision: 0,
        ...selection
      }
      sessionsRef.current.set(conversationId, session)
      const initialQueue = queue.snapshot()
      setQueues((current) => new Map(current).set(conversationId, initialQueue))
      if (recovery)
        onResponseState({
          status: 'error',
          conversationId,
          message: recovery.blockedReason ?? recovery.failure.message,
          canRetry: recovery.canRetry,
          needsToolReview: !recovery.canRetry,
          failureCode: recovery.failure.code
        })
      return toSessionView(session)
    },
    [getResponse, onResponseState, onResponseSettled, refreshRecovery, setContextEstimate]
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
      if (!getResponse(conversationId)) return
      const instance = sessionsRef.current.get(conversationId)
      if (!instance) {
        onResponseSettled(conversationId)
        return
      }
      instance.recoveryRevision = (instance.recoveryRevision ?? 0) + 1
      const wasRetrying = instance.retryInProgress
      instance.retryInProgress = false
      if (instance.stopping) return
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
          onResponseState({
            status: 'error',
            conversationId,
            canRetry: false,
            message:
              'Could not confirm that the response stopped. Reopen this conversation before sending or deleting it.'
          })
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
        await window.api.sessions.delete(conversationId)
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
