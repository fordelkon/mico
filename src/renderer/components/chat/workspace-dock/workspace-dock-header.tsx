import {
  EnsureTooltipProvider,
  IconTooltipButton,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { EMPTY_SUBAGENT_SUMMARY, type SubagentSessionSummary } from '@renderer/stores'
import { Maximize2Icon, Minimize2Icon, XIcon } from 'lucide-react'
import * as React from 'react'
import {
  CONTEXT_BUDGET_BADGE_THRESHOLD,
  type DesktopPlatform,
  formatTabShortcutHint,
  getContextBudgetToneClass,
  type WorkspaceDockTab,
  type WorkspaceDockTabDefinition
} from './workspace-dock-helpers'
import { fitPanelItems, getPanelItem, PanelOverflow } from './workspace-panel-items'

interface WorkspaceDockHeaderProps {
  readonly visibleTabs: readonly WorkspaceDockTabDefinition[]
  readonly resolvedActiveTab: WorkspaceDockTab
  readonly stripWidth: number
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
  readonly onPreloadTab?: (tab: WorkspaceDockTab) => void
  readonly onTabListKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void
  readonly onRegisterTabRef: (tab: WorkspaceDockTab, node: HTMLButtonElement | null) => void
  readonly onToggleExpand: () => void
  readonly onClose: () => void
}

const WorkspaceDockHeader = React.memo(function WorkspaceDockHeader({
  visibleTabs,
  resolvedActiveTab,
  stripWidth,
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
  onPreloadTab,
  onTabListKeyDown,
  onRegisterTabRef,
  onToggleExpand,
  onClose
}: WorkspaceDockHeaderProps): React.JSX.Element {
  const items = visibleTabs.map(({ id, label }, index) =>
    getPanelItem(
      id,
      label,
      {
        editedCount,
        terminalRunningCount,
        blockerCount,
        contextBudgetPct,
        subagentSummary
      },
      formatTabShortcutHint(index, platform)
    )
  )
  const { shown, hidden } = fitPanelItems(items, stripWidth, resolvedActiveTab)
  const showPercent =
    contextBudgetPct !== null &&
    contextBudgetPct >= CONTEXT_BUDGET_BADGE_THRESHOLD &&
    stripWidth >= items.length * 30 + 30
  const compact = isIconOnlyTabs || hidden.length > 0
  const expandLabel =
    resolvedActiveTab === 'agents'
      ? expanded
        ? 'Restore side-by-side chat'
        : 'Expand agent chat'
      : expanded
        ? 'Restore workspace panel width'
        : 'Expand workspace panel'
  const list = React.useRef<HTMLDivElement>(null)
  return (
    <EnsureTooltipProvider delayDuration={500} disableHoverableContent skipDelayDuration={300}>
      <div className="workspace-dock-header flex h-12 shrink-0 items-center gap-2 border-b border-border-hairline px-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-0.5">
          <div
            ref={list}
            aria-label="Workspace panels"
            className="flex min-w-0 items-center gap-0.5"
            data-tab-layout={compact ? 'icon' : 'label'}
            role="tablist"
            onKeyDown={onTabListKeyDown}
          >
            {shown.map((item) => {
              const selected = resolvedActiveTab === item.id
              const withPercent = item.id === 'context' && showPercent
              return (
                <Tooltip key={item.id} disableHoverableContent>
                  <TooltipTrigger asChild>
                    <button
                      ref={(node) => onRegisterTabRef(item.id, node)}
                      aria-controls={panelId}
                      aria-label={item.id === 'terminal' ? item.label : item.description}
                      aria-selected={selected}
                      className={cn(
                        'relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 text-xs transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset focus-visible:outline-none motion-reduce:transition-none',
                        compact
                          ? cn('h-7 rounded-[7px]', withPercent ? 'px-1.5' : 'w-7')
                          : 'h-12 px-2',
                        selected
                          ? cn('font-medium text-text-primary', compact && 'bg-surface-active')
                          : cn(
                              'text-text-secondary hover:text-text-primary',
                              compact && 'hover:bg-surface-hover'
                            )
                      )}
                      id={getTabId(item.id)}
                      role="tab"
                      tabIndex={selected ? 0 : -1}
                      type="button"
                      onClick={() => onTabChange(item.id)}
                      onFocus={() => onPreloadTab?.(item.id)}
                      onPointerEnter={() => onPreloadTab?.(item.id)}
                    >
                      {(compact || item.id === 'context') && item.icon}
                      {!compact && <span>{item.label}</span>}
                      {!compact && Boolean(item.count) && (
                        <span className="text-[11px] text-text-secondary tabular-nums">
                          {item.count}
                        </span>
                      )}
                      {withPercent && (
                        <span
                          className={cn(
                            'text-[11px] tabular-nums',
                            getContextBudgetToneClass(contextBudgetPct)
                          )}
                        >
                          {contextBudgetPct}%
                        </span>
                      )}
                      {item.dot && (compact || item.id !== 'changes') && (
                        <span
                          aria-hidden="true"
                          className={cn(
                            'size-1.5 shrink-0 rounded-full',
                            compact && 'absolute top-1 right-1',
                            item.dot
                          )}
                        />
                      )}
                      {selected && !compact && (
                        <span
                          aria-hidden="true"
                          className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-text-primary"
                        />
                      )}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={6}>
                    {item.description}
                    <kbd className="ml-2 font-mono text-[10px] opacity-75">{item.shortcut}</kbd>
                  </TooltipContent>
                </Tooltip>
              )
            })}
          </div>
          <PanelOverflow
            items={hidden}
            onFocusSelection={() => {
              list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus()
            }}
            onSelect={onTabChange}
          />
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
              label={expandLabel}
              size="icon-sm"
              tooltip={expandLabel}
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
})

export { WorkspaceDockHeader }
