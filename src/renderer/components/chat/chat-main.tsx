import { Alert, Button } from '@mico/ui'
import {
  type ChatActiveSessionSlice,
  type ChatCompactionState,
  type ChatCompactionsStore,
  type ChatResponseSlice,
  usePendingApprovals
} from '@renderer/hooks/chat'
import { COMPACT_SIDEBAR_BREAKPOINT_QUERY, MIN_CHAT_COLUMN_WIDTH } from '@renderer/lib'
import {
  loadSessionSubagents,
  syncBubbledSubagentApprovals,
  useProjectRunningTerminalCount
} from '@renderer/stores'
import { CircleAlertIcon } from 'lucide-react'
import * as React from 'react'
import { ChatHeader } from './chat-header'
import { ChatCompactionStatus, SteeringFeedback, TranscriptSkeleton } from './chat-status-rows'
import { ChatApproval } from './composer/chat-approval'
import { ChatComposer } from './composer/chat-composer'
import { chatComposerDrafts } from './composer/draft/composer-drafts'
import { FollowUpPanel } from './composer/follow-up-panel'
import { SubagentsStatusBar } from './composer/subagents-status-bar'
import { ContextReport } from './conversation/context-report'
import { ToolRecovery } from './conversation/tool-recovery'
import { EmptyConversation } from './empty-conversation'
import { SubscribedWorkspaceDock } from './subscribed-workspace-dock'
import { useChatDockLayout } from './use-chat-dock-layout'
import { useWorkspaceExternalApps } from './workspace-dock/external-app-menu'
import './chat-main.css'

const SubscribedChatMessageList = React.lazy(async () => {
  const module = await import('./conversation/chat-message-list')
  return { default: module.SubscribedChatMessageList }
})

type ChatMainProps = {
  onConfigureProvider?: () => void
  loadingTitle?: string
  reloadConversation?: (id: string) => void
  session: ChatActiveSessionSlice
  responses: ChatResponseSlice
  compactions: ChatCompactionsStore
}

// Pause keyboard shortcuts and effects in the parent while keeping its scroll
// position and draft mounted when an agent takes over the chat area.
function MainChatColumn({
  hidden,
  docked,
  children
}: {
  hidden: boolean
  docked: boolean
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <React.Activity mode={hidden ? 'hidden' : 'visible'}>
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        style={docked ? { minWidth: `min(${MIN_CHAT_COLUMN_WIDTH}px, 100%)` } : undefined}
      >
        {children}
      </div>
    </React.Activity>
  )
}

