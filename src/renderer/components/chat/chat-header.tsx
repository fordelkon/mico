import type { ContextMeasurement } from '@mico/protocol'
import { Button, EnsureTooltipProvider, Tooltip, TooltipContent, TooltipTrigger } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { isMacPlatform } from '@renderer/api'
import {
  type ChatActiveSessionSlice,
  type ConversationTranscriptSource,
  useConversationTranscript
} from '@renderer/hooks/chat'
import { useSessionContextMeasurement, useSessionSubagentSummary } from '@renderer/stores'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { FolderIcon } from 'lucide-react'
import * as React from 'react'
import { SessionControls } from './conversation/session-controls'
import { extractChatEditedFileCount } from './workspace-dock/chat-file-activity'
import {
  type WorkspaceExternalAppsController,
  WorkspaceExternalControls
} from './workspace-dock/external-app-menu'
import { extractLatestTaskProgress } from './workspace-dock/task-progress-summary'
import {
  CONTEXT_BUDGET_BADGE_THRESHOLD,
  computeContextBudgetPct,
  getContextBudgetToneClass,
  WORKSPACE_DOCK_TABS,
  type WorkspaceDockTab
} from './workspace-dock/workspace-dock-helpers'
import { fitPanelItems, getPanelItem, PanelOverflow } from './workspace-dock/workspace-panel-items'

interface ConversationWorkspaceControlsProps {
  readonly sessionId: string | null
  readonly source: ConversationTranscriptSource | null
  readonly activeProject: WorkspaceProject | null
  readonly branchName?: string
  readonly branchMaxWidth?: number
  readonly headerWidth: number
  readonly externalApps: WorkspaceExternalAppsController
  readonly contextMeasurement?: ContextMeasurement
  readonly showDesktopDock: boolean
  readonly dockOpen: boolean
  readonly activeTab: WorkspaceDockTab
  readonly terminalRunningCount: number
  readonly onOpenTab: (tab: WorkspaceDockTab) => void
  readonly onRegisterTrigger: (key: WorkspaceDockTab, node: HTMLButtonElement | null) => void
}

const BRANCH_HIDE_THRESHOLD_PX = 560
const BRANCH_TIGHTEN_THRESHOLD_PX = 680
// Above this width every panel item, percentage pill, and status badge fits with room to spare.
const PANEL_WIDTH_UNCONSTRAINED_PX = 860

type BranchWidthTier = 'hidden' | 'tight' | 'full'

function toBranchWidthTier(width: number): BranchWidthTier {
  if (width < BRANCH_HIDE_THRESHOLD_PX) return 'hidden'
  if (width < BRANCH_TIGHTEN_THRESHOLD_PX) return 'tight'
  return 'full'
}

function toEffectivePanelWidth(width: number): number {
  return width >= PANEL_WIDTH_UNCONSTRAINED_PX ? Infinity : width
}

function estimateTextWidth(text: string, maxWidth: number): number {
  let width = 0
  for (const ch of text) {
    width += ch.charCodeAt(0) > 0x7f ? 13 : 7.2
    if (width >= maxWidth) return maxWidth
  }
  return Math.ceil(width)
}

interface ConversationWorkspacePanelStripProps {
  readonly sessionId: string | null
  readonly activeProject: WorkspaceProject | null
  readonly branchName?: string
  readonly branchMaxWidth: number
  readonly headerWidth: number
  readonly externalApps: WorkspaceExternalAppsController
  readonly showDesktopDock: boolean
  readonly dockOpen: boolean
  readonly activeTab: WorkspaceDockTab
  readonly terminalRunningCount: number
  readonly subagentSummary: ReturnType<typeof useSessionSubagentSummary>
  readonly hasMessages: boolean
  readonly hasContextMeasurement: boolean
  readonly editedCount: number
  readonly blockerCount: number
  readonly contextBudgetPct: number | null
  readonly onOpenTab: (tab: WorkspaceDockTab) => void
  readonly onRegisterTrigger: (key: WorkspaceDockTab, node: HTMLButtonElement | null) => void
}

