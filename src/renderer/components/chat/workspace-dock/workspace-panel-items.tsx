import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type { SubagentSessionSummary } from '@renderer/stores'
import {
  BotIcon,
  FileDiffIcon,
  FolderTreeIcon,
  ListChecksIcon,
  MoreHorizontalIcon,
  TerminalIcon
} from 'lucide-react'
import * as React from 'react'
import { getContextBudgetToneClass, type WorkspaceDockTab } from './workspace-dock-helpers'

interface PanelStatus {
  readonly editedCount: number
  readonly terminalRunningCount: number
  readonly blockerCount: number
  readonly contextBudgetPct: number | null
  readonly subagentSummary: SubagentSessionSummary
}

interface PanelItem {
  readonly id: WorkspaceDockTab
  readonly label: string
  readonly description: string
  readonly icon: React.ReactNode
  readonly count?: number
  readonly status?: string
  readonly dot?: string
  readonly shortcut?: string
}

function ContextRing({ percent }: { percent: number | null }): React.JSX.Element {
  const value = Math.max(0, Math.min(100, percent ?? 0))
  return (
    <svg
      aria-hidden="true"
      className="size-3.5 shrink-0 -rotate-90"
      fill="none"
      viewBox="0 0 16 16"
      stroke="currentColor"
      strokeWidth="1.75"
    >
      <circle className="opacity-35" cx="8" cy="8" r="6" />
      {value > 0 && (
        <circle
          className={getContextBudgetToneClass(percent)}
          cx="8"
          cy="8"
          r="6"
          pathLength="100"
          strokeDasharray={`${value} 100`}
          strokeLinecap="round"
        />
      )}
    </svg>
  )
}

function getPanelItem(
  id: WorkspaceDockTab,
  label: string,
  status: PanelStatus,
  shortcut?: string
): PanelItem {
  const { editedCount, terminalRunningCount, blockerCount, contextBudgetPct, subagentSummary } =
    status
  const base = { id, label, shortcut }
  switch (id) {
    case 'changes':
      return {
        ...base,
        icon: <FileDiffIcon aria-hidden="true" className="size-3.5" />,
        description: editedCount ? `Changes (${editedCount})` : label,
        count: editedCount,
        dot: editedCount ? 'bg-brand' : undefined
      }
    case 'files':
      return {
        ...base,
        icon: <FolderTreeIcon aria-hidden="true" className="size-3.5" />,
        description: label
      }
    case 'terminal':
      return {
        ...base,
        icon: <TerminalIcon aria-hidden="true" className="size-3.5" />,
        description: terminalRunningCount ? `Terminal (${terminalRunningCount} running)` : label,
        dot: terminalRunningCount ? 'bg-success' : undefined
      }
    case 'agents': {
      const {
        waitingApprovalCount,
        waitingParentCount,
        needsDecisionCount,
        failedOrPartialCount,
        waitingMergeCount,
        mergeConflictCount,
        queuedCount,
        runningCount,
        wrappingUpCount,
        totalCount
      } = subagentSummary
      const states = [
        {
          count: waitingApprovalCount,
          text: 'waiting approval',
          short: 'pending',
          dot: 'bg-warning'
        },
        {
          count: waitingParentCount,
          text: 'waiting for reply',
          short: 'waiting',
          dot: 'bg-warning'
        },
        {
          count: needsDecisionCount,
          text: needsDecisionCount === 1 ? 'needs a decision' : 'need a decision',
          short: needsDecisionCount === 1 ? 'decision' : 'decisions',
          dot: 'bg-warning'
        },
        {
          count: mergeConflictCount,
          text: mergeConflictCount === 1 ? 'merge conflict' : 'merge conflicts',
          short: mergeConflictCount === 1 ? 'conflict' : 'conflicts',
          dot: 'bg-warning'
        },
        { count: failedOrPartialCount, text: 'incomplete', dot: 'bg-destructive' },
        { count: waitingMergeCount, text: 'ready to merge', short: 'ready', dot: 'bg-brand' },
        { count: runningCount + wrappingUpCount, text: 'running', dot: 'bg-brand' },
        { count: queuedCount, text: 'queued', dot: 'bg-text-tertiary' }
      ].filter((item) => item.count > 0)
      const detail = states.map((item) => `${item.count} ${item.text}`).join(', ')
      const first = states[0]
      const count = first?.count ?? totalCount
      const status = first?.short ?? first?.text ?? (count === 1 ? 'agent' : 'agents')
      return {
        ...base,
        icon: <BotIcon aria-hidden="true" className="size-3.5" />,
        description: totalCount ? `Agents (${detail || totalCount})` : label,
        count,
        status: count ? `${count > 99 ? '99+' : count} ${status}` : undefined,
        dot: first?.dot
      }
    }
    case 'plan':
      return {
        ...base,
        icon: <ListChecksIcon aria-hidden="true" className="size-3.5" />,
        description: blockerCount
          ? `Plan (${blockerCount} ${blockerCount === 1 ? 'blocker' : 'blockers'})`
          : label,
        dot: blockerCount ? 'bg-destructive' : undefined
      }
    case 'context':
      return {
        ...base,
        icon: <ContextRing percent={contextBudgetPct} />,
        description: contextBudgetPct === null ? label : `Context (${contextBudgetPct}%)`
      }
  }
}

