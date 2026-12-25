import type { ContextMeasurement } from '@mico/coding-agent/contracts'
import { ToolRecovery } from './conversation/tool-recovery'
import { SessionControls } from './conversation/session-controls'
import {
  Alert,
  Button,
  EnsureTooltipProvider,
  IconTooltipButton,
  Skeleton,
  Spinner,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useOptionalSidebar
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import {
  type ChatActiveSessionSlice,
  type ChatCompactionState,
  type ChatCompactionsStore,
  type ChatResponseSlice,
  type ConversationTranscriptSource,
  useConversationTranscript,
  usePendingApprovals
} from '@renderer/hooks/chat'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import {
  CheckIcon,
  CircleAlertIcon,
  CircleMinusIcon,
  FileDiffIcon,
  FolderTreeIcon,
  ListChecksIcon,
  TerminalIcon
} from 'lucide-react'
import * as React from 'react'
import { ChatApproval } from './composer/chat-approval'
import { ChatComposer } from './composer/chat-composer'
import { chatComposerDrafts } from './composer/draft/composer-drafts'
import { FollowUpPanel } from './composer/follow-up-panel'
import { ProjectSelector } from './composer/project-selector'
import type { SelectedStepKey } from './conversation/context-projection-shared'
import { ContextReport } from './conversation/context-report'
import type { ExternalStepSelection } from './conversation/use-context-projections'
import { EmptyConversation } from './empty-conversation'
import { extractChatFileActivity } from './workspace-dock/chat-file-activity'
import {
  useWorkspaceExternalApps,
  type WorkspaceExternalAppsController,
  WorkspaceExternalControls
} from './workspace-dock/external-app-menu'
import { extractLatestTaskProgress } from './workspace-dock/plan-tab'
import { WorkspaceDock, type WorkspaceDockTab } from './workspace-dock/workspace-dock'
import './chat-main.css'

const NARROW_VIEWPORT_QUERY = '(max-width: 767.98px)'
// Auto-collapse the left sidebar below 1360px (including 1280px laptops) when the
// right workspace dock opens so the chat column keeps a comfortable reading measure.
const COMPACT_SIDEBAR_BREAKPOINT_QUERY = '(max-width: 1359.98px)'
const MIN_CHAT_COLUMN_WIDTH = 420
const CONTEXT_GAUGE_SHOW_PCT = 70
const CONTEXT_RING_RADIUS = 6
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS

const SubscribedChatMessageList = React.lazy(async () => {
  const module = await import('./conversation/chat-message-list')
  return { default: module.SubscribedChatMessageList }
})

function subscribeNarrowViewport(onStoreChange: () => void): () => void {
  const media = window.matchMedia?.(NARROW_VIEWPORT_QUERY)
  if (!media) return () => undefined
  media.addEventListener('change', onStoreChange)
  return () => {
    media.removeEventListener('change', onStoreChange)
  }
}

function getNarrowViewportSnapshot(): boolean {
  return window.matchMedia?.(NARROW_VIEWPORT_QUERY).matches ?? false
}

function useIsNarrowViewport(): boolean {
  return React.useSyncExternalStore(subscribeNarrowViewport, getNarrowViewportSnapshot, () => false)
}

function subscribeCompactDesktopViewport(onStoreChange: () => void): () => void {
  const media = window.matchMedia?.(COMPACT_SIDEBAR_BREAKPOINT_QUERY)
  if (!media) return () => undefined
  media.addEventListener('change', onStoreChange)
  return () => {
    media.removeEventListener('change', onStoreChange)
  }
}

function getCompactDesktopViewportSnapshot(): boolean {
  return window.matchMedia?.(COMPACT_SIDEBAR_BREAKPOINT_QUERY).matches ?? false
}

function useIsCompactDesktopViewport(): boolean {
  return React.useSyncExternalStore(
    subscribeCompactDesktopViewport,
    getCompactDesktopViewportSnapshot,
    () => false
  )
}

type ChatMainProps = {
  reloadConversation?: (id: string) => void
  session: ChatActiveSessionSlice
  responses: ChatResponseSlice
  compactions: ChatCompactionsStore
}

interface DockTriggerRefs {
  changes: HTMLButtonElement | null
  files: HTMLButtonElement | null
  terminal: HTMLButtonElement | null
  plan: HTMLButtonElement | null
  context: HTMLButtonElement | null
}

interface ScopedTerminalCount {
  readonly projectId: string | null
  readonly count: number
}

interface ConversationWorkspaceControlsProps {
  readonly source: ConversationTranscriptSource | null
  readonly activeProject: WorkspaceProject | null
  readonly externalApps: WorkspaceExternalAppsController
  readonly contextMeasurement?: ContextMeasurement
  readonly showDesktopDock: boolean
  readonly dockOpen: boolean
  readonly activeTab: WorkspaceDockTab
  readonly terminalRunningCount: number
  readonly onOpenTab: (tab: WorkspaceDockTab) => void
  readonly onRegisterTrigger: (key: WorkspaceDockTab, node: HTMLButtonElement | null) => void
}

interface SubscribedWorkspaceDockProps {
  source: ConversationTranscriptSource | null
  sessionId: string
  projectId: string | null
  projectRootPath: string | null
  activeTab: WorkspaceDockTab
  onTabChange: (tab: WorkspaceDockTab) => void
  contextMeasurement?: ContextMeasurement
  isResponding?: boolean
  externalSelection?: ExternalStepSelection | null
  onCompact?: () => void
  canCompact?: boolean
  onOpenExternalFile?: (relativePath: string) => void
  externalEditorLabel?: string
  onOpenExternalTerminal?: () => void
  externalTerminalLabel?: string
  terminalRunningCount: number
  onTerminalRunningCountChange: (count: number) => void
  availableWidth: number
  isNarrowViewport: boolean
  open: boolean
  onClose: () => void
}

const HEADER_ICON_BUTTON_CLASS =
  'relative size-7 shrink-0 rounded-[7px] text-text-secondary transition-colors duration-150 hover:bg-surface-hover hover:text-text-primary aria-pressed:bg-surface-active aria-pressed:text-text-primary motion-reduce:transition-none'

function ContextMicroRing({ budgetPct }: { readonly budgetPct: number | null }): React.JSX.Element {
  const clampedPct = budgetPct !== null ? Math.max(0, Math.min(100, budgetPct)) : 0
  const strokeDashoffset = CONTEXT_RING_CIRCUMFERENCE * (1 - clampedPct / 100)
  const progressClass =
    budgetPct !== null && budgetPct >= 95
      ? 'text-destructive'
      : budgetPct !== null && budgetPct >= 80
        ? 'text-warning'
        : 'text-text-secondary'

  return (
    <svg
      aria-hidden="true"
      className="size-3.5 shrink-0 -rotate-90"
      fill="none"
      viewBox="0 0 16 16"
    >
      <circle
        className="text-border-default"
        cx="8"
        cy="8"
        r={CONTEXT_RING_RADIUS}
        stroke="currentColor"
        strokeWidth="1.75"
      />
      {clampedPct > 0 && (
        <circle
          className={progressClass}
          cx="8"
          cy="8"
          r={CONTEXT_RING_RADIUS}
          stroke="currentColor"
          strokeDasharray={CONTEXT_RING_CIRCUMFERENCE}
          strokeDashoffset={strokeDashoffset}
          strokeLinecap="round"
          strokeWidth="1.75"
        />
      )}
    </svg>
  )
}

function ConversationWorkspaceControls({
  source,
  activeProject,
  externalApps,
  contextMeasurement,
  showDesktopDock,
  dockOpen,
  activeTab,
  terminalRunningCount,
  onOpenTab,
  onRegisterTrigger
}: ConversationWorkspaceControlsProps): React.JSX.Element {
  const { messages } = useConversationTranscript(source, { throttleMs: 250 })
  const hasMessages = messages.length > 0
  const fileActivity = React.useMemo(
    () => extractChatFileActivity(messages, activeProject?.rootPath ?? null),
    [activeProject?.rootPath, messages]
  )
  const editedCount = fileActivity.editedFiles.length
  const blockerCount = React.useMemo(
    () => extractLatestTaskProgress(messages)?.blockers.length ?? 0,
    [messages]
  )

  const budget = contextMeasurement?.applicationInputBudgetTokens
  const budgetPct =
    contextMeasurement && budget && budget > 0
      ? Math.round((contextMeasurement.estimatedInputTokens * 100) / budget)
      : null
  const showContextPct = budgetPct !== null && budgetPct >= CONTEXT_GAUGE_SHOW_PCT
  const pctClass =
    budgetPct !== null && budgetPct >= 95
      ? 'font-medium text-destructive'
      : budgetPct !== null && budgetPct >= 80
        ? 'font-medium text-warning'
        : 'text-text-tertiary'

  const showContextControl = hasMessages || Boolean(contextMeasurement)
  const showPlanControl = hasMessages || blockerCount > 0
  const isMac = window.api?.windowControls?.platform === 'darwin'
  const terminalTooltip = isMac ? 'Terminal (⌘⌥T)' : 'Terminal (Ctrl+Alt+T)'
  const changesTooltip = editedCount > 0 ? `Changes (${editedCount})` : 'Changes'
  const contextLabel = budgetPct !== null ? `Context ${budgetPct}%` : 'Context'
  const contextTooltip = budgetPct !== null ? `Context (${budgetPct}%)` : 'Context'
  const planLabel =
    blockerCount > 0
      ? `Plan (${blockerCount} ${blockerCount === 1 ? 'blocker' : 'blockers'})`
      : 'Plan'

  return (
    <EnsureTooltipProvider delayDuration={500} disableHoverableContent skipDelayDuration={300}>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {activeProject && (
          <WorkspaceExternalControls
            externalApps={externalApps}
            projectId={activeProject.id}
            projectRootPath={activeProject.rootPath}
          />
        )}

        {!showDesktopDock && (
          <>
            {activeProject && (
              <span
                aria-hidden="true"
                className="mx-0.5 h-[13px] w-px shrink-0 bg-border-hairline"
              />
            )}

            <div className="flex shrink-0 items-center gap-0.5">
              <IconTooltipButton
                ref={(node) => onRegisterTrigger('changes', node)}
                aria-pressed={dockOpen && activeTab === 'changes'}
                className={HEADER_ICON_BUTTON_CLASS}
                icon={
                  <>
                    <FileDiffIcon aria-hidden="true" className="size-3.5" />
                    {editedCount > 0 && (
                      <span
                        aria-hidden="true"
                        className="absolute top-1 right-1 size-1.5 rounded-full bg-brand"
                      />
                    )}
                  </>
                }
                ink={false}
                label="Changes"
                size="icon-sm"
                tooltip={changesTooltip}
                tooltipSide="bottom"
                type="button"
                onClick={() => onOpenTab('changes')}
              />

              {activeProject && (
                <IconTooltipButton
                  ref={(node) => onRegisterTrigger('files', node)}
                  aria-pressed={dockOpen && activeTab === 'files'}
                  className={HEADER_ICON_BUTTON_CLASS}
                  icon={<FolderTreeIcon aria-hidden="true" className="size-3.5" />}
                  ink={false}
                  label="Files"
                  size="icon-sm"
                  tooltip="Files"
                  tooltipSide="bottom"
                  type="button"
                  onClick={() => onOpenTab('files')}
                />
              )}

              {activeProject && (
                <IconTooltipButton
                  ref={(node) => onRegisterTrigger('terminal', node)}
                  aria-pressed={dockOpen && activeTab === 'terminal'}
                  className={HEADER_ICON_BUTTON_CLASS}
                  icon={
                    <>
                      <TerminalIcon aria-hidden="true" className="size-3.5" />
                      {terminalRunningCount > 0 && (
                        <span
                          aria-hidden="true"
                          className="absolute top-1 right-1 size-1.5 rounded-full bg-success"
                        />
                      )}
                    </>
                  }
                  ink={false}
                  label="Terminal"
                  size="icon-sm"
                  tooltip={terminalTooltip}
                  tooltipSide="bottom"
                  type="button"
                  onClick={() => onOpenTab('terminal')}
                />
              )}

              {showPlanControl && (
                <IconTooltipButton
                  ref={(node) => onRegisterTrigger('plan', node)}
                  aria-pressed={dockOpen && activeTab === 'plan'}
                  className={HEADER_ICON_BUTTON_CLASS}
                  icon={
                    <>
                      <ListChecksIcon aria-hidden="true" className="size-3.5" />
                      {blockerCount > 0 && (
                        <span
                          aria-hidden="true"
                          className="absolute top-1 right-1 size-1.5 rounded-full bg-destructive"
                        />
                      )}
                    </>
                  }
                  ink={false}
                  label={planLabel}
                  size="icon-sm"
                  tooltip="Plan"
                  tooltipSide="bottom"
                  type="button"
                  onClick={() => onOpenTab('plan')}
                />
              )}

              {showContextControl && (
                <Tooltip disableHoverableContent>
                  <TooltipTrigger asChild>
                    <Button
                      ref={(node) => onRegisterTrigger('context', node)}
                      aria-label={contextLabel}
                      aria-pressed={dockOpen && activeTab === 'context'}
                      className={cn(
                        'shrink-0 rounded-[7px] text-xs font-normal text-text-secondary transition-colors duration-150 hover:bg-surface-hover hover:text-text-primary aria-pressed:bg-surface-active aria-pressed:text-text-primary motion-reduce:transition-none',
                        showContextPct ? 'h-7 gap-1.5 px-1.5' : 'size-7 justify-center px-0'
                      )}
                      ink={false}
                      size={showContextPct ? 'sm' : 'icon-sm'}
                      type="button"
                      variant="ghost"
                      onClick={() => onOpenTab('context')}
                    >
                      <ContextMicroRing budgetPct={budgetPct} />
                      {showContextPct && (
                        <span
                          aria-hidden="true"
                          className={cn('text-[11px] tabular-nums', pctClass)}
                        >
                          {budgetPct}%
                        </span>
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={6}>
                    {contextTooltip}
                  </TooltipContent>
                </Tooltip>
              )}
            </div>
          </>
        )}
      </div>
    </EnsureTooltipProvider>
  )
}

function SubscribedWorkspaceDock({
  source,
  sessionId,
  projectId,
  projectRootPath,
  activeTab,
  onTabChange,
  contextMeasurement,
  isResponding,
  externalSelection,
  onCompact,
  canCompact,
  onOpenExternalFile,
  externalEditorLabel,
  onOpenExternalTerminal,
  externalTerminalLabel,
  terminalRunningCount,
  onTerminalRunningCountChange,
  availableWidth,
  isNarrowViewport,
  open,
  onClose
}: SubscribedWorkspaceDockProps): React.JSX.Element | null {
  const { messages } = useConversationTranscript(open ? source : null, { throttleMs: 250 })
  const fileActivity = React.useMemo(
    () => extractChatFileActivity(messages, projectRootPath),
    [messages, projectRootPath]
  )
  const blockerCount = React.useMemo(
    () => extractLatestTaskProgress(messages)?.blockers.length ?? 0,
    [messages]
  )

  return (
    <WorkspaceDock
      activeTab={activeTab}
      availableWidth={availableWidth}
      blockerCount={blockerCount}
      canCompact={canCompact}
      contextMeasurement={contextMeasurement}
      externalEditorLabel={externalEditorLabel}
      externalSelection={externalSelection}
      externalTerminalLabel={externalTerminalLabel}
      fileActivity={fileActivity}
      isNarrowViewport={isNarrowViewport}
      isResponding={isResponding}
      messages={messages}
      open={open}
      projectId={projectId}
      projectRootPath={projectRootPath}
      sessionId={sessionId}
      terminalRunningCount={terminalRunningCount}
      onClose={onClose}
      onCompact={onCompact}
      onOpenExternalFile={onOpenExternalFile}
      onOpenExternalTerminal={onOpenExternalTerminal}
      onTabChange={onTabChange}
      onTerminalRunningCountChange={onTerminalRunningCountChange}
    />
  )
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

function ChatMain({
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
  const isNarrowViewport = useIsNarrowViewport()
  const isCompactDesktopViewport = useIsCompactDesktopViewport()
  const isCompactDesktop = !isNarrowViewport && isCompactDesktopViewport
  const leftSidebar = useOptionalSidebar()
  const externalApps = useWorkspaceExternalApps()
  const { openInApp, preferredEditor, preferredTerminal } = externalApps
  const scrollToEndRef = React.useRef<(() => void) | null>(null)
  // Hide only the acknowledged state object. A newly published outcome becomes
  // visible even when its message matches an earlier dismissed failure.
  const [dismissedCompactions, setDismissedCompactions] = React.useState<
    ReadonlyMap<string, ChatCompactionState>
  >(() => new Map())
  const conversationId = session.activeConversation?.id
  const draftBranchId = session.activeConversation?.branchId
  const branchKey = JSON.stringify([conversationId, draftBranchId])
  const activeProjectId = session.activeProject?.id ?? null
  const hasWorkspaceDock = Boolean(conversationId || activeProjectId)
  const pendingApprovals = usePendingApprovals(
    isActiveResponse && conversationId ? session.transcript : null
  )
  const hasActiveApproval = isActiveResponse && pendingApprovals.pending.length > 0
  const [contextRequest, setContextRequest] = React.useState<{
    branchKey: string
    revision: number
  } | null>(null)
  const chatPaperRef = React.useRef<HTMLDivElement | null>(null)
  const [availableWidth, setAvailableWidth] = React.useState(0)
  const [terminalCountState, setTerminalCountState] = React.useState<ScopedTerminalCount>({
    projectId: null,
    count: 0
  })
  const [workspaceDockOpen, setWorkspaceDockOpen] = React.useState(false)
  const [workspaceDockTab, setWorkspaceDockTab] = React.useState<WorkspaceDockTab>('changes')
  const [dockedStepState, setDockedStepState] = React.useState<{
    readonly branchKey: string
    readonly selection: ExternalStepSelection
  } | null>(null)
  const [focusAfterClose, setFocusAfterClose] = React.useState(0)
  const [dockFocusRestoreNonce, setDockFocusRestoreNonce] = React.useState(0)

  const lastOpenedTabRef = React.useRef<WorkspaceDockTab>('changes')
  const leftSidebarOpen = leftSidebar?.open ?? false
  const prevLeftSidebarOpenRef = React.useRef(leftSidebarOpen)
  const prevCompactDesktopRef = React.useRef(isCompactDesktop)
  const triggerRefs = React.useRef<DockTriggerRefs>({
    changes: null,
    files: null,
    terminal: null,
    plan: null,
    context: null
  })

  const terminalRunningCount =
    terminalCountState.projectId === activeProjectId ? terminalCountState.count : 0

  React.useEffect(() => {
    const container = chatPaperRef.current
    if (!container) return
    const updateWidth = (nextWidth: number): void => {
      const rounded = Math.round(nextWidth)
      setAvailableWidth((prev) => (prev === rounded ? prev : rounded))
    }
    const measured = container.getBoundingClientRect().width || container.clientWidth
    if (measured > 0) {
      updateWidth(measured)
    }
    const ResizeObserverCtor = window.ResizeObserver
    if (!ResizeObserverCtor) return
    const observer = new ResizeObserverCtor((entries) => {
      const entry = entries[0]
      if (!entry) return
      updateWidth(entry.contentRect.width)
    })
    observer.observe(container)
    return () => observer.disconnect()
  }, [])

  // Keep the header Terminal running dot accurate if a background shell exits while the dock is closed.
  React.useEffect(() => {
    if (workspaceDockOpen || !activeProjectId || terminalRunningCount === 0) return
    const onEventApi = window.api?.terminal?.onEvent
    const listApi = window.api?.terminal?.list
    if (!onEventApi || !listApi) return
    let cancelled = false
    const unsubscribe = onEventApi((event) => {
      if (event.type !== 'exit') return
      void listApi(activeProjectId).then(
        (response) => {
          if (cancelled) return
          const running = response.sessions.filter((item) => item.status === 'connected').length
          setTerminalCountState({ projectId: activeProjectId, count: running })
        },
        () => undefined
      )
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [activeProjectId, terminalRunningCount, workspaceDockOpen])

  if (contextRequest && contextRequest.branchKey !== branchKey) setContextRequest(null)
  React.useLayoutEffect(() => {
    if (contextRequest) scrollToEndRef.current?.()
  }, [contextRequest])

  const registerTriggerRef = React.useCallback(
    (key: WorkspaceDockTab, node: HTMLButtonElement | null): void => {
      triggerRefs.current[key] = node
    },
    []
  )

  const handleTerminalRunningCountChange = React.useCallback(
    (count: number): void => {
      setTerminalCountState({ projectId: activeProjectId, count })
    },
    [activeProjectId]
  )

  const closeContext = (): void => {
    setContextRequest(null)
    setFocusAfterClose((key) => key + 1)
  }

  const collapseLeftSidebarIfCompact = React.useCallback((): void => {
    if (isCompactDesktop && leftSidebar?.open) {
      leftSidebar.setOpen(false)
    }
  }, [isCompactDesktop, leftSidebar])

  // Expanding the left sidebar in a compact desktop window closes the right inspector to preserve chat width.
  React.useEffect(() => {
    const wasOpen = prevLeftSidebarOpenRef.current
    prevLeftSidebarOpenRef.current = leftSidebarOpen
    if (!wasOpen && leftSidebarOpen && isCompactDesktop && workspaceDockOpen) {
      setWorkspaceDockOpen(false)
    }
  }, [isCompactDesktop, leftSidebarOpen, workspaceDockOpen])

  // Shrinking a wide window below 1360px while both sidebars are open collapses the left sidebar and preserves the inspector.
  React.useEffect(() => {
    const wasCompact = prevCompactDesktopRef.current
    prevCompactDesktopRef.current = isCompactDesktop
    if (
      !wasCompact &&
      isCompactDesktop &&
      leftSidebar?.open &&
      workspaceDockOpen &&
      hasWorkspaceDock
    ) {
      leftSidebar.setOpen(false)
    }
  }, [hasWorkspaceDock, isCompactDesktop, leftSidebar, workspaceDockOpen])

  const openWorkspaceDock = React.useCallback(
    (tab: WorkspaceDockTab, step?: SelectedStepKey | null): void => {
      lastOpenedTabRef.current = tab
      collapseLeftSidebarIfCompact()
      setWorkspaceDockTab(tab)
      setWorkspaceDockOpen(true)
      if (step && conversationId) {
        setDockedStepState((prev) => ({
          branchKey,
          selection: { step, nonce: (prev?.selection.nonce ?? 0) + 1 }
        }))
      }
    },
    [collapseLeftSidebarIfCompact, conversationId, branchKey]
  )

  const handleHeaderOpenTab = React.useCallback(
    (tab: WorkspaceDockTab): void => {
      lastOpenedTabRef.current = tab
      if (workspaceDockOpen && workspaceDockTab === tab) {
        setWorkspaceDockOpen(false)
        return
      }
      collapseLeftSidebarIfCompact()
      setWorkspaceDockTab(tab)
      setWorkspaceDockOpen(true)
    },
    [collapseLeftSidebarIfCompact, workspaceDockOpen, workspaceDockTab]
  )

  const closeWorkspaceDock = React.useCallback((options?: { restoreFocus?: boolean }): void => {
    setWorkspaceDockOpen(false)
    if (options?.restoreFocus) {
      setDockFocusRestoreNonce((prev) => prev + 1)
    }
  }, [])

  const handleDockTabChange = React.useCallback((nextTab: WorkspaceDockTab): void => {
    setWorkspaceDockTab(nextTab)
  }, [])

  // Restore focus directly to the header icon button that opened the workspace panel once it remounts.
  React.useEffect(() => {
    if (dockFocusRestoreNonce === 0 || workspaceDockOpen) return
    const preferredKey = lastOpenedTabRef.current
    const getTarget = (): HTMLButtonElement | null =>
      triggerRefs.current[preferredKey] ?? triggerRefs.current.changes ?? null
    const immediateTarget = getTarget()
    if (immediateTarget) {
      immediateTarget.focus()
      return
    }
    const frameId = window.requestAnimationFrame(() => {
      getTarget()?.focus()
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [dockFocusRestoreNonce, workspaceDockOpen])

  // Cmd+Option+B / Ctrl+Alt+B toggles the right sidebar; Cmd+Option+T / Ctrl+Alt+T opens or closes Terminal.
  React.useEffect(() => {
    if (!hasWorkspaceDock) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.shiftKey) return
      const isMac = window.api?.windowControls?.platform === 'darwin'
      const matchesModifier = isMac
        ? event.metaKey && !event.ctrlKey && event.altKey
        : event.ctrlKey && !event.metaKey && event.altKey
      if (!matchesModifier) return
      if (event.code === 'KeyB') {
        event.preventDefault()
        if (workspaceDockOpen) {
          closeWorkspaceDock({ restoreFocus: true })
        } else {
          const targetTab: WorkspaceDockTab =
            conversationId || workspaceDockTab === 'files' || workspaceDockTab === 'terminal'
              ? workspaceDockTab
              : 'files'
          lastOpenedTabRef.current = targetTab
          collapseLeftSidebarIfCompact()
          setWorkspaceDockTab(targetTab)
          setWorkspaceDockOpen(true)
        }
        return
      }
      if (event.code === 'KeyT' && activeProjectId) {
        event.preventDefault()
        lastOpenedTabRef.current = 'terminal'
        if (workspaceDockOpen && workspaceDockTab === 'terminal') {
          closeWorkspaceDock({ restoreFocus: true })
        } else {
          collapseLeftSidebarIfCompact()
          setWorkspaceDockTab('terminal')
          setWorkspaceDockOpen(true)
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    activeProjectId,
    closeWorkspaceDock,
    collapseLeftSidebarIfCompact,
    conversationId,
    hasWorkspaceDock,
    workspaceDockOpen,
    workspaceDockTab
  ])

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

  const externalSelection =
    dockedStepState && dockedStepState.branchKey === branchKey ? dockedStepState.selection : null

  const contextReport = contextRequest && (
    <ContextReport
      key={contextRequest.revision}
      conversationId={conversationId}
      selectedModelEntryId={session.selectedModelEntryId}
      measurement={responses.contextMeasurement}
      isResponding={isActiveResponse}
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
            source={session.transcript}
            isActive={isActiveResponse}
          />
        ) : undefined
      }
      hasActiveApproval={hasActiveApproval}
      permissionMode={session.permissionMode}
      onPermissionModeChange={session.setPermissionMode}
      canAddProject={!session.activeConversation}
      draftConversationId={conversationId}
      draftBranchId={draftBranchId}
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
        setContextRequest((current) => ({ branchKey, revision: (current?.revision ?? 0) + 1 }))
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
  const showDesktopDock = Boolean(hasWorkspaceDock && workspaceDockOpen && !isNarrowViewport)
  const canCompact = Boolean(handleCompact && !isActiveResponse && !isCompacting)
  const isMac = window.api?.windowControls?.platform === 'darwin'
  const terminalTooltip = isMac ? 'Terminal (⌘⌥T)' : 'Terminal (Ctrl+Alt+T)'
  const handleInspectContext = React.useCallback((): void => {
    openWorkspaceDock('context')
  }, [openWorkspaceDock])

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
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        style={showDesktopDock ? { minWidth: `min(${MIN_CHAT_COLUMN_WIDTH}px, 100%)` } : undefined}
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
            {session.activeConversation.branchName && (
              <span
                className="max-w-28 truncate text-xs text-text-secondary"
                title={session.activeConversation.branchName}
              >
                {session.activeConversation.branchName}
              </span>
            )}
            <SessionControls
              key={session.activeConversation.id + '-controls'}
              sessionId={session.activeConversation.id}
              busy={isActiveResponse || isCompacting}
              onReload={reloadConversation}
            />
            <ConversationWorkspaceControls
              key={session.activeConversation.id}
              activeProject={session.activeProject}
              activeTab={workspaceDockTab}
              contextMeasurement={responses.contextMeasurement}
              dockOpen={workspaceDockOpen}
              externalApps={externalApps}
              showDesktopDock={showDesktopDock}
              source={session.transcript}
              terminalRunningCount={terminalRunningCount}
              onOpenTab={handleHeaderOpenTab}
              onRegisterTrigger={registerTriggerRef}
            />
          </header>
        ) : session.activeProject ? (
          <header
            aria-label="Conversation workspace"
            className="workspace-header-safe flex h-12 shrink-0 items-center justify-end gap-3 px-4 sm:px-5"
            role="group"
          >
            <EnsureTooltipProvider
              delayDuration={500}
              disableHoverableContent
              skipDelayDuration={300}
            >
              <div className="ml-auto flex shrink-0 items-center gap-1">
                <WorkspaceExternalControls
                  externalApps={externalApps}
                  projectId={session.activeProject.id}
                  projectRootPath={session.activeProject.rootPath}
                />
                {!showDesktopDock && (
                  <>
                    <span
                      aria-hidden="true"
                      className="mx-0.5 h-[13px] w-px shrink-0 bg-border-hairline"
                    />
                    <div className="flex shrink-0 items-center gap-0.5">
                      <IconTooltipButton
                        ref={(node) => registerTriggerRef('files', node)}
                        aria-pressed={workspaceDockOpen && workspaceDockTab === 'files'}
                        className={HEADER_ICON_BUTTON_CLASS}
                        icon={<FolderTreeIcon aria-hidden="true" className="size-3.5" />}
                        ink={false}
                        label="Files"
                        size="icon-sm"
                        tooltip="Files"
                        tooltipSide="bottom"
                        type="button"
                        onClick={() => handleHeaderOpenTab('files')}
                      />
                      <IconTooltipButton
                        ref={(node) => registerTriggerRef('terminal', node)}
                        aria-pressed={workspaceDockOpen && workspaceDockTab === 'terminal'}
                        className={HEADER_ICON_BUTTON_CLASS}
                        icon={
                          <>
                            <TerminalIcon aria-hidden="true" className="size-3.5" />
                            {terminalRunningCount > 0 && (
                              <span
                                aria-hidden="true"
                                className="absolute top-1 right-1 size-1.5 rounded-full bg-success"
                              />
                            )}
                          </>
                        }
                        ink={false}
                        label="Terminal"
                        size="icon-sm"
                        tooltip={terminalTooltip}
                        tooltipSide="bottom"
                        type="button"
                        onClick={() => handleHeaderOpenTab('terminal')}
                      />
                    </div>
                  </>
                )}
              </div>
            </EnsureTooltipProvider>
          </header>
        ) : (
          <div aria-hidden="true" className="workspace-header-safe h-12 shrink-0" />
        )}

        {session.activeConversation ? (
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
                  onInspectContext={handleInspectContext}
                  onRetry={responses.canRetry ? responses.retryResponse : undefined}
                  retry={retry}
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
                />
              </React.Suspense>
            )}
          </div>
        ) : (
          <div
            className={
              contextReport
                ? 'flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-4 pt-4'
                : 'flex min-h-0 flex-[0.9_1_auto] flex-col items-center overflow-y-auto px-4'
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
          data-conversation-open={isConversationOpen ? 'true' : undefined}
          className="chat-bottom-dock flex w-full shrink-0 flex-col"
        >
          {isConversationOpen ? (
            <div className="flex w-full flex-col gap-2">
              {responses.steering && <SteeringFeedback steering={responses.steering} />}
              {responses.followUps && (
                <FollowUpPanel
                  key={`queue-${conversationId}`}
                  compact={hasActiveApproval}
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

      {hasWorkspaceDock && (
        <SubscribedWorkspaceDock
          key={branchKey}
          activeTab={workspaceDockTab}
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
          onTabChange={handleDockTabChange}
          onTerminalRunningCountChange={handleTerminalRunningCountChange}
        />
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

export { ChatMain, COMPACT_SIDEBAR_BREAKPOINT_QUERY, MIN_CHAT_COLUMN_WIDTH }
