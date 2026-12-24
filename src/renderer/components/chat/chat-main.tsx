import { Alert, Button, Skeleton, Spinner } from '@mico/ui'
import {
  type ChatActiveSessionSlice,
  type ChatCompactionState,
  type ChatCompactionsStore,
  type ChatResponseSlice,
  type ConversationTranscriptSource,
  useConversationTranscript
} from '@renderer/hooks/chat'
import { CheckIcon, CircleAlertIcon, CircleMinusIcon } from 'lucide-react'
import * as React from 'react'
import { ChatApproval } from './composer/chat-approval'
import { ChatComposer } from './composer/chat-composer'
import { FollowUpPanel } from './composer/follow-up-panel'
import { ProjectSelector } from './composer/project-selector'
import { ContextReport } from './conversation/context-report'
import { LatestHandoff } from './conversation/latest-handoff'
import { RunHistory } from './conversation/run-history'
import { EmptyConversation } from './empty-conversation'
import './chat-main.css'

const SubscribedChatMessageList = React.lazy(async () => {
  const module = await import('./conversation/chat-message-list')
  return { default: module.SubscribedChatMessageList }
})

type ChatMainProps = {
  session: ChatActiveSessionSlice
  responses: ChatResponseSlice
  compactions: ChatCompactionsStore
}

function ConversationRunHistory({
  sessionId,
  source
}: {
  sessionId: string
  source: ConversationTranscriptSource
}): React.JSX.Element | null {
  const { messages } = useConversationTranscript(source, { throttleMs: 250 })
  if (!messages.length) return null
  return <RunHistory sessionId={sessionId} />
}

function TranscriptSkeleton(): React.JSX.Element {
  return (
    <div
      aria-busy="true"
      aria-label="Loading messages"
      className="mx-auto flex w-full max-w-[calc(var(--chat-column-max-width,48rem)+2rem)] flex-1 flex-col gap-6 px-4 pt-6 pb-8 sm:max-w-[calc(var(--chat-column-max-width,48rem)+3rem)] sm:px-6"
    >
      <div aria-hidden="true" className="flex justify-end">
        <Skeleton className="h-10 w-56 rounded-(--radius-message) motion-reduce:animate-none" />
      </div>
      <div aria-hidden="true" className="space-y-2.5">
        <Skeleton className="h-4 w-4/5 rounded-md motion-reduce:animate-none" />
        <Skeleton className="h-4 w-full rounded-md motion-reduce:animate-none" />
        <Skeleton className="h-4 w-2/3 rounded-md motion-reduce:animate-none" />
      </div>
    </div>
  )
}

/**
 * Conversation-local compaction feedback as one compact process row in the
 * reading column's rhythm. The spinner marks only a real in-flight request;
 * settled outcomes keep their own words instead of a spinner or a fake history
 * entry, and dismissal hides only this acknowledged outcome. Failed and
 * cancelled outcomes stay actionable: retry reuses the existing compaction
 * request owner.
 */
function ChatCompactionStatus({
  state,
  canRetry,
  onCancel,
  onDismiss,
  onRetry
}: {
  state: ChatCompactionState
  canRetry: boolean
  onCancel: () => void
  onDismiss: () => void
  onRetry: () => void
}): React.JSX.Element {
  if (state.status === 'failed')
    return (
      <div className="chat-process-row" data-tone="failed" role="alert">
        <span aria-hidden="true" className="chat-process-row__node">
          <CircleAlertIcon className="size-3.5" />
        </span>
        <p className="chat-process-row__label">{state.message}</p>
        <span className="chat-process-row__actions">
          <Button
            disabled={!canRetry}
            ink={false}
            size="xs"
            type="button"
            variant="ghost"
            onClick={onRetry}
          >
            Retry summary
          </Button>
          <Button ink={false} size="xs" type="button" variant="ghost" onClick={onDismiss}>
            Dismiss
          </Button>
        </span>
      </div>
    )

  if (state.status === 'pending')
    return (
      <>
        <div className="chat-process-row" data-live="true" role="status">
          <span aria-hidden="true" className="chat-process-row__node">
            <Spinner className="size-3.5" />
          </span>
          <p className="chat-process-row__label">Summarizing conversation…</p>
          <span className="chat-process-row__actions">
            <Button ink={false} size="xs" type="button" variant="ghost" onClick={onCancel}>
              Cancel summary
            </Button>
          </span>
        </div>
        {state.error && (
          <div className="chat-process-row" data-tone="failed" role="alert">
            <span aria-hidden="true" className="chat-process-row__node">
              <CircleAlertIcon className="size-3.5" />
            </span>
            <p className="chat-process-row__label">{state.error}</p>
          </div>
        )}
      </>
    )

  return (
    <div className="chat-process-row" role="status">
      <span aria-hidden="true" className="chat-process-row__node">
        {state.status === 'accepted' ? (
          <CheckIcon className="size-3.5" />
        ) : (
          <CircleMinusIcon className="size-3.5" />
        )}
      </span>
      <p className="chat-process-row__label">
        {state.status === 'accepted' ? 'Conversation summarized.' : 'Summary cancelled.'}
      </p>
      <span className="chat-process-row__actions">
        {state.status === 'cancelled' && (
          <Button
            disabled={!canRetry}
            ink={false}
            size="xs"
            type="button"
            variant="ghost"
            onClick={onRetry}
          >
            Retry
          </Button>
        )}
        <Button ink={false} size="xs" type="button" variant="ghost" onClick={onDismiss}>
          Dismiss
        </Button>
      </span>
    </div>
  )
}

