import {
  EnsureTooltipProvider,
  IconTooltipButton,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { EMPTY_SUBAGENT_SUMMARY, type SubagentSessionSummary } from '@renderer/stores'
import {
  BotIcon,
  FileDiffIcon,
  FolderTreeIcon,
  ListChecksIcon,
  Maximize2Icon,
  Minimize2Icon,
  TerminalIcon,
  XIcon
} from 'lucide-react'
import type * as React from 'react'
import {
  CONTEXT_BUDGET_BADGE_THRESHOLD,
  type DesktopPlatform,
  formatTabShortcutHint,
  getContextBudgetToneClass,
  type WorkspaceDockTab,
  type WorkspaceDockTabDefinition
} from './workspace-dock-helpers'

const CONTEXT_TAB_RING_RADIUS = 5.5
const CONTEXT_TAB_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_TAB_RING_RADIUS

function ContextTabRing({ budgetPct }: { readonly budgetPct: number | null }): React.JSX.Element {
  const clampedPct = budgetPct !== null ? Math.max(0, Math.min(100, budgetPct)) : 0
  const strokeDashoffset = CONTEXT_TAB_RING_CIRCUMFERENCE * (1 - clampedPct / 100)
  const progressClass =
    budgetPct !== null && budgetPct >= 95
      ? 'text-destructive'
      : budgetPct !== null && budgetPct >= 80
        ? 'text-warning'
        : 'text-current'

  return (
    <svg
      aria-hidden="true"
      className="size-3.5 shrink-0 -rotate-90"
      fill="none"
      viewBox="0 0 16 16"
    >
      <circle
        className="opacity-35"
        cx="8"
        cy="8"
        r={CONTEXT_TAB_RING_RADIUS}
        stroke="currentColor"
        strokeWidth="1.75"
      />
      {clampedPct > 0 && (
        <circle
          className={progressClass}
          cx="8"
          cy="8"
          r={CONTEXT_TAB_RING_RADIUS}
          stroke="currentColor"
          strokeDasharray={CONTEXT_TAB_RING_CIRCUMFERENCE}
          strokeDashoffset={strokeDashoffset}
          strokeLinecap="round"
          strokeWidth="1.75"
        />
      )}
    </svg>
  )
}

function renderCompactTabIcon(
  tabId: WorkspaceDockTab,
  budgetPct: number | null
): React.JSX.Element {
  switch (tabId) {
    case 'changes':
      return <FileDiffIcon aria-hidden="true" className="size-3.5" />
    case 'files':
      return <FolderTreeIcon aria-hidden="true" className="size-3.5" />
    case 'terminal':
      return <TerminalIcon aria-hidden="true" className="size-3.5" />
    case 'agents':
      return <BotIcon aria-hidden="true" className="size-3.5" />
    case 'plan':
      return <ListChecksIcon aria-hidden="true" className="size-3.5" />
    case 'context':
      return <ContextTabRing budgetPct={budgetPct} />
  }
}

interface WorkspaceDockHeaderProps {
  readonly visibleTabs: readonly WorkspaceDockTabDefinition[]
  readonly resolvedActiveTab: WorkspaceDockTab
  readonly isIconOnlyTabs: boolean
  readonly isNarrowViewport: boolean
  readonly expanded: boolean
  readonly platform: DesktopPlatform | null
  readonly panelId: string
  readonly getTabId: (tab: WorkspaceDockTab) => string
  readonly editedCount: number
  readonly blockerCount: number
  readonly terminalRunningCount: number
  readonly subagentSummary?: SubagentSessionSummary
  readonly contextBudgetPct: number | null
  readonly onTabChange: (tab: WorkspaceDockTab) => void
  readonly onTabListKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void
  readonly onRegisterTabRef: (tab: WorkspaceDockTab, node: HTMLButtonElement | null) => void
  readonly onToggleExpand: () => void
  readonly onClose: () => void
}

function WorkspaceDockHeader({
  visibleTabs,
  resolvedActiveTab,
  isIconOnlyTabs,
  isNarrowViewport,
  expanded,
  platform,
  panelId,
  getTabId,
  editedCount,
  blockerCount,
  terminalRunningCount,
  subagentSummary = EMPTY_SUBAGENT_SUMMARY,
  contextBudgetPct,
  onTabChange,
  onTabListKeyDown,
  onRegisterTabRef,
  onToggleExpand,
  onClose
}: WorkspaceDockHeaderProps): React.JSX.Element {
  const showContextBudgetPct =
    contextBudgetPct !== null && contextBudgetPct >= CONTEXT_BUDGET_BADGE_THRESHOLD

  return (
    <EnsureTooltipProvider delayDuration={500} disableHoverableContent skipDelayDuration={300}>
      <div className="workspace-dock-header flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border-hairline px-2.5">
        <div
          aria-label="Workspace panels"
          className={cn(
            'flex min-w-0 flex-1 gap-0.5',
            isIconOnlyTabs ? 'items-center' : 'items-stretch'
          )}
          data-tab-layout={isIconOnlyTabs ? 'icon' : 'label'}
          role="tablist"
          onKeyDown={onTabListKeyDown}
        >
          {visibleTabs.map((tab, tabIndex) => {
            const selected = resolvedActiveTab === tab.id
            const planAriaLabel =
              blockerCount > 0
                ? `Plan (${blockerCount} ${blockerCount === 1 ? 'blocker' : 'blockers'})`
                : 'Plan'
            const changesAriaLabel = editedCount > 0 ? `Changes (${editedCount})` : 'Changes'
            const agentsActiveCount = subagentSummary.runningCount + subagentSummary.wrappingUpCount
            const agentsAriaLabel =
              subagentSummary.waitingApprovalCount > 0
                ? `Agents (${subagentSummary.waitingApprovalCount} waiting approval)`
                : agentsActiveCount > 0
                  ? `Agents (${agentsActiveCount} active)`
                  : subagentSummary.waitingMergeCount > 0
                    ? `Agents (${subagentSummary.waitingMergeCount} ready to merge)`
                    : subagentSummary.totalCount > 0
                      ? `Agents (${subagentSummary.totalCount})`
                      : 'Agents'
            const contextAriaLabel =
              contextBudgetPct !== null ? `Context (${contextBudgetPct}%)` : 'Context'
            const compactAriaLabel =
              tab.id === 'plan'
                ? planAriaLabel
                : tab.id === 'changes'
                  ? changesAriaLabel
                  : tab.id === 'agents'
                    ? agentsAriaLabel
                    : tab.id === 'context'
                      ? contextAriaLabel
                      : tab.label
            const shortcutHint = formatTabShortcutHint(tabIndex, platform)
            const contextToneClass = getContextBudgetToneClass(contextBudgetPct)

            return (
              <Tooltip key={tab.id} disableHoverableContent>
                <TooltipTrigger asChild>
                  <button
                    ref={(node) => {
                      onRegisterTabRef(tab.id, node)
                    }}
                    aria-controls={panelId}
                    aria-label={
                      isIconOnlyTabs
                        ? compactAriaLabel
                        : tab.id === 'plan' && blockerCount > 0
                          ? planAriaLabel
                          : tab.id === 'agents' && subagentSummary.totalCount > 0
                            ? agentsAriaLabel
                            : tab.id === 'context' && contextBudgetPct !== null
                              ? contextAriaLabel
                              : undefined
                    }
                    aria-selected={selected}
                    className={cn(
                      isIconOnlyTabs
                        ? cn(
                            'relative inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 motion-reduce:transition-none',
                            tab.id === 'context' && showContextBudgetPct
                              ? 'w-auto gap-1 px-1.5'
                              : 'w-7'
                          )
                        : 'relative inline-flex h-12 shrink-0 cursor-pointer items-center gap-1.5 px-2 text-xs transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 motion-reduce:transition-none',
                      isIconOnlyTabs
                        ? selected
                          ? 'text-text-primary'
                          : 'text-text-tertiary hover:bg-surface-hover hover:text-text-primary'
                        : selected
                          ? 'font-medium text-text-primary'
                          : 'font-normal text-text-tertiary hover:text-text-secondary'
                    )}
                    id={getTabId(tab.id)}
                    role="tab"
                    tabIndex={selected ? 0 : -1}
                    type="button"
                    onClick={() => onTabChange(tab.id)}
                  >
                    {isIconOnlyTabs ? (
                      <>
                        {renderCompactTabIcon(tab.id, contextBudgetPct)}
                        {tab.id === 'context' && showContextBudgetPct ? (
                          <span
                            className={cn(
                              'text-[10px] leading-none tabular-nums',
                              contextToneClass
                            )}
                          >
                            {contextBudgetPct}%
                          </span>
                        ) : null}
                        {tab.id === 'changes' && editedCount > 0 ? (
                          <span
                            aria-hidden="true"
                            className="absolute top-1 right-1 size-1.5 rounded-full bg-brand"
                          />
                        ) : null}
                        {tab.id === 'terminal' && terminalRunningCount > 0 ? (
                          <span
                            aria-hidden="true"
                            className="absolute top-1 right-1 size-1.5 rounded-full bg-success"
                          />
                        ) : null}
                        {tab.id === 'agents' &&
                        (subagentSummary.waitingApprovalCount > 0 ||
                          agentsActiveCount > 0 ||
                          subagentSummary.waitingMergeCount > 0 ||
                          subagentSummary.failedOrPartialCount > 0) ? (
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
                        ) : null}
                        {tab.id === 'plan' && blockerCount > 0 ? (
                          <span
                            aria-hidden="true"
                            className="absolute top-1 right-1 size-1.5 rounded-full bg-destructive"
                          />
                        ) : null}
                        {selected ? (
                          <span
                            aria-hidden="true"
                            className="absolute inset-x-1 -bottom-2.5 h-[2px] rounded-full bg-text-primary"
                          />
                        ) : null}
                      </>
                    ) : (
                      <>
                        {tab.id === 'context' ? (
                          <ContextTabRing budgetPct={contextBudgetPct} />
                        ) : null}
                        <span>{tab.label}</span>
                        {tab.id === 'changes' && editedCount > 0 ? (
                          <span className="text-[11px] tabular-nums text-text-tertiary">
                            {editedCount}
                          </span>
                        ) : null}
                        {tab.id === 'context' && showContextBudgetPct ? (
                          <span className={cn('text-[11px] tabular-nums', contextToneClass)}>
                            {contextBudgetPct}%
                          </span>
                        ) : null}
                        {tab.id === 'terminal' && terminalRunningCount > 0 ? (
                          <span
                            aria-hidden="true"
                            className="size-1.5 shrink-0 rounded-full bg-success"
                          />
                        ) : null}
                        {tab.id === 'agents' && subagentSummary.totalCount > 0 ? (
                          <>
                            <span
                              className={cn(
                                'text-[11px] tabular-nums',
                                subagentSummary.waitingApprovalCount > 0
                                  ? 'font-medium text-warning'
                                  : agentsActiveCount > 0
                                    ? 'font-medium text-brand'
                                    : 'text-text-tertiary'
                              )}
                            >
                              {subagentSummary.waitingApprovalCount > 0
                                ? subagentSummary.waitingApprovalCount
                                : agentsActiveCount > 0
                                  ? agentsActiveCount
                                  : subagentSummary.totalCount}
                            </span>
                            {subagentSummary.waitingApprovalCount > 0 ||
                            agentsActiveCount > 0 ||
                            subagentSummary.waitingMergeCount > 0 ||
                            subagentSummary.failedOrPartialCount > 0 ? (
                              <span
                                aria-hidden="true"
                                className={cn(
                                  'size-1.5 shrink-0 rounded-full',
                                  subagentSummary.waitingApprovalCount > 0
                                    ? 'bg-warning'
                                    : agentsActiveCount > 0 || subagentSummary.waitingMergeCount > 0
                                      ? 'bg-brand'
                                      : 'bg-destructive'
                                )}
                              />
                            ) : null}
                          </>
                        ) : null}
                        {tab.id === 'plan' && blockerCount > 0 ? (
                          <span
                            aria-hidden="true"
                            className="size-1.5 shrink-0 rounded-full bg-destructive"
                          />
                        ) : null}
                        {selected ? (
                          <span
                            aria-hidden="true"
                            className="absolute inset-x-2 bottom-0 h-[2px] rounded-full bg-text-primary"
                          />
                        ) : null}
                      </>
                    )}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={6}>
                  <span className="inline-flex items-center gap-2">
                    <span>{compactAriaLabel}</span>
                    <kbd className="font-mono text-[10px] opacity-75">{shortcutHint}</kbd>
                  </span>
                </TooltipContent>
              </Tooltip>
            )
          })}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {!isNarrowViewport && (
            <IconTooltipButton
              className="size-7 rounded-[7px] text-text-secondary hover:bg-surface-hover hover:text-text-primary"
              icon={
                expanded ? (
                  <Minimize2Icon aria-hidden="true" className="size-3.5" />
                ) : (
                  <Maximize2Icon aria-hidden="true" className="size-3.5" />
                )
              }
              ink={false}
              label={expanded ? 'Restore workspace panel width' : 'Expand workspace panel'}
              size="icon-sm"
              tooltip={expanded ? 'Restore panel width' : 'Expand panel'}
              tooltipSide="bottom"
              type="button"
              onClick={onToggleExpand}
            />
          )}
          <IconTooltipButton
            className="size-7 rounded-[7px] text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            icon={<XIcon aria-hidden="true" className="size-3.5" />}
            ink={false}
            label="Close workspace panel"
            size="icon-sm"
            tooltip="Close workspace panel"
            tooltipSide="bottom"
            type="button"
            onClick={onClose}
          />
        </div>
      </div>
    </EnsureTooltipProvider>
  )
}

export { WorkspaceDockHeader }
