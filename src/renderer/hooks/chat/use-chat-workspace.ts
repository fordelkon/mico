import type { ChatDocumentPart, ChatSkillInvocationPart, ContextMeasurement } from '@mico/protocol'
import { desktopApi, getDesktopApi, useIpcEvent } from '@renderer/api'
import { useSessionContextMeasurement } from '@renderer/stores'
import {
  type ChatResponseState,
  type ChatRetryState,
  IDLE_CHAT_RESPONSE,
  isActiveChatResponse,
  type MicoUIMessage
} from '@renderer/types/chat'
import * as React from 'react'
import { useTurnSteering } from './conversation-transcript'
import type { FollowUpQueueView } from './follow-up-queue'
import { type ChatActiveSessionSlice, useActiveSession } from './use-active-session'
import type { ChatCompactionsStore } from './use-chat-activity'
import { useChatSessions } from './use-chat-sessions'
import { useConversationList } from './use-conversation-list'

type ChatSendInput = {
  text: string
  documents: ChatDocumentPart[]
  skillInvocation?: ChatSkillInvocationPart['data']
  restoreDraft?: (conversationId: string) => void
}

/** Response control for the workspace: state, and the actions that drive it. */
type ChatResponseSlice = {
  steering?: ReturnType<typeof useTurnSteering>
  followUps?: FollowUpQueueView
  response: ChatResponseState
  contextMeasurement?: ContextMeasurement
  respondingConversationIds: ReadonlySet<string>
  isTurnActive: boolean
  composerMode: 'send' | 'stop' | 'disabled'
  errorMessage?: string
  failureCode?: Extract<ChatResponseState, { status: 'error' }>['failureCode']
  retry?: ChatRetryState
  canRetry: boolean
  toolRecovery?: () => void
  sendMessage: (content: ChatSendInput) => Promise<boolean>
  retryResponse: () => void
  stopResponse: () => void
}

type ChatWorkspace = {
  awaitingApprovalIds: ReadonlySet<string>
  conversations: ReturnType<typeof useConversationList>['conversations']
  isLoadingConversations: boolean
  reloadConversation: (id: string) => void
  registerTaskConversation: (id: string) => Promise<void>
  renameConversation: (conversationId: string, title: string) => Promise<void>
  deleteConversation: (conversationId: string) => Promise<void>
  compactions: ChatCompactionsStore
  session: ChatActiveSessionSlice
  responses: ChatResponseSlice
}

type ChatWorkspaceOptions = {
  /**
   * Subscribe the caller to live `context-measurement` updates. Leaf UI surfaces
   * (`ChatHeader`, `ContextReport`, `SubscribedWorkspaceDock`, `UsageSettings`)
   * subscribe directly to `useSessionContextMeasurement`, so the top-level shell
   * can pass `false` to avoid whole-app re-renders on every LLM step.
   */
  readonly subscribeContextMeasurement?: boolean
}

/**
 * Composes the workspace's slices — conversation list, active session, response
 * control — and owns only the orchestration that spans them: sending a message
 * across session creation, stopping and retrying responses, deleting
 * conversations, and relaying generated titles.
 */