function ChatMain({ session, responses, compactions }: ChatMainProps): React.JSX.Element {
  const {
    isTurnActive: isActiveResponse,
    composerMode,
    errorMessage,
    retry,
    sendMessage
  } = responses
  const { startCompaction } = compactions
  const scrollToEndRef = React.useRef<(() => void) | null>(null)
  // Hide only the acknowledged state object. A newly published outcome becomes
  // visible even when its message matches an earlier dismissed failure.
  const [dismissedCompactions, setDismissedCompactions] = React.useState<
    ReadonlyMap<string, ChatCompactionState>
  >(() => new Map())
  const conversationId = session.activeConversation?.id
  const [contextRequest, setContextRequest] = React.useState<{
    conversationId?: string
    revision: number
  } | null>(null)
  const [focusAfterClose, setFocusAfterClose] = React.useState(0)
  if (contextRequest && contextRequest.conversationId !== conversationId) setContextRequest(null)
  React.useLayoutEffect(() => {
    if (contextRequest) scrollToEndRef.current?.()
  }, [contextRequest])
  const closeContext = (): void => {
    setContextRequest(null)
    setFocusAfterClose((key) => key + 1)
  }
  const contextReport = contextRequest && (
    <ContextReport
      key={contextRequest.revision}
      conversationId={conversationId}
      selectedModelEntryId={session.selectedModelEntryId}
      measurement={responses.contextMeasurement}
      isResponding={isActiveResponse}
      onClose={closeContext}
    />
  )
  const compactionState = conversationId ? compactions.states.get(conversationId) : undefined
  const compactionStatus =
    compactionState &&
    conversationId &&
    dismissedCompactions.get(conversationId) !== compactionState ? (
      <ChatCompactionStatus
        state={compactionState}
        canRetry={!isActiveResponse}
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
      const sent = await sendMessage(content)
      if (sent) {
        setContextRequest((current) => (current === contextRequest ? null : current))
        scrollToEnd?.()
      }
      return sent
    },
    [sendMessage, contextRequest]
  )
  const handleCompact = conversationId
    ? () => {
        setContextRequest(null)
        void startCompaction(conversationId)
      }
    : undefined
  const composer = (
    <ChatComposer
      approval={
        session.activeConversation && session.transcript ? (
          <ChatApproval
            key={session.activeConversation.id}
            source={session.transcript}
            isActive={isActiveResponse}
          />
        ) : undefined
      }
      permissionMode={session.permissionMode}
      onPermissionModeChange={session.setPermissionMode}
      canAddProject={!session.activeConversation}
      draftConversationId={conversationId}
      focusKey={session.composerFocusKey + focusAfterClose}
      mode={composerMode}
      onAddProject={session.addProjectToNewChat}
      onProjectSelected={session.selectProjectForNewChat}
      onProjectsRefresh={session.refreshProjects}
      projectId={session.activeProject?.id ?? null}
      onModelSelected={session.refreshCapabilities}
      selectedModelEntryId={session.activeConversation ? session.selectedModelEntryId : undefined}
      selectSessionModel={session.activeConversation ? session.setSessionModelEntry : undefined}
      onSend={handleSend}
      onCompact={handleCompact}
      onContext={() =>
        setContextRequest((current) => ({ conversationId, revision: (current?.revision ?? 0) + 1 }))
      }
      onStop={responses.stopResponse}
      onQueue={responses.followUps?.add}
      onSteer={responses.steering?.submit}
      projectLabel={session.activeProject?.name ?? null}
      projectPath={session.activeProject?.rootPath ?? null}
      projects={session.projects}
      reasoningCapabilities={session.reasoningCapabilities}
      thinkingEffort={session.thinkingEffort}
      onThinkingEffortChange={session.setThinkingEffort}
    />
  )

  const isConversationOpen = Boolean(session.activeConversation)

  return (
    <div
      className="chat-paper paper-canvas flex min-h-0 flex-1 flex-col overflow-hidden"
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
      {session.activationError && (
        <div className="mx-auto w-full max-w-[calc(var(--chat-column-max-width,48rem)+2rem)] px-4 pt-3 sm:max-w-[calc(var(--chat-column-max-width,48rem)+3rem)] sm:px-6">
          <Alert
            variant="destructive"
            ink={false}
            seed="chat-activation-error"
            className="flex items-center gap-2.5 rounded-xl py-2 pr-3 pl-4 text-xs"
          >
            <span aria-hidden="true" className="flex shrink-0 items-center">
              <CircleAlertIcon className="size-3.5" />
            </span>
            <p className="min-w-0 flex-1 leading-snug">{session.activationError}</p>
          </Alert>
        </div>
      )}
      {session.activeConversation ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <header
            aria-label="Conversation workspace"
            className="workspace-header-safe flex h-12 shrink-0 items-center gap-3 border-b border-border-hairline px-4 sm:px-5"
            role="group"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {session.activeProject && (
                <div className="min-w-0 max-w-44 shrink">
                  <ProjectSelector
                    canAddProject={false}
                    projectId={session.activeProject.id}
                    projectLabel={session.activeProject.name}
                    projectPath={session.activeProject.rootPath}
                    projects={session.projects}
                    side="bottom"
                  />
                </div>
              )}
              <span
                className="min-w-0 truncate text-[13px] font-medium text-text-primary"
                title={session.activeConversation.title}
              >
                {session.activeConversation.title}
              </span>
            </div>
            <div
              key={session.activeConversation.id}
              className="ml-auto flex shrink-0 items-center gap-1"
            >
              {session.activeProject && session.transcript && (
                <LatestHandoff source={session.transcript} />
              )}
              {session.transcript && (
                <ConversationRunHistory
                  sessionId={session.activeConversation.id}
                  source={session.transcript}
                />
              )}
            </div>
          </header>
          <div
            className="chat-paper__conversation flex min-h-0 flex-1"
            key={session.activeConversation.id}
          >
            {session.transcript && (
              <React.Suspense fallback={<TranscriptSkeleton />}>
                <SubscribedChatMessageList
                  scrollToEndRef={scrollToEndRef}
                  source={session.transcript}
                  conversationId={session.activeConversation.id}
                  errorMessage={errorMessage}
                  failureCode={responses.failureCode}
                  receipts={responses.steering?.receipts}
                  isResponding={isActiveResponse}
                  isThinkingEnabled={session.thinkingEffort !== 'none'}
                  onRetry={responses.canRetry ? responses.retryResponse : undefined}
                  retry={retry}
                  status={
                    <>
                      {contextReport}
                      {compactionStatus}
                    </>
                  }
                />
              </React.Suspense>
            )}
          </div>
        </div>
      ) : (
        <>
          <div aria-hidden="true" className="workspace-header-safe h-12 shrink-0" />
          <div
            className={
              contextReport
                ? 'flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-4 pt-4'
                : 'flex min-h-0 flex-[0.9_1_auto] flex-col items-center overflow-y-auto px-4'
            }
          >
            <div className="mt-auto w-full">{contextReport ?? <EmptyConversation />}</div>
          </div>
        </>
      )}
      <div
        data-conversation-open={isConversationOpen ? 'true' : undefined}
        className="chat-bottom-dock flex w-full shrink-0 flex-col"
      >
        {isConversationOpen ? (
          <div className="flex w-full flex-col gap-2">
            {responses.steering && <SteeringFeedback steering={responses.steering} />}
            {responses.followUps && (
              <FollowUpPanel
                key={`queue-${conversationId}`}
                queue={responses.followUps}
                disabled={composerMode === 'disabled'}
              />
            )}
          </div>
        ) : null}
        {composer}
      </div>
      {isConversationOpen || contextReport ? null : (
        <div aria-hidden="true" className="min-h-0 flex-[1.3_1_0%]" />
      )}
    </div>
  )
}