const ConversationWorkspacePanelStrip = React.memo(function ConversationWorkspacePanelStrip({
  sessionId,
  activeProject,
  branchName,
  branchMaxWidth,
  headerWidth,
  externalApps,
  showDesktopDock,
  dockOpen,
  activeTab,
  terminalRunningCount,
  subagentSummary,
  hasMessages,
  hasContextMeasurement,
  editedCount,
  blockerCount,
  contextBudgetPct,
  onOpenTab,
  onRegisterTrigger
}: ConversationWorkspacePanelStripProps): React.JSX.Element {
  const prefix = isMacPlatform() ? '⌘⌥' : 'Ctrl+Alt+'
  const items = showDesktopDock
    ? []
    : WORKSPACE_DOCK_TABS.filter(({ id }) => {
        if (id === 'files' || id === 'terminal') return Boolean(activeProject)
        if (!sessionId) return false
        if (id === 'plan') return hasMessages || blockerCount > 0
        if (id === 'context') return hasMessages || hasContextMeasurement
        return true
      }).map(({ id, label }) =>
        getPanelItem(
          id,
          label,
          {
            editedCount,
            blockerCount,
            contextBudgetPct,
            terminalRunningCount,
            subagentSummary
          },
          id === 'agents' ? prefix + 'A' : id === 'terminal' ? prefix + 'T' : undefined
        )
      )

  // The observed content box excludes OS caption safe-area padding and header
  // horizontal padding. Reserve bounded room for the left breadcrumb, title
  // floor, optional branch label, and SessionControls independently of the
  // previous frame's panel pills so ResizeObserver never oscillates.
  const titleReserve = sessionId ? Math.min(120, headerWidth / 3) : 0
  // Project button (16px padding + 14px icon + 6px gap + label, max 176px) + '/' & gaps (~18px).
  const projectReserve =
    sessionId && activeProject
      ? Math.min(176, 36 + estimateTextWidth(activeProject.name, 140)) + 18
      : 0
  const branchReserve =
    sessionId && branchName ? estimateTextWidth(branchName, branchMaxWidth) + 6 : 0
  // SessionControls trigger (28px) + header flex gaps (2 × 12px = 24px).
  const sessionControlsReserve = sessionId ? 52 : 0
  // WorkspaceExternalControls (28px) + divider (9px) + flex gaps (4px).
  const externalControlsReserve = activeProject ? 41 : 0
  const available =
    headerWidth -
    externalControlsReserve -
    titleReserve -
    projectReserve -
    branchReserve -
    sessionControlsReserve
  const { shown, hidden } = showDesktopDock
    ? { shown: [], hidden: [] }
    : fitPanelItems(items, available, dockOpen ? activeTab : undefined)
  const spare = hidden.length > 0 ? 0 : available - shown.length * 30
  const showPercent =
    contextBudgetPct !== null && contextBudgetPct >= CONTEXT_BUDGET_BADGE_THRESHOLD && spare >= 36
  const showStatus = spare - (showPercent ? 36 : 0) >= 96

  return (
    <EnsureTooltipProvider delayDuration={500} disableHoverableContent skipDelayDuration={300}>
      <div className="ml-auto flex shrink-0 items-center gap-0.5">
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
              <span aria-hidden="true" className="mx-1 h-3.5 w-px shrink-0 bg-border-hairline" />
            )}
            {shown.map((item) => {
              const withPercent = item.id === 'context' && showPercent
              const withStatus = showStatus && item.status
              const name =
                item.id === 'context' && contextBudgetPct !== null
                  ? `Context ${contextBudgetPct}%`
                  : item.id === 'changes' || item.id === 'terminal'
                    ? item.label
                    : item.description
              return (
                <Tooltip key={item.id} disableHoverableContent>
                  <TooltipTrigger asChild>
                    <Button
                      ref={(node) => onRegisterTrigger(item.id, node)}
                      aria-label={name}
                      aria-pressed={dockOpen && activeTab === item.id}
                      className={cn(
                        'relative shrink-0 rounded-[7px] text-xs font-normal text-text-secondary hover:bg-surface-hover hover:text-text-primary aria-pressed:bg-surface-active aria-pressed:text-text-primary',
                        withPercent || withStatus ? 'h-7 gap-1.5 px-1.5' : 'size-7 px-0',
                        withStatus && 'rounded-[7px] bg-surface-secondary/80 px-2'
                      )}
                      ink={false}
                      size={withPercent || withStatus ? 'sm' : 'icon-sm'}
                      type="button"
                      variant="ghost"
                      onClick={() => onOpenTab(item.id)}
                    >
                      {item.icon}
                      {item.dot && (
                        <span
                          aria-hidden="true"
                          className={cn(
                            'size-1.5 shrink-0 rounded-full',
                            !withStatus && 'absolute top-1 right-1',
                            item.dot
                          )}
                        />
                      )}
                      {withStatus && (
                        <span aria-hidden="true" className="text-[11px] font-medium tabular-nums">
                          {item.status}
                        </span>
                      )}
                      {withPercent && (
                        <span
                          aria-hidden="true"
                          className={cn(
                            'text-[11px] tabular-nums',
                            getContextBudgetToneClass(contextBudgetPct)
                          )}
                        >
                          {contextBudgetPct}%
                        </span>
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={6}>
                    {item.description}
                    {item.shortcut && (
                      <kbd className="ml-2 font-mono text-[10px] opacity-75">{item.shortcut}</kbd>
                    )}
                  </TooltipContent>
                </Tooltip>
              )
            })}
            <PanelOverflow
              items={hidden}
              onRegisterTrigger={onRegisterTrigger}
              onSelect={onOpenTab}
            />
          </>
        )}
      </div>
    </EnsureTooltipProvider>
  )
})