function useChatWorkspaceState(options?: ChatWorkspaceOptions): ChatWorkspace {
  const sessions = useChatSessions()
  const {
    responses,
    respondingConversationIds,
    sendMessage: sendSessionMessage,
    queueFirstMessage,
    stopResponse: stopSessionResponse,
    retryResponse: retrySessionResponse,
    deleteConversation: deleteSession
  } = sessions.responseControl
  const conversationList = useConversationList()
  const {
    addConversation,
    applyConversationTitle,
    conversations,
    isLoading: isLoadingConversationList,
    removeConversation,
    touchConversationActivity
  } = conversationList
  const { getSession, updateConversationTitle } = sessions.actions
  const activeSessionSlice = useActiveSession({ sessions: sessions.actions, addConversation })
  const {
    activeSession,
    createNewSession,
    closeSessionIfActive,
    isLoadingProjects,
    isCurrentSelection
  } = activeSessionSlice

  const isLoadingConversations = isLoadingConversationList || isLoadingProjects
  const activeConversation = React.useMemo(
    () =>
      activeSession
        ? (conversations.find(({ id }) => id === activeSession.conversationId) ?? null)
        : null,
    [activeSession, conversations]
  )
  const session = React.useMemo<ChatActiveSessionSlice>(() => {
    const {
      createNewSession: _createNewSession,
      isLoadingProjects: _isLoadingProjects,
      isCurrentSelection: _isCurrentSelection,
      reloadIfActive: _reloadIfActive,
      closeSessionIfActive: _closeSessionIfActive,
      ...publicSessionSlice
    } = activeSessionSlice
    return { ...publicSessionSlice, activeConversation }
  }, [activeConversation, activeSessionSlice])
  const isCreatingSessionRef = React.useRef(false)
  const { forgetIdleSession, refreshRecovery } = sessions
  const { reloadIfActive } = activeSessionSlice
  const reloadConversation = React.useCallback(
    (id: string): void => {
      if (forgetIdleSession(id)) reloadIfActive(id)
    },
    [forgetIdleSession, reloadIfActive]
  )
  const registerTaskConversation = React.useCallback(
    async (id: string): Promise<void> => {
      const summary = (await desktopApi.sessions.list()).find((item) => item.id === id)
      if (!summary) return
      const { title, projectId, cwd, lastActivityAt, branchId } = summary
      addConversation({ id, title, projectId, cwd, lastActivityAt, branchId })
    },
    [addConversation]
  )

  useIpcEvent(getDesktopApi()?.sessions?.onTitleUpdated, ({ sessionId, title }) => {
    applyConversationTitle(sessionId, title)
    updateConversationTitle(sessionId, title)
  })

  const sendMessage = React.useCallback(
    async ({ text, documents, skillInvocation, restoreDraft }: ChatSendInput): Promise<boolean> => {
      if (!isCurrentSelection() || (!text.trim() && !documents.length)) return false

      const existingSession = activeSession ? getSession(activeSession.conversationId) : undefined
      if (activeSession && !existingSession) return false
      const parts: MicoUIMessage['parts'] = []
      if (text.trim()) parts.push({ type: 'text', text })
      for (const document of documents) parts.push({ type: 'data-document', data: document })
      if (skillInvocation) parts.push({ type: 'data-skill-invocation', data: skillInvocation })

      if (existingSession) {
        const sent = sendSessionMessage(existingSession.conversation.id, parts, restoreDraft)
        if (sent) touchConversationActivity(existingSession.conversation.id, Date.now())
        return sent
      }

      if (isCreatingSessionRef.current) return false

      isCreatingSessionRef.current = true
      try {
        const conversation = await createNewSession()
        addConversation(conversation)
        queueFirstMessage(conversation.id, parts, restoreDraft)
        return true
      } finally {
        isCreatingSessionRef.current = false
      }
    },
    [
      createNewSession,
      isCurrentSelection,
      activeSession,
      addConversation,
      sendSessionMessage,
      getSession,
      queueFirstMessage,
      touchConversationActivity
    ]
  )

  const stopResponse = React.useCallback((): void => {
    if (activeSession && isCurrentSelection()) stopSessionResponse(activeSession.conversationId)
  }, [activeSession, isCurrentSelection, stopSessionResponse])

  const retryResponse = React.useCallback((): void => {
    if (activeSession && isCurrentSelection()) retrySessionResponse(activeSession.conversationId)
  }, [activeSession, isCurrentSelection, retrySessionResponse])

  const renameConversation = React.useCallback(
    async (conversationId: string, title: string): Promise<void> => {
      const trimmedTitle = title.trim()
      if (!trimmedTitle) return

      try {
        const summary = await desktopApi.sessions.rename({
          sessionId: conversationId,
          title: trimmedTitle
        })
        applyConversationTitle(conversationId, summary.title)
        updateConversationTitle(conversationId, summary.title)
      } catch (error) {
        throw new Error('Could not rename chat. Try again.', { cause: error })
      }
    },
    [applyConversationTitle, updateConversationTitle]
  )

  const deleteConversation = React.useCallback(
    async (conversationId: string): Promise<void> => {
      try {
        await deleteSession(conversationId)
        removeConversation(conversationId)
        closeSessionIfActive(conversationId)
      } catch (error) {
        throw new Error('Could not delete chat. Try again.', { cause: error })
      }
    },
    [closeSessionIfActive, deleteSession, removeConversation]
  )

  const response: ChatResponseState = activeSession
    ? (responses.get(activeSession.conversationId) ?? IDLE_CHAT_RESPONSE)
    : IDLE_CHAT_RESPONSE
  const isForActiveConversation =
    response.status !== 'idle' && activeConversation?.id === response.conversationId
  const isTurnActive = isActiveChatResponse(response) && isForActiveConversation
  const compactionState = activeConversation
    ? sessions.compactions.states.get(activeConversation.id)
    : undefined
  const composerMode: ChatResponseSlice['composerMode'] =
    session.pendingConversationId ||
    compactionState?.status === 'pending' ||
    (response.status === 'error' && response.stopFailed)
      ? 'disabled'
      : !isActiveChatResponse(response)
        ? 'send'
        : isTurnActive && response.status !== 'settling'
          ? 'stop'
          : 'disabled'
  const errorMessage =
    response.status === 'error' && isForActiveConversation && !response.stopFailed
      ? response.message
      : undefined
  const failureCode =
    response.status === 'error' && isForActiveConversation ? response.failureCode : undefined
  const retry = response.status === 'retrying' && isForActiveConversation ? response : undefined
  const canRetry = Boolean(
    errorMessage && response.status === 'error' && response.canRetry !== false
  )
  const steering = useTurnSteering(activeSession?.transcript)
  const toolRecovery = React.useMemo(
    () =>
      response.status === 'error' && response.needsToolReview
        ? () => {
            void refreshRecovery(response.conversationId)
          }
        : undefined,
    [refreshRecovery, response]
  )
  const followUps = activeSession ? sessions.queues.get(activeSession.conversationId) : undefined
  const subscribeContextMeasurement = options?.subscribeContextMeasurement ?? true
  const contextMeasurement = useSessionContextMeasurement(
    subscribeContextMeasurement ? activeSession?.conversationId : undefined
  )
  const responseSlice = React.useMemo(
    () => ({
      steering,
      followUps,
      response,
      isTurnActive,
      composerMode,
      errorMessage,
      failureCode,
      retry,
      canRetry,
      toolRecovery,
      contextMeasurement,
      respondingConversationIds,
      sendMessage,
      retryResponse,
      stopResponse
    }),
    [
      steering,
      followUps,
      response,
      isTurnActive,
      composerMode,
      errorMessage,
      failureCode,
      retry,
      canRetry,
      toolRecovery,
      contextMeasurement,
      respondingConversationIds,
      retryResponse,
      sendMessage,
      stopResponse
    ]
  )

  return React.useMemo<ChatWorkspace>(
    () => ({
      awaitingApprovalIds: sessions.awaitingApprovalIds,
      conversations,
      isLoadingConversations,
      reloadConversation,
      registerTaskConversation,
      compactions: sessions.compactions,
      renameConversation,
      deleteConversation,
      session,
      responses: responseSlice
    }),
    [
      sessions.awaitingApprovalIds,
      conversations,
      isLoadingConversations,
      reloadConversation,
      registerTaskConversation,
      sessions.compactions,
      renameConversation,
      deleteConversation,
      session,
      responseSlice
    ]
  )
}

export { type ChatResponseSlice, type ChatWorkspace, useChatWorkspaceState }
