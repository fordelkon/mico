import { Chat } from '@ai-sdk/react'
import type {
  ApprovalMode,
  ChatMessage,
  ContextMeasurement,
  SandboxMode,
  SessionRecovery,
  SteeringReceipt,
  ThinkingSelection
} from '@mico/protocol'
import { desktopApi } from '@renderer/api'
import { ElectronChatTransport } from '@renderer/services/ai-transport/electron-chat-transport'
import { getSessionModes } from '@renderer/stores'
import type { Conversation, MicoUIMessage } from '@renderer/types/chat'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import type { FollowUp } from '@shared/ipc/schemas/follow-ups'
import {
  type ConversationTranscriptSource,
  createTranscriptSource,
  toUiMessages
} from './conversation-transcript'
import { FollowUpQueue, type FollowUpQueueView } from './follow-up-queue'
import { PendingApprovalStore } from './pending-approvals'
import { TurnSteering } from './turn-steering'
import type { ChatCompactionsStore, ChatResponseUpdate } from './use-chat-activity'

type SessionRequestConfig = {
  modelEntryId: string | null
  thinkingEffort: ThinkingSelection | null
  sandboxMode: SandboxMode
  approvalMode: ApprovalMode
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
  sandboxMode: SandboxMode
  approvalMode: ApprovalMode
  recovery?: SessionRecovery | null
  recoveryRevision?: number
  recoveryNeedsRefresh?: boolean
  retryInProgress?: boolean
  restoreDraft?: (conversationId: string) => void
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
      sandboxMode: instance.sandboxMode,
      approvalMode: instance.approvalMode
    }
  }
}

type CreateChatSessionInstanceDeps = {
  sessionsMap: Map<string, ChatSession>
  getResponse: (conversationId: string) => ChatResponseUpdate | undefined
  onResponseState: (next: ChatResponseUpdate) => void
  onResponseSettled: (conversationId: string) => void
  onQueuePublish: (conversationId: string, queue: FollowUpQueue, view: FollowUpQueueView) => void
  onApprovalPendingChange: (
    conversationId: string,
    approvals: PendingApprovalStore,
    pending: boolean
  ) => void
  setContextEstimate: (conversationId: string, measurement: ContextMeasurement | null) => void
  refreshRecovery: (conversationId: string, admissionError?: string) => Promise<void>
}

type CreateChatSessionInstanceArgs = {
  conversation: Conversation
  messages: ChatMessage[]
  selection: SessionRequestConfig
  project: WorkspaceProject | null
  recovery?: SessionRecovery | null
  followUps: FollowUp[]
  receipts: SteeringReceipt[]
}

function createChatSessionInstance(
  args: CreateChatSessionInstanceArgs,
  deps: CreateChatSessionInstanceDeps
): ChatSession {
  const { conversation, messages, selection, project, recovery, followUps, receipts } = args
  const {
    sessionsMap,
    getResponse,
    onResponseState,
    onResponseSettled,
    onQueuePublish,
    onApprovalPendingChange,
    setContextEstimate,
    refreshRecovery
  } = deps
  const conversationId = conversation.id

  const queue = new FollowUpQueue(conversationId, followUps, (view) => {
    onQueuePublish(conversationId, queue, view)
  })
  const steering = new TurnSteering(conversationId, receipts)
  const approvals = new PendingApprovalStore({
    onHasPendingChange: (pending) => {
      onApprovalPendingChange(conversationId, approvals, pending)
    }
  })

  // A host cancellation closes the SDK stream normally. Resolve optimistic
  // queued text against the journal once that stream has drained.
  let cancelledByHost = false
  const transport = new ElectronChatTransport(desktopApi.chat, {
    sessionId: conversationId,
    onRequestChange: steering.setRequest,
    onSteering: steering.receive,
    onApproval: (event) => {
      if (sessionsMap.get(conversationId)?.transport !== transport) return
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
      const instance = sessionsMap.get(conversationId)
      if (instance?.transport !== transport) return
      instance.restoreDraft?.(conversationId)
      instance.restoreDraft = undefined
    },
    getRetryRunId: () => sessionsMap.get(conversationId)?.recovery?.runId,
    getThinkingEffort: () => sessionsMap.get(conversationId)?.thinkingEffort ?? 'default',
    getExecutionModes: () => {
      const instance = sessionsMap.get(conversationId)
      return getSessionModes(conversationId, {
        sandboxMode: instance?.sandboxMode ?? 'workspace-write',
        approvalMode: instance?.approvalMode ?? 'ask'
      })
    },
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
      } else if (currentResponse.status === 'submitted' || currentResponse.status === 'retrying') {
        onResponseState({ status: 'streaming', conversationId })
      }
    },
    onContextMeasurement: (measurement) => {
      const instance = sessionsMap.get(conversationId)
      if (instance?.transport !== transport) return
      instance.restoreDraft = undefined
      if (!instance.retryInProgress && measurement.modelEntryId)
        instance.modelEntryId ??= measurement.modelEntryId
      setContextEstimate(conversationId, measurement)
    }
  })

  const chat = new Chat<MicoUIMessage>({
    id: conversationId,
    messages: toUiMessages(messages, receipts, {
      conversationId,
      branchId: conversation.branchId
    }),
    transport,
    onFinish: ({ isError, isAbort, isDisconnect }) => {
      if (!sessionsMap.get(conversationId)?.stopping) steering.reconcile()
      const interrupted = isAbort || isDisconnect || cancelledByHost
      if (!interrupted) session.restoreDraft = undefined
      cancelledByHost = false
      if (!isError && !sessionsMap.get(conversationId)?.stopping) {
        const wasQueued = interrupted && queue.reconcile()
        if (!interrupted) queue.finish()
        if (wasQueued || (interrupted && chat.messages.at(-1)?.role === 'user')) {
          onResponseState({ status: 'settling', conversationId })
          void refreshRecovery(conversationId)
        } else onResponseSettled(conversationId)
      }
    },
    onError: (error) => {
      const instance = sessionsMap.get(conversationId)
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
  return session
}

export {
  type ChatResponseControl,
  type ChatSession,
  type ChatSessionActions,
  type ChatSessionsStore,
  type ChatSessionView,
  createChatSessionInstance,
  type SessionRequestConfig,
  toSessionView
}
