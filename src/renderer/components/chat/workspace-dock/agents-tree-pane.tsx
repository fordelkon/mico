import type { SubagentRunRecord } from '@mico/protocol'
import { Badge, IconTooltipButton, Spinner } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import {
  AlertTriangleIcon,
  BanIcon,
  CheckIcon,
  CircleAlertIcon,
  ClockIcon,
  GitBranchIcon,
  MessagesSquareIcon,
  RefreshCwIcon,
  ShieldAlertIcon
} from 'lucide-react'
import type * as React from 'react'
import { formatSubagentSteps } from '../subagent-steps'
import {
  type AgentsFilterMode,
  type FlattenedAgentTreeItem,
  formatCompactTokens,
  formatRoleLabel,
  formatSubagentStateLabel,
  formatWorktreeStateLabel
} from './use-agents-tab'

function AgentStatusMarker({ run }: { readonly run: SubagentRunRecord }): React.JSX.Element {
  switch (run.state) {
    case 'waiting_approval':
      return <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
    case 'waiting_parent':
      return <MessagesSquareIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
    case 'running':
    case 'wrapping_up':
      return (
        <Spinner
          aria-hidden="true"
          aria-label={undefined}
          className="size-3.5 shrink-0 text-brand"
          role={undefined}
        />
      )
    case 'queued':
      return <ClockIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
    case 'waiting_merge':
      return <GitBranchIcon aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
    case 'partial_budget':
    case 'timeout':
      return <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
    case 'failed':
      return <CircleAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
    case 'completed':
    case 'merged':
      return <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
    case 'aborted':
    case 'discarded':
      return <BanIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
  }
}

interface AgentsTreePaneProps {
  readonly className?: string
  readonly filterMode: AgentsFilterMode
  readonly totalCount: number
  readonly activeCount: number
  readonly attentionCount: number
  readonly visibleItems: readonly FlattenedAgentTreeItem[]
  readonly selectedRunId: string | null
  readonly isRefreshing: boolean
  readonly treeListRef: React.RefObject<HTMLUListElement | null>
  readonly onFilterChange: (filter: AgentsFilterMode) => void
  readonly onSelectRun: (runId: string) => void
  readonly onFocusRun: (runId: string) => void
  readonly onTreeKeyDown: (event: React.KeyboardEvent<HTMLUListElement>) => void
  readonly onRefresh: () => void
}