function ChatMain({
  onConfigureProvider,
  loadingTitle,
  session,
  responses,
  compactions,
  reloadConversation
}: ChatMainProps): React.JSX.Element {
  const {
    isTurnActive: isActiveResponse,
    composerMode,
    errorMessage,
    retry,
    sendMessage
  } = responses
  const { startCompaction } = compactions
  const externalApps = useWorkspaceExternalApps()
  const { openInApp, preferredEditor, preferredTerminal } = externalApps
  const scrollToEndRef = React.useRef<(() => void) | null>(null)
  const chatPaperRef = React.useRef<HTMLDivElement | null>(null)
  // Hide only the acknowledged state object. A newly published outcome becomes
  // visible even when its message matches an earlier dismissed failure.
  const [dismissedCompactions, setDismissedCompactions] = React.useState<
    ReadonlyMap<string, ChatCompactionState>
  >(() => new Map())
  const conversationId = session.activeConversation?.id
  const draftBranchId = session.activeConversation?.branchId
  const branchKey = JSON.stringify([conversationId, draftBranchId])
  const activeProjectId = session.activeProject?.id ?? null
  const switching =
    !!session.pendingConversationId && session.pendingConversationId !== conversationId
  const hasWorkspaceDock = !switching && Boolean(conversationId || activeProjectId)
  const pendingApprovals = usePendingApprovals(
    isActiveResponse && conversationId ? session.transcript : null
  )
  const hasActiveApproval = isActiveResponse && pendingApprovals.pending.length > 0
  const [contextRequest, setContextRequest] = React.useState<{
    branchKey: string
    revision: number
  } | null>(null)
  const [focusAfterClose, setFocusAfterClose] = React.useState(0)

  const terminalRunningCount = useProjectRunningTerminalCount(activeProjectId)
  const {
    isNarrowViewport,
    availableWidth,
    workspaceDockOpen,
    workspaceDockTab,
    externalSelection,
    registerTriggerRef,
    openWorkspaceDock,
    openAgent,
    handleHeaderOpenTab,
    closeWorkspaceDock,
    handleDockTabChange
  } = useChatDockLayout({
    chatPaperRef,
    conversationId,
    branchKey,
    activeProjectId,
    hasWorkspaceDock
  })

  // Mirror active turn subagent approvals into the headless subagent store for the Agents tab.
  React.useEffect(() => {
    if (!conversationId) return
    syncBubbledSubagentApprovals(conversationId, isActiveResponse ? pendingApprovals.pending : [])
    return () => {
      syncBubbledSubagentApprovals(conversationId, [])
    }
  }, [conversationId, isActiveResponse, pendingApprovals.pending])

  // Preload persisted subagent runs on conversation open/switch so header badges and
  // SubagentsStatusBar hydrate immediately without requiring the Agents tab to open first.
  React.useEffect(() => {
    if (!conversationId) return
    void loadSessionSubagents(conversationId).catch(() => undefined)
  }, [conversationId])

  if (contextRequest && contextRequest.branchKey !== branchKey) setContextRequest(null)
  React.useLayoutEffect(() => {
    if (contextRequest) scrollToEndRef.current?.()
  }, [contextRequest])

  const closeContext = (): void => {
    setContextRequest(null)
    setFocusAfterClose((key) => key + 1)
  }

  const openExternalFile = React.useMemo(() => {
    if (!activeProjectId || !preferredEditor) return undefined
    return (relativePath: string): void => {
      void openInApp(activeProjectId, preferredEditor.id, relativePath)
    }
  }, [activeProjectId, openInApp, preferredEditor])

  const openExternalTerminal = React.useMemo(() => {
    if (!activeProjectId || !preferredTerminal) return undefined
    return (): void => {
      void openInApp(activeProjectId, preferredTerminal.id)
    }
  }, [activeProjectId, openInApp, preferredTerminal])

  const contextReport = contextRequest && (
    <ContextReport
      key={contextRequest.revision}
      conversationId={conversationId}
      isResponding={isActiveResponse}
      measurement={responses.contextMeasurement}
      selectedModelEntryId={session.selectedModelEntryId}
      onClose={closeContext}
      onOpenInspector={conversationId ? () => openWorkspaceDock('context') : undefined}
    />
  )
  const compactionState = conversationId ? compactions.states.get(conversationId) : undefined
  const isCompacting = Boolean(
    conversationId && compactions.compactingConversationIds.has(conversationId)
  )
  const compactionStatus =
    compactionState &&
    conversationId &&
    dismissedCompactions.get(conversationId) !== compactionState ? (
      <ChatCompactionStatus
        canRetry={!isActiveResponse}
        state={compactionState}
        onCancel={() => void compactions.cancelCompaction(conversationId)}
        onDismiss={() =>
          setDismissedCompactions((current) =>
            new Map(current).set(conversationId, compactionState)
          )
        }
        onRetry={() => void compactions.startCompaction(conversationId)}
      />
    ) : undefined

  const handleSend = React.useCallback(
    async (content: Parameters<ChatResponseSlice['sendMessage']>[0]): Promise<boolean> => {
      // Keep the jump scoped to the conversation that submitted the draft.
      const scrollToEnd = scrollToEndRef.current
      const sent = await sendMessage({
        ...content,
        restoreDraft: chatComposerDrafts.captureDraftRecovery(conversationId, draftBranchId)
      })
      if (sent) {
        setContextRequest((current) => (current === contextRequest ? null : current))
        scrollToEnd?.()
      }
      return sent
    },
    [sendMessage, contextRequest, conversationId, draftBranchId]
  )

  const handleCompact = conversationId
    ? () => {
        setContextRequest(null)
        void startCompaction(conversationId)
      }
    : undefined

  const composer = (
    <ChatComposer
      key={draftBranchId ?? 'main'}
      approval={
        session.activeConversation && session.transcript ? (
          <ChatApproval
            key={session.activeConversation.id}
            agentsTabOpen={workspaceDockOpen && workspaceDockTab === 'agents'}
            isActive={isActiveResponse}
            isNarrowViewport={isNarrowViewport}
            sessionId={session.activeConversation.id}
            source={session.transcript}
            onOpenAgent={openAgent}
          />
        ) : undefined
      }
      canAddProject={!session.activeConversation}
      onConfigureProvider={onConfigureProvider}
      projectUnavailable={!session.activeConversation && session.activeProject?.available === false}
      stopState={
        responses.response.status === 'settling'
          ? 'stopping'
          : responses.response.status === 'error' && responses.response.stopFailed
            ? 'failed'
            : undefined
      }
      draftBranchId={draftBranchId}
      draftConversationId={conversationId}
      focusKey={session.composerFocusKey + focusAfterClose}
      hasActiveApproval={hasActiveApproval}
      mode={composerMode}
      approvalMode={session.approvalMode}
      sandboxMode={session.sandboxMode}
      projectId={session.activeProject?.id ?? null}
      projectLabel={session.activeProject?.name ?? null}
      projectPath={session.activeProject?.rootPath ?? null}
      projects={session.projects}
      reasoningCapabilities={session.reasoningCapabilities}
      selectedModelEntryId={session.activeConversation ? session.selectedModelEntryId : undefined}
      selectSessionModel={session.activeConversation ? session.setSessionModelEntry : undefined}
      thinkingEffort={session.thinkingEffort}
      onAddProject={session.addProjectToNewChat}
      onCompact={handleCompact}
      onContext={() =>
        setContextRequest((current) => ({ branchKey, revision: (current?.revision ?? 0) + 1 }))
      }
      onExecutionModesChange={session.setExecutionModes}
      onModelSelected={session.refreshCapabilities}
      onProjectSelected={session.selectProjectForNewChat}
      onProjectsRefresh={session.refreshProjects}
      onQueue={responses.followUps?.add}
      onSend={handleSend}
      onSteer={responses.steering?.submit}
      onStop={responses.stopResponse}
      onThinkingEffortChange={session.setThinkingEffort}
    />
  )

  const isConversationOpen = Boolean(session.activeConversation)
  const showDesktopDock = Boolean(hasWorkspaceDock && workspaceDockOpen && !isNarrowViewport)
  const [expandedAgentChat, setExpandedAgentChat] = React.useState<string | null>(null)
  const agentChatOpen = showDesktopDock && workspaceDockTab === 'agents'
  const agentChatExpanded = agentChatOpen && expandedAgentChat === branchKey
  if (expandedAgentChat && !agentChatExpanded) setExpandedAgentChat(null)
  const canCompact = Boolean(handleCompact && !isActiveResponse && !isCompacting)
  const handleInspectContext = React.useCallback((): void => {
    openWorkspaceDock('context')
  }, [openWorkspaceDock])

  if (switching) {
    return (
      <div
        ref={chatPaperRef}
        className="chat-paper paper-canvas flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        <div
          className="workspace-header-safe flex h-12 shrink-0 items-center border-b border-border-hairline px-4 text-[13px] font-medium text-text-primary sm:px-5"
          role="status"
        >
          <span className="truncate">{loadingTitle ?? 'Opening conversation…'}</span>
        </div>
        <TranscriptSkeleton />
      </div>
    )
  }

  const failedId = session.failedConversationId
  return (
    <div
      ref={chatPaperRef}
      className="chat-paper paper-canvas flex min-h-0 flex-1 flex-row overflow-hidden"
      data-workspace-dock-open={showDesktopDock ? 'true' : undefined}
      onKeyDown={(event) => {
        if (
          contextRequest &&
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          !event.nativeEvent.isComposing
        ) {
          event.preventDefault()
          closeContext()
        }
      }}
    >
      <MainChatColumn hidden={agentChatExpanded} docked={showDesktopDock}>
        {session.activationError && (
          <div className="mx-auto w-full max-w-[calc(var(--chat-column-max-width,48rem)+2rem)] px-4 pt-3 sm:max-w-[calc(var(--chat-column-max-width,48rem)+3rem)] sm:px-6">
            <Alert
              className="flex items-center gap-2.5 rounded-xl py-2 pr-3 pl-4 text-xs"
              ink={false}
              seed="chat-activation-error"
              variant="destructive"
            >
              <span aria-hidden="true" className="flex shrink-0 items-center">
                <CircleAlertIcon className="size-3.5" />
              </span>
              <p className="min-w-0 flex-1 leading-snug">{session.activationError}</p>
              {failedId && (
                <Button
                  ink={false}
                  size="xs"
                  type="button"
                  variant="outline"
                  onClick={() => session.selectConversation(failedId)}
                >
                  Retry
                </Button>
              )}
            </Alert>
          </div>
        )}

        <ChatHeader
          activeTab={workspaceDockTab}
          busy={isActiveResponse || isCompacting}
          contextMeasurement={responses.contextMeasurement}
          dockOpen={workspaceDockOpen}
          externalApps={externalApps}
          reloadConversation={reloadConversation}
          session={session}
          showDesktopDock={showDesktopDock}
          terminalRunningCount={terminalRunningCount}
          onOpenTab={handleHeaderOpenTab}
          onRegisterTrigger={registerTriggerRef}
        />

        {session.activeConversation ? (
          <div
            key={session.activeConversation.id}
            className="chat-paper__conversation flex min-h-0 flex-1"
          >
            {session.transcript && (
              <React.Suspense fallback={<TranscriptSkeleton />}>
                <SubscribedChatMessageList
                  conversationId={session.activeConversation.id}
                  errorMessage={errorMessage}
                  failureCode={responses.failureCode}
                  isResponding={isActiveResponse}
                  isThinkingEnabled={session.thinkingEffort !== 'none'}
                  receipts={responses.steering?.receipts}
                  retry={retry}
                  scrollToEndRef={scrollToEndRef}
                  source={session.transcript}
                  status={
                    <>
                      {contextReport}
                      {compactionStatus}
                      {conversationId && responses.toolRecovery && (
                        <ToolRecovery
                          key={conversationId}
                          sessionId={conversationId}
                          onResolved={responses.toolRecovery}
                        />
                      )}
                    </>
                  }
                  onInspectContext={handleInspectContext}
                  onOpenAgent={openAgent}
                  onRetry={responses.canRetry ? responses.retryResponse : undefined}
                />
              </React.Suspense>
            )}
          </div>
        ) : (
          <div
            className={
              contextReport
                ? 'flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-4 pt-4'
                : 'flex min-h-0 flex-[0.9_1_auto] flex-col items-center overflow-y-auto px-4 sm:px-6'
            }
          >
            <div className="mt-auto w-full">
              {contextReport ?? (
                <EmptyConversation projectLabel={session.activeProject?.name ?? null} />
              )}
            </div>
          </div>
        )}

        <div
          className="chat-bottom-dock flex w-full shrink-0 flex-col"
          data-conversation-open={isConversationOpen ? 'true' : undefined}
        >
          {isConversationOpen ? (
            <div className="flex w-full flex-col gap-2">
              <SubagentsStatusBar
                conversationId={conversationId}
                onOpenAgent={openAgent}
                onOpenAgentsTab={() => openWorkspaceDock('agents')}
              />
              {responses.steering && <SteeringFeedback steering={responses.steering} />}
              {responses.followUps && (
                <FollowUpPanel
                  key={`queue-${conversationId}`}
                  compact={hasActiveApproval}
                  disabled={composerMode === 'disabled'}
                  queue={responses.followUps}
                />
              )}
            </div>
          ) : null}
          {composer}
        </div>
        {isConversationOpen || contextReport ? null : (
          <div aria-hidden="true" className="min-h-0 flex-[1.3_1_0%]" />
        )}
      </MainChatColumn>

      {hasWorkspaceDock && (
        <SubscribedWorkspaceDock
          key={branchKey}
          activeTab={workspaceDockTab}
          agentChat={
            agentChatOpen
              ? {
                  expanded: agentChatExpanded,
                  toggle: () => setExpandedAgentChat(agentChatExpanded ? null : branchKey)
                }
              : undefined
          }
          availableWidth={availableWidth}
          canCompact={canCompact}
          contextMeasurement={responses.contextMeasurement}
          externalEditorLabel={preferredEditor?.name}
          externalSelection={externalSelection}
          externalTerminalLabel={preferredTerminal?.name}
          isNarrowViewport={isNarrowViewport}
          isResponding={isActiveResponse}
          open={workspaceDockOpen}
          projectId={session.activeProject?.id ?? null}
          projectRootPath={session.activeProject?.rootPath ?? null}
          sessionId={session.activeConversation?.id ?? ''}
          source={session.transcript}
          terminalRunningCount={terminalRunningCount}
          onClose={() => closeWorkspaceDock({ restoreFocus: true })}
          onCompact={handleCompact}
          onOpenExternalFile={openExternalFile}
          onOpenExternalTerminal={openExternalTerminal}
          onRespondApproval={pendingApprovals.respond}
          onTabChange={handleDockTabChange}
        />
      )}
    </div>
  )
}

export { ChatMain, COMPACT_SIDEBAR_BREAKPOINT_QUERY, MIN_CHAT_COLUMN_WIDTH }