const ConversationWorkspaceControls = React.memo(function ConversationWorkspaceControls({
  sessionId,
  source,
  activeProject,
  branchName,
  branchMaxWidth = 112,
  headerWidth,
  externalApps,
  contextMeasurement,
  showDesktopDock,
  dockOpen,
  activeTab,
  terminalRunningCount,
  onOpenTab,
  onRegisterTrigger
}: ConversationWorkspaceControlsProps): React.JSX.Element {
  const { messages } = useConversationTranscript(showDesktopDock ? null : source, {
    throttleMs: 250
  })
  const subagentSummary = useSessionSubagentSummary(showDesktopDock ? null : sessionId)
  const storeContextMeasurement = useSessionContextMeasurement(showDesktopDock ? null : sessionId)
  const effectiveContextMeasurement = storeContextMeasurement ?? contextMeasurement
  const hasMessages = messages.length > 0
  const editedCount = React.useMemo(
    () =>
      showDesktopDock ? 0 : extractChatEditedFileCount(messages, activeProject?.rootPath ?? null),
    [activeProject?.rootPath, messages, showDesktopDock]
  )
  const blockerCount = React.useMemo(
    () => (showDesktopDock ? 0 : (extractLatestTaskProgress(messages)?.blockers.length ?? 0)),
    [messages, showDesktopDock]
  )

  const contextBudgetPct = showDesktopDock
    ? null
    : computeContextBudgetPct(effectiveContextMeasurement)

  return (
    <ConversationWorkspacePanelStrip
      activeProject={activeProject}
      activeTab={activeTab}
      blockerCount={blockerCount}
      branchMaxWidth={branchMaxWidth}
      branchName={branchName}
      contextBudgetPct={contextBudgetPct}
      dockOpen={dockOpen}
      editedCount={editedCount}
      externalApps={externalApps}
      hasContextMeasurement={Boolean(effectiveContextMeasurement)}
      hasMessages={hasMessages}
      headerWidth={headerWidth}
      sessionId={sessionId}
      showDesktopDock={showDesktopDock}
      subagentSummary={subagentSummary}
      terminalRunningCount={terminalRunningCount}
      onOpenTab={onOpenTab}
      onRegisterTrigger={onRegisterTrigger}
    />
  )
})

interface ChatHeaderProps {
  readonly session: ChatActiveSessionSlice
  readonly busy: boolean
  readonly reloadConversation?: (id: string) => void
  readonly externalApps: WorkspaceExternalAppsController
  readonly contextMeasurement?: ContextMeasurement
  readonly showDesktopDock: boolean
  readonly dockOpen: boolean
  readonly activeTab: WorkspaceDockTab
  readonly terminalRunningCount: number
  readonly onOpenTab: (tab: WorkspaceDockTab) => void
  readonly onRegisterTrigger: (key: WorkspaceDockTab, node: HTMLButtonElement | null) => void
}

function measureHeaderContentWidth(header: HTMLElement): number | null {
  if (header.clientWidth <= 0) return null
  const style = window.getComputedStyle(header)
  const paddingLeft = Number.parseFloat(style.paddingLeft) || 0
  const paddingRight = Number.parseFloat(style.paddingRight) || 0
  return Math.max(0, Math.floor(header.clientWidth - paddingLeft - paddingRight))
}

