import { Chat, useChat } from '@ai-sdk/react'
import { ElectronChatTransport } from '@renderer/services/ai-transport/electron-chat-transport'
import {
  type ChatResponseState,
  type Conversation,
  isActiveChatResponse,
  type MicoUIMessage
} from '@renderer/types/chat'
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
import { PendingApprovalStore, type PendingApprovalsView } from './pending-approvals'
import { TurnSteering, type SteeringView } from './turn-steering'
import * as React from 'react'

// A conversation's response in any state other than idle: the map only holds
// conversations with something to show, and removal settles the response.
type ChatResponseUpdate = Exclude<ChatResponseState, { status: 'idle' }>

type ChatResponsesStore = {
  responses: Map<string, ChatResponseUpdate>
  respondingConversationIds: ReadonlySet<string>
  getResponse: (conversationId: string) => ChatResponseUpdate | undefined
  setResponseState: (next: ChatResponseUpdate) => void
  settleResponse: (conversationId: string) => void
}

function useChatResponses(): ChatResponsesStore {
  const [responses, setResponses] = React.useState<Map<string, ChatResponseUpdate>>(() => new Map())
  const [respondingConversationIds, setRespondingConversationIds] = React.useState<
    ReadonlySet<string>
  >(() => new Set())
  // Response actions can run before React commits, so they need the latest synchronous values.
  const responseRef = React.useRef<Map<string, ChatResponseUpdate>>(new Map())

  const getResponse = React.useCallback(
    (conversationId: string): ChatResponseUpdate | undefined =>
      responseRef.current.get(conversationId),
    []
  )

  const setResponseState = React.useCallback((next: ChatResponseUpdate): void => {
    responseRef.current.set(next.conversationId, next)
    setResponses(new Map(responseRef.current))
    setRespondingConversationIds((current) => {
      const currentlyResponding = current.has(next.conversationId)
      const nextResponding = isActiveChatResponse(next)
      if (currentlyResponding === nextResponding) return current

      const updated = new Set(current)
      if (nextResponding) updated.add(next.conversationId)
      else updated.delete(next.conversationId)
      return updated
    })
  }, [])

  const settleResponse = React.useCallback((conversationId: string): void => {
    if (!responseRef.current.delete(conversationId)) return
    setResponses(new Map(responseRef.current))
    setRespondingConversationIds((current) => {
      if (!current.has(conversationId)) return current

      const updated = new Set(current)
      updated.delete(conversationId)
      return updated
    })
  }, [])

  return { responses, respondingConversationIds, getResponse, setResponseState, settleResponse }
}

const transcriptSourceBrand: unique symbol = Symbol('ConversationTranscriptSource')

type ConversationTranscriptSource = {
  readonly conversationId: string
  readonly [transcriptSourceBrand]: true
}

const transcriptChats = new WeakMap<ConversationTranscriptSource, ChatSession>()
const subscribeToNothing = (): (() => void) => () => {}
const noSteering = (): undefined => undefined
const emptyPendingApprovals: PendingApprovalsView = {
  pending: [],
  respond: (response) => window.api.chat.respondToPermission(response)
}
const noPendingApprovals = (): PendingApprovalsView => emptyPendingApprovals

function useTurnSteering(source?: ConversationTranscriptSource): SteeringView | undefined {
  const steering = source ? transcriptChats.get(source)?.steering : undefined
  return React.useSyncExternalStore(
    steering?.subscribe ?? subscribeToNothing,
    steering?.getSnapshot ?? noSteering
  )
}

function usePendingApprovals(source: ConversationTranscriptSource | null): PendingApprovalsView {
  const approvals = source ? transcriptChats.get(source)?.approvals : undefined
  return React.useSyncExternalStore(
    approvals?.subscribe ?? subscribeToNothing,
    approvals?.getSnapshot ?? noPendingApprovals
  )
}
const emptyTranscriptChat = new Chat<MicoUIMessage>({ id: 'empty-transcript', messages: [] })

type ConversationTranscript = { messages: readonly MicoUIMessage[] }

/** Each reader retains the SDK's independent message subscription and throttle. */
function useConversationTranscript(
  source: ConversationTranscriptSource | null,
  options?: { throttleMs?: number }
): ConversationTranscript {
  const chat = source ? transcriptChats.get(source)?.chat : undefined
  const { messages } = useChat<MicoUIMessage>({
    chat: chat ?? emptyTranscriptChat,
    throttle: options?.throttleMs
  })
  return { messages }
}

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
}