function AgentsTreePane({
  className,
  filterMode,
  totalCount,
  activeCount,
  attentionCount,
  visibleItems,
  selectedRunId,
  isRefreshing,
  treeListRef,
  onFilterChange,
  onSelectRun,
  onFocusRun,
  onTreeKeyDown,
  onRefresh
}: AgentsTreePaneProps): React.JSX.Element {
  const filterOptions: readonly {
    readonly id: AgentsFilterMode
    readonly label: string
    readonly count: number
  }[] = [
    { id: 'all', label: 'All', count: totalCount },
    { id: 'active', label: 'Active', count: activeCount },
    { id: 'attention', label: 'Needs attention', count: attentionCount }
  ]

  return (
    <div className={cn('flex min-h-0 flex-col overflow-hidden bg-surface-primary', className)}>
      <div className="flex shrink-0 items-center justify-between gap-1 border-b border-border-hairline px-2.5 py-2">
        <div
          aria-label="Filter subagents"
          className="flex min-w-0 flex-wrap items-center gap-1"
          role="group"
        >
          {filterOptions.map((option) => {
            const pressed = filterMode === option.id
            return (
              <button
                aria-pressed={pressed}
                className={cn(
                  'inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none',
                  pressed
                    ? 'bg-surface-active text-text-primary'
                    : 'text-text-tertiary hover:bg-surface-hover hover:text-text-secondary'
                )}
                key={option.id}
                type="button"
                onClick={() => onFilterChange(option.id)}
              >
                <span>{option.label}</span>
                {option.count > 0 ? (
                  <span
                    className={cn(
                      'tabular-nums',
                      option.id === 'attention' && !pressed ? 'text-warning' : 'text-text-tertiary'
                    )}
                  >
                    {option.count}
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>

        <IconTooltipButton
          className="size-6 shrink-0 rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary"
          disabled={isRefreshing}
          icon={
            <RefreshCwIcon
              aria-hidden="true"
              className={cn('size-3.5', isRefreshing && 'motion-safe:animate-spin')}
            />
          }
          ink={false}
          label="Refresh agents"
          size="icon-xs"
          tooltip="Refresh agents"
          type="button"
          onClick={onRefresh}
        />
      </div>

      {visibleItems.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-4 py-8 text-center">
          <p className="text-xs font-medium text-text-primary">No matching agents</p>
          <p className="mt-1 text-[11px] text-text-tertiary">
            {filterMode === 'attention'
              ? 'No agents currently need approval, merge, or review.'
              : 'No active agents right now.'}
          </p>
        </div>
      ) : (
        <ul
          ref={treeListRef}
          aria-label="Subagents"
          className="min-h-0 flex-1 divide-y divide-border-hairline/70 overflow-y-auto overscroll-contain py-1"
          role="tree"
          onKeyDown={onTreeKeyDown}
        >
          {visibleItems.map((item) => {
            const { run, depth } = item
            const selected = run.runId === selectedRunId
            const hasWorktree = Boolean(run.worktree && run.worktree.state !== 'none')
            const headline = run.title?.trim() || run.task.trim() || run.workerId
            const stateLabel = formatSubagentStateLabel(run.state, run.worktree?.state)

            return (
              <li
                aria-level={depth + 1}
                aria-selected={selected}
                className="min-w-0"
                key={run.runId}
                role="treeitem"
              >
                <div className={cn('relative flex min-w-0', depth > 0 && 'pl-3')}>
                  {depth > 0 ? (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-y-0 left-2.5 w-px bg-border-hairline"
                    />
                  ) : null}
                  <button
                    className={cn(
                      'flex w-full min-w-0 cursor-pointer flex-col gap-1 px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 motion-reduce:transition-none',
                      selected
                        ? 'bg-brand-surface/55 text-text-primary'
                        : 'hover:bg-surface-hover/65 text-text-primary'
                    )}
                    data-agent-run-id={run.runId}
                    data-agent-state={run.state}
                    type="button"
                    onClick={() => onSelectRun(run.runId)}
                    onFocus={() => onFocusRun(run.runId)}
                  >
                    <div className="flex w-full min-w-0 flex-wrap items-center gap-1.5">
                      <AgentStatusMarker run={run} />
                      <Badge
                        className="h-4.5 px-1.5 text-[10px]"
                        ink={false}
                        size="sm"
                        variant={
                          run.state === 'waiting_approval' || run.state === 'waiting_parent'
                            ? 'warning'
                            : 'secondary'
                        }
                      >
                        {formatRoleLabel(run.role)}
                      </Badge>
                      <span className="ml-auto shrink-0 text-[10px] text-text-tertiary">
                        {stateLabel}
                      </span>
                    </div>

                    <p className="line-clamp-2 text-[13px] font-medium text-text-primary wrap-anywhere">
                      {headline}
                    </p>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-text-secondary tabular-nums">
                      <span>{formatSubagentSteps(run.budget)}</span>
                      {run.usage.totalTokens > 0 && (
                        <span>{formatCompactTokens(run.usage.totalTokens)}</span>
                      )}
                      {run.worktree?.diffStat?.filesChanged === 0 && <span>No file changes</span>}
                      {hasWorktree && run.worktree ? (
                        <span
                          className={cn(
                            'inline-flex items-center gap-0.5 font-medium',
                            run.worktree.state === 'ready_for_merge'
                              ? 'text-brand'
                              : run.worktree.state === 'conflict'
                                ? 'text-destructive'
                                : 'text-text-secondary'
                          )}
                        >
                          <GitBranchIcon aria-hidden="true" className="size-2.5" />
                          <span>{formatWorktreeStateLabel(run.worktree.state)}</span>
                        </span>
                      ) : null}
                    </div>
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

export { AgentsTreePane, type AgentsTreePaneProps }