const ChatHeader = React.memo(function ChatHeader({
  session,
  busy,
  reloadConversation,
  externalApps,
  contextMeasurement,
  showDesktopDock,
  dockOpen,
  activeTab,
  terminalRunningCount,
  onOpenTab,
  onRegisterTrigger
}: ChatHeaderProps): React.JSX.Element {
  const headerRef = React.useRef<HTMLElement>(null)
  const [branchTier, setBranchTier] = React.useState<BranchWidthTier>('full')
  // Remember the last header width observed while the desktop dock is closed so
  // closing the dock mounts the real panel triggers on commit 1 without a 1-frame
  // PanelOverflow flash or lost focus restoration.
  const [panelHeaderWidth, setPanelHeaderWidth] = React.useState(Infinity)
  const showDesktopDockRef = React.useRef(showDesktopDock)
  const headerMode = session.activeConversation
    ? 'conversation'
    : session.activeProject
      ? 'project'
      : 'empty'

  React.useLayoutEffect(() => {
    const header = headerRef.current
    if (!header || !window.ResizeObserver) return
    let frameId: number | null = null
    let pendingWidth: number | null = null

    const commitWidth = (width: number): void => {
      const nextTier = toBranchWidthTier(width)
      setBranchTier((prev) => (prev === nextTier ? prev : nextTier))
      if (!showDesktopDockRef.current) {
        const effectiveWidth = toEffectivePanelWidth(width)
        setPanelHeaderWidth((prev) => (prev === effectiveWidth ? prev : effectiveWidth))
      }
    }

    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      pendingWidth = Math.floor(entry.contentRect.width)
      if (frameId !== null) return
      frameId = window.requestAnimationFrame(() => {
        frameId = null
        if (pendingWidth !== null) {
          const width = pendingWidth
          pendingWidth = null
          commitWidth(width)
        }
      })
    })
    observer.observe(header)
    return () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId)
      observer.disconnect()
    }
  }, [headerMode])

  React.useLayoutEffect(() => {
    showDesktopDockRef.current = showDesktopDock
    const header = headerRef.current
    if (!header) return
    const measured = measureHeaderContentWidth(header)
    if (measured === null) return
    const nextTier = toBranchWidthTier(measured)
    setBranchTier((prev) => (prev === nextTier ? prev : nextTier))
    if (!showDesktopDock) {
      const effectiveWidth = toEffectivePanelWidth(measured)
      setPanelHeaderWidth((prev) => (prev === effectiveWidth ? prev : effectiveWidth))
    }
  }, [headerMode, showDesktopDock])

  if (session.activeConversation) {
    const activeProject = session.activeProject
    const branchName = session.activeConversation.branchName
    const showBranchName = Boolean(branchName) && branchTier !== 'hidden'
    const tightBranch = branchTier === 'tight'

    return (
      <header
        ref={headerRef}
        aria-label="Conversation workspace"
        className="workspace-header-safe flex h-12 shrink-0 items-center gap-3 border-b border-border-hairline px-4 sm:px-5"
        role="group"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {activeProject && (
            <>
              <div className="min-w-0 max-w-44 shrink">
                <Button
                  aria-label={`Workspace: ${activeProject.name}${activeProject.rootPath ? ` (${activeProject.rootPath})` : ''}`}
                  className="h-7 max-w-full gap-1.5 rounded-lg px-2 text-xs font-normal text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                  ink={false}
                  type="button"
                  variant="ghost"
                  onClick={() => session.startNewChat(activeProject)}
                >
                  <FolderIcon aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="min-w-0 truncate">{activeProject.name}</span>
                </Button>
              </div>
              <span
                aria-hidden="true"
                className="shrink-0 select-none text-xs text-text-tertiary/60"
              >
                /
              </span>
            </>
          )}
          <span
            className="min-w-0 truncate text-[13px] font-medium text-text-primary"
            title={session.activeConversation.title}
          >
            {session.activeConversation.title}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {showBranchName && branchName && (
            <span
              className={cn(
                'truncate text-xs text-text-secondary',
                tightBranch ? 'max-w-20' : 'max-w-28'
              )}
              title={branchName}
            >
              {branchName}
            </span>
          )}
          <SessionControls
            key={session.activeConversation.id + '-controls'}
            busy={busy}
            sessionId={session.activeConversation.id}
            onReload={reloadConversation}
          />
        </div>
        <ConversationWorkspaceControls
          key={session.activeConversation.id}
          activeProject={session.activeProject}
          activeTab={activeTab}
          branchMaxWidth={tightBranch ? 80 : 112}
          branchName={showBranchName ? branchName : undefined}
          contextMeasurement={contextMeasurement}
          dockOpen={dockOpen}
          externalApps={externalApps}
          headerWidth={panelHeaderWidth}
          sessionId={session.activeConversation.id}
          showDesktopDock={showDesktopDock}
          source={session.transcript}
          terminalRunningCount={terminalRunningCount}
          onOpenTab={onOpenTab}
          onRegisterTrigger={onRegisterTrigger}
        />
      </header>
    )
  }

  if (session.activeProject) {
    return (
      <header
        ref={headerRef}
        aria-label="Conversation workspace"
        className="workspace-header-safe flex h-12 shrink-0 items-center justify-end gap-3 px-4 sm:px-5"
        role="group"
      >
        <ConversationWorkspaceControls
          activeProject={session.activeProject}
          activeTab={activeTab}
          contextMeasurement={contextMeasurement}
          dockOpen={dockOpen}
          externalApps={externalApps}
          headerWidth={panelHeaderWidth}
          sessionId={null}
          showDesktopDock={showDesktopDock}
          source={null}
          terminalRunningCount={terminalRunningCount}
          onOpenTab={onOpenTab}
          onRegisterTrigger={onRegisterTrigger}
        />
      </header>
    )
  }

  return <div aria-hidden="true" className="workspace-header-safe h-12 shrink-0" />
})

export { ChatHeader }