function toUiMessages(messages: ChatMessage[], receipts: SteeringReceipt[] = []): MicoUIMessage[] {
  const byId = new Map(receipts.map((receipt) => [receipt.id, receipt]))
  return messages.map((message) => ({
    id: crypto.randomUUID(),
    role: message.role,
    metadata: message.metadata,
    parts: message.parts.flatMap<MicoUIMessage['parts'][number]>((part) => {
      if (part.type === 'data-steering') {
        const receipt = byId.get(part.data)
        return receipt ? [{ type: 'data-steering', data: receipt }] : []
      }
      if (part.type === 'document') return [{ type: 'data-document', data: part }]
      if (part.type === 'data-skill-invocation') return [{ type: part.type, data: part.data }]
      if (part.type === 'tool-trace') {
        if (part.state === 'output-error') {
          return [
            {
              type: 'dynamic-tool',
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              input: { ...part.input, __micoPresentation: part.presentation },
              state: 'output-error',
              errorText: part.errorText
            }
          ]
        }
        return [
          {
            type: 'dynamic-tool',
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            input: { ...part.input, __micoPresentation: part.presentation },
            state: 'output-available',
            output: part.output
          }
        ]
      }
      if (part.type === 'text') return [{ type: 'text', text: part.text, state: 'done' }]
      if (part.type === 'reasoning') return [{ type: 'reasoning', text: part.text, state: 'done' }]
      return []
    })
  }))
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
  sendMessage: (conversationId: string, parts: MicoUIMessage['parts']) => boolean
  queueFirstMessage: (conversationId: string, parts: MicoUIMessage['parts']) => void
  stopResponse: (conversationId: string) => void
  retryResponse: (conversationId: string) => void
  deleteConversation: (conversationId: string) => Promise<void>
}

type ChatCompactionState =
  | { status: 'pending'; requestId: string; error?: string }
  | { status: 'accepted' }
  | { status: 'cancelled' }
  | { status: 'failed'; message: string }

type ChatCompactionsStore = {
  states: ReadonlyMap<string, ChatCompactionState>
  compactingConversationIds: ReadonlySet<string>
  startCompaction: (conversationId: string) => Promise<void>
  cancelCompaction: (conversationId: string) => Promise<void>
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
  awaitingApprovalIds: ReadonlySet<string>
  queues: ReadonlyMap<string, FollowUpQueueView>
  responseControl: ChatResponseControl
  compactions: ChatCompactionsStore
  contextEstimates: ReadonlyMap<string, ContextMeasurement>
}