// Reserve a slot for "more" only when needed. Pick the active panel and live
// work first, then restore the original order for arrows and numbered shortcuts.
function fitPanelItems(items: PanelItem[], width: number, selected?: WorkspaceDockTab) {
  const slots = Math.floor((width + 2) / 30)
  if (slots >= items.length) return { shown: items, hidden: [] }
  const limit = Math.max(selected ? 1 : 0, slots - 1)
  const priority = (item: PanelItem): number => {
    if (item.id === selected) return 0
    if (item.id === 'agents' && item.dot) return 1
    if (item.id === 'plan' && item.dot) return 2
    if (item.dot) return 3
    return 4
  }
  const visible = items.toSorted((a, b) => priority(a) - priority(b)).slice(0, limit)
  return {
    shown: items.filter((item) => visible.includes(item)),
    hidden: items.filter((item) => !visible.includes(item))
  }
}

function PanelOverflow({
  items,
  onSelect,
  onRegisterTrigger,
  onFocusSelection
}: {
  items: PanelItem[]
  onSelect: (tab: WorkspaceDockTab) => void
  onRegisterTrigger?: (tab: WorkspaceDockTab, node: HTMLButtonElement | null) => void
  onFocusSelection?: () => void
}): React.JSX.Element | null {
  const picked = React.useRef(false)
  if (!items.length) return null
  const dot = ['bg-warning', 'bg-destructive', 'bg-brand', 'bg-success'].find((tone) =>
    items.some((item) => item.dot === tone)
  )
  const activity = items
    .filter((item) => item.dot)
    .map((item) => item.description)
    .join(' · ')
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={(node) => {
            for (const item of items) onRegisterTrigger?.(item.id, node)
          }}
          aria-description={activity || undefined}
          aria-label="More workspace panels"
          className="relative size-7 shrink-0 rounded-[7px] text-text-secondary hover:bg-surface-hover hover:text-text-primary aria-expanded:bg-surface-active"
          ink={false}
          size="icon-sm"
          title={activity || 'More workspace panels'}
          type="button"
          variant="ghost"
        >
          <MoreHorizontalIcon aria-hidden="true" className="size-3.5" />
          {dot && (
            <span
              aria-hidden="true"
              className={cn('absolute top-1 right-1 size-1.5 rounded-full', dot)}
            />
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="min-w-48 max-w-80"
        onCloseAutoFocus={(event) => {
          // Escape still returns to the trigger. A selection opens its own
          // focus target, which the menu would otherwise immediately blur.
          if (!picked.current) return
          picked.current = false
          event.preventDefault()
          onFocusSelection?.()
        }}
      >
        {items.map((item) => (
          <DropdownMenuItem
            key={item.id}
            onSelect={() => {
              picked.current = true
              onSelect(item.id)
            }}
          >
            {item.icon}
            <span className="min-w-0 flex-1 whitespace-normal">{item.description}</span>
            {item.shortcut && (
              <kbd aria-hidden="true" className="font-mono text-[11px] text-text-tertiary">
                {item.shortcut}
              </kbd>
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export { fitPanelItems, getPanelItem, PanelOverflow }
