import type { ContextMeasurement } from '@mico/protocol'
import {
  Button,
  EnsureTooltipProvider,
  IconTooltipButton,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { isMacPlatform } from '@renderer/api'
import {
  type ChatActiveSessionSlice,
  type ConversationTranscriptSource,
  useConversationTranscript
} from '@renderer/hooks/chat'
import { useSessionSubagentSummary } from '@renderer/stores'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { BotIcon, FileDiffIcon, FolderTreeIcon, ListChecksIcon, TerminalIcon } from 'lucide-react'
import * as React from 'react'
import { ProjectSelector } from './composer/project-selector'
import { SessionControls } from './conversation/session-controls'
import { extractChatFileActivity } from './workspace-dock/chat-file-activity'
import {
  type WorkspaceExternalAppsController,
  WorkspaceExternalControls
} from './workspace-dock/external-app-menu'
import { extractLatestTaskProgress } from './workspace-dock/plan-tab'
import type { WorkspaceDockTab } from './workspace-dock/workspace-dock'

const CONTEXT_GAUGE_SHOW_PCT = 70
const CONTEXT_RING_RADIUS = 6
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS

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

interface ConversationWorkspaceControlsProps {
  readonly sessionId: string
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
  const showAgentsControl = subagentSummary.totalCount > 0 || (dockOpen && activeTab === 'agents')
  const agentsActiveCount = subagentSummary.runningCount + subagentSummary.wrappingUpCount
  const agentsShortcut = isMacPlatform() ? '⌘⌥A' : 'Ctrl+Alt+A'
  const agentsLabel =
    subagentSummary.waitingApprovalCount > 0
      ? `Agents (${subagentSummary.waitingApprovalCount} waiting approval)`
      : agentsActiveCount > 0
        ? `Agents (${agentsActiveCount} active)`
        : subagentSummary.totalCount > 0
          ? `Agents (${subagentSummary.totalCount})`
          : 'Agents'
  const agentsTooltip = `${agentsLabel} (${agentsShortcut})`
  const terminalTooltip = isMacPlatform() ? 'Terminal (⌘⌥T)' : 'Terminal (Ctrl+Alt+T)'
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

              {showAgentsControl && (
                <IconTooltipButton
                  ref={(node) => onRegisterTrigger('agents', node)}
                  aria-pressed={dockOpen && activeTab === 'agents'}
                  className={HEADER_ICON_BUTTON_CLASS}
                  icon={
                    <>
                      <BotIcon aria-hidden="true" className="size-3.5" />
                      {(subagentSummary.waitingApprovalCount > 0 ||
                        agentsActiveCount > 0 ||
                        subagentSummary.waitingMergeCount > 0 ||
                        subagentSummary.failedOrPartialCount > 0) && (
                        <span
                          aria-hidden="true"
                          className={cn(
                            'absolute top-1 right-1 size-1.5 rounded-full',
                            subagentSummary.waitingApprovalCount > 0
                              ? 'bg-warning'
                              : agentsActiveCount > 0 || subagentSummary.waitingMergeCount > 0
                                ? 'bg-brand'
                                : 'bg-destructive'
                          )}
                        />
                      )}
                    </>
                  }
                  ink={false}
                  label={agentsLabel}
                  size="icon-sm"
                  tooltip={agentsTooltip}
                  tooltipSide="bottom"
                  type="button"
                  onClick={() => onOpenTab('agents')}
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
    const terminalTooltip = isMacPlatform() ? 'Terminal (⌘⌥T)' : 'Terminal (Ctrl+Alt+T)'
    return (
      <header
        aria-label="Conversation workspace"
        className="workspace-header-safe flex h-12 shrink-0 items-center justify-end gap-3 px-4 sm:px-5"
        role="group"
      >
        <EnsureTooltipProvider delayDuration={500} disableHoverableContent skipDelayDuration={300}>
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
                </div>
              </>
            )}
          </div>
        </EnsureTooltipProvider>
      </header>
    )
  }

  return <div aria-hidden="true" className="workspace-header-safe h-12 shrink-0" />
}

export { ChatHeader }