function useChatSessions(): ChatSessionsStore {
  const {
    responses,
    respondingConversationIds,
    getResponse,
    setResponseState: onResponseState,
    settleResponse: onResponseSettled
  } = useChatResponses()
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
  // Keep sessions alive across selection changes so background responses can continue.
  const sessionsRef = React.useRef(new Map<string, ChatSession>())
  const [awaitingApprovalIds, setAwaitingApprovalIds] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  const [queues, setQueues] = React.useState<ReadonlyMap<string, FollowUpQueueView>>(
    () => new Map()
  )
  const compactionsRef = React.useRef(new Map<string, ChatCompactionState>())
  const [compactionStates, setCompactionStates] = React.useState<
    ReadonlyMap<string, ChatCompactionState>
  >(() => new Map())
  const [compactingConversationIds, setCompactingConversationIds] = React.useState<
    ReadonlySet<string>
  >(() => new Set())
  const publishCompaction = React.useCallback((id: string, state: ChatCompactionState): void => {
    compactionsRef.current.set(id, state)
    setCompactionStates(new Map(compactionsRef.current))
    setCompactingConversationIds((current) => {
      const pending = state.status === 'pending'
      if (current.has(id) === pending) return current
      const next = new Set(current)
      if (pending) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])
  const startCompaction = React.useCallback(
    async (id: string): Promise<void> => {
      const instance = sessionsRef.current.get(id)
      if (compactionsRef.current.get(id)?.status === 'pending') return
      if (
        instance?.stopping ||
        instance?.deleting ||
        isActiveChatResponse(getResponse(id) ?? { status: 'idle' })
      )
        return
      const requestId = crypto.randomUUID()
      publishCompaction(id, { status: 'pending', requestId })
      try {
        const outcome = await window.api.sessions.compact({ sessionId: id, requestId })
        const current = compactionsRef.current.get(id)
        if (current?.status !== 'pending' || current.requestId !== requestId) return
        publishCompaction(
          id,
          outcome.status === 'failed'
            ? { status: 'failed', message: outcome.message }
            : { status: outcome.status }
        )
      } catch (error) {
        const current = compactionsRef.current.get(id)
        if (current?.status !== 'pending' || current.requestId !== requestId) return
        publishCompaction(id, {
          status: 'failed',
          message:
            error instanceof Error
              ? `Could not summarize this conversation. ${error.message} Your messages remain intact. Use /compact to try again.`
              : 'Could not summarize this conversation. Your messages remain intact. Use /compact to try again.'
        })
      }
    },
    [getResponse, publishCompaction]
  )
  const cancelCompaction = React.useCallback(
    async (id: string): Promise<void> => {
      const current = compactionsRef.current.get(id)
      if (current?.status !== 'pending') return
      try {
        await window.api.sessions.cancelCompact({ sessionId: id, requestId: current.requestId })
        // The compact result owns terminal state: cancellation may race durable acceptance.
      } catch {
        const latest = compactionsRef.current.get(id)
        if (latest?.status !== 'pending' || latest.requestId !== current.requestId) return
        publishCompaction(id, {
          ...latest,
          error:
            'Could not confirm summary cancellation. Try Cancel summary again or wait for the summary to finish.'
        })
      }
    },
    [publishCompaction]
  )

  const getSession = React.useCallback((conversationId: string): ChatSessionView | undefined => {
    const instance = sessionsRef.current.get(conversationId)
    return instance && toSessionView(instance)
  }, [])

  const removeSession = React.useCallback((conversationId: string): void => {
    sessionsRef.current.delete(conversationId)
    setQueues((current) => {
      if (!current.has(conversationId)) return current
      const next = new Map(current)
      next.delete(conversationId)
      return next
    })
    const hadCompaction = compactionsRef.current.delete(conversationId)
    if (hadCompaction) setCompactionStates(new Map(compactionsRef.current))
    setCompactingConversationIds((current) => {
      if (!hadCompaction || !current.has(conversationId)) return current
      const next = new Set(current)
      next.delete(conversationId)
      return next
    })
    if (contextEstimatesRef.current.delete(conversationId)) {
      setContextEstimates(new Map(contextEstimatesRef.current))
    }
  }, [])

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
        compactionsRef.current.get(conversationId)?.status === 'pending' ||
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
    [getResponse, onResponseState, onResponseSettled]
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

      const transcript: ConversationTranscriptSource = {
        conversationId,
        [transcriptSourceBrand]: true
      }
      const session: ChatSession = {
        steering,
        approvals,
        queue,
        conversation,
        transcript,
        chat,
        transport,
        project,
        recovery,
        recoveryRevision: 0,
        ...selection
      }
      sessionsRef.current.set(conversationId, session)
      transcriptChats.set(transcript, session)
      const initialQueue = queue.snapshot()
      setQueues((current) => new Map(current).set(conversationId, initialQueue))
      if (recovery)
        onResponseState({
          status: 'error',
          conversationId,
          message: recovery.blockedReason ?? recovery.failure.message,
          canRetry: recovery.canRetry,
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
    (conversationId: string, parts: MicoUIMessage['parts'], followUpId?: string): boolean => {
      const instance = sessionsRef.current.get(conversationId)
      const current = getResponse(conversationId)
      if (
        !instance ||
        instance.stopping ||
        instance.deleting ||
        compactionsRef.current.get(conversationId)?.status === 'pending' ||
        (current && isActiveChatResponse(current))
      )
        return false
      instance.recoveryRevision = (instance.recoveryRevision ?? 0) + 1
      instance.recovery = null
      instance.recoveryNeedsRefresh = false
      instance.retryInProgress = false
      setContextEstimate(conversationId, null)
      onResponseState({ status: 'submitted', conversationId })
      if (followUpId) instance.queue.dispatch(followUpId)
      void instance.chat.sendMessage({ parts }, followUpId ? { body: { followUpId } } : undefined)
      return true
    },
    [getResponse, onResponseState, setContextEstimate]
  )

  // Defer dispatch until the SDK has released its previous stream. Read live state again
  // because a save, stop, navigation or duplicate effect may have won the race.
  React.useEffect(() => {
    for (const [id, view] of queues) {
      if (!view.items.length || isActiveChatResponse(getResponse(id) ?? { status: 'idle' }))
        continue
      const instance = sessionsRef.current.get(id)
      const head = instance?.queue.next()
      if (head) sendMessage(id, [{ type: 'text', text: head.text }], head.id)
    }
  }, [queues, responses, compactionStates, getResponse, sendMessage])

  const queueFirstMessage = React.useCallback(
    (conversationId: string, parts: MicoUIMessage['parts']): void => {
      const instance = sessionsRef.current.get(conversationId)
      if (!instance) return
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
        compactionsRef.current.get(conversationId)?.status === 'pending'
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
    [getResponse, onResponseState, refreshRecovery, setContextEstimate]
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
      if (compactionsRef.current.get(conversationId)?.status === 'pending')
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
    [getResponse, removeSession, stopResponse]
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

  const compactions = React.useMemo<ChatCompactionsStore>(
    () => ({
      states: compactionStates,
      compactingConversationIds,
      startCompaction,
      cancelCompaction
    }),
    [compactionStates, compactingConversationIds, startCompaction, cancelCompaction]
  )

  return React.useMemo<ChatSessionsStore>(
    () => ({
      actions,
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

export {
  type ChatCompactionState,
  type ChatCompactionsStore,
  type ChatSessionActions,
  type ChatSessionView,
  type ChatSessionsStore,
  type ConversationTranscriptSource,
  type PendingApprovalsView,
  useChatSessions,
  usePendingApprovals,
  useTurnSteering,
  useConversationTranscript
}
