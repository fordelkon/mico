import type { ContextMeasurement } from '@mico/protocol'
import { Button, EnsureTooltipProvider, Tooltip, TooltipContent, TooltipTrigger } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { isMacPlatform } from '@renderer/api'
import {
  type ChatActiveSessionSlice,
  type ConversationTranscriptSource,
  useConversationTranscript
} from '@renderer/hooks/chat'
import { useSessionSubagentSummary } from '@renderer/stores'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import * as React from 'react'
import { ProjectSelector } from './composer/project-selector'
import { SessionControls } from './conversation/session-controls'
import { extractChatFileActivity } from './workspace-dock/chat-file-activity'
import {
  type WorkspaceExternalAppsController,
  WorkspaceExternalControls
} from './workspace-dock/external-app-menu'
import { extractLatestTaskProgress } from './workspace-dock/plan-tab'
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
  readonly externalApps: WorkspaceExternalAppsController
  readonly contextMeasurement?: ContextMeasurement
  readonly showDesktopDock: boolean
  readonly dockOpen: boolean
  readonly activeTab: WorkspaceDockTab
  readonly terminalRunningCount: number
  readonly onOpenTab: (tab: WorkspaceDockTab) => void
  readonly onRegisterTrigger: (key: WorkspaceDockTab, node: HTMLButtonElement | null) => void
}

function ConversationWorkspaceControls({
  sessionId,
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
  const subagentSummary = useSessionSubagentSummary(sessionId)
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

  const contextBudgetPct = computeContextBudgetPct(contextMeasurement)
  const controlsRef = React.useRef<HTMLDivElement>(null)
  const [headerWidth, setHeaderWidth] = React.useState(Infinity)
  React.useLayoutEffect(() => {
    const header = controlsRef.current?.closest('header')
    if (!header || !window.ResizeObserver) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setHeaderWidth(Math.floor(entry.contentRect.width))
    })
    observer.observe(header)
    return () => observer.disconnect()
  }, [])

  const prefix = isMacPlatform() ? '⌘⌥' : 'Ctrl+Alt+'
  const items = WORKSPACE_DOCK_TABS.filter(({ id }) => {
    if (id === 'files' || id === 'terminal') return Boolean(activeProject)
    if (!sessionId) return false
    if (id === 'plan') return hasMessages || blockerCount > 0
    if (id === 'context') return hasMessages || Boolean(contextMeasurement)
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

  // The observed content box excludes the OS caption buttons. Keep up to
  // 120px for the title, plus the session button and gaps, independently of
  // which icons or status labels were visible on the previous frame.
  const titleWidth = Math.min(120, headerWidth / 3)
  const available = headerWidth - (activeProject ? 41 : 0) - (sessionId ? titleWidth + 48 : 0)
  const { shown, hidden } = fitPanelItems(items, available)
  const spare = available - items.length * 30
  const showPercent =
    contextBudgetPct !== null && contextBudgetPct >= CONTEXT_BUDGET_BADGE_THRESHOLD && spare >= 36
  const showStatus = spare - (showPercent ? 36 : 0) >= 96

  return (
    <EnsureTooltipProvider delayDuration={500} disableHoverableContent skipDelayDuration={300}>
      <div ref={controlsRef} className="ml-auto flex shrink-0 items-center gap-0.5">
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
                        'relative shrink-0 rounded-[7px] text-xs font-normal text-text-secondary transition-colors duration-150 hover:bg-surface-hover hover:text-text-primary aria-pressed:bg-surface-active aria-pressed:text-text-primary motion-reduce:transition-none',
                        withPercent || withStatus ? 'h-7 gap-1.5 px-1.5' : 'size-7 px-0',
                        withStatus && 'rounded-full bg-surface-secondary px-2'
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
}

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

function ChatHeader({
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
  if (session.activeConversation) {
    return (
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
          {session.activeConversation.branchName && (
            <span
              className="ml-auto max-w-28 truncate text-xs text-text-secondary"
              title={session.activeConversation.branchName}
            >
              {session.activeConversation.branchName}
            </span>
          )}
        </div>
        <SessionControls
          key={session.activeConversation.id + '-controls'}
          busy={busy}
          sessionId={session.activeConversation.id}
          onReload={reloadConversation}
        />
        <ConversationWorkspaceControls
          key={session.activeConversation.id}
          activeProject={session.activeProject}
          activeTab={activeTab}
          contextMeasurement={contextMeasurement}
          dockOpen={dockOpen}
          externalApps={externalApps}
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
        aria-label="Conversation workspace"
        className="workspace-header-safe flex h-12 shrink-0 items-center justify-end gap-3 px-4 sm:px-5"
        role="group"
      >
        <ConversationWorkspaceControls
          activeProject={session.activeProject}
          activeTab={activeTab}
          dockOpen={dockOpen}
          externalApps={externalApps}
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
}

export { ChatHeader }