function SteeringFeedback({
  steering
}: {
  steering: NonNullable<ChatResponseSlice['steering']>
}): React.JSX.Element {
  const last = steering.receipts.at(-1)
  return (
    <>
      {/* The transcript is aria-busy while a response streams. Announce the acknowledgement immediately. */}
      <span aria-live="polite" className="sr-only">
        {last &&
          `Correction ${steering.receipts.length} ${last.status === 'expired' ? 'not applied' : last.status}.`}
      </span>
      {steering.error && (
        <div className="mx-auto w-full max-w-[calc(var(--chat-column-max-width,48rem)+2rem)] px-4 sm:max-w-[calc(var(--chat-column-max-width,48rem)+3rem)] sm:px-6">
          <Alert
            variant="destructive"
            ink={false}
            seed="steering-feedback"
            className="flex items-center gap-2.5 rounded-xl py-2 pr-3 pl-4 text-xs"
          >
            <span aria-hidden="true" className="flex shrink-0 items-center">
              <CircleAlertIcon className="size-3.5" />
            </span>
            <p className="min-w-0 flex-1 leading-snug">{steering.error}</p>
            <div className="flex shrink-0 items-center gap-1">
              {steering.dismiss ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  ink={false}
                  onClick={steering.dismiss}
                >
                  Dismiss
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  ink={false}
                  onClick={() => void steering.refresh()}
                >
                  Check status
                </Button>
              )}
            </div>
          </Alert>
        </div>
      )}
    </>
  )
}

export { ChatMain }
