import { DropdownMenuItem, IconMenuButton } from '@mico/ui'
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
import type * as React from 'react'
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
        failedOrPartialCount,
        waitingMergeCount,
        mergeConflictCount,
        runningCount,
        wrappingUpCount,
        totalCount
      } = subagentSummary
      const states = [
        { count: waitingApprovalCount, text: 'waiting approval', dot: 'bg-warning' },
        {
          count: mergeConflictCount,
          text: mergeConflictCount === 1 ? 'merge conflict' : 'merge conflicts',
          dot: 'bg-warning'
        },
        { count: failedOrPartialCount, text: 'incomplete', dot: 'bg-destructive' },
        { count: waitingMergeCount, text: 'ready to merge', dot: 'bg-brand' },
        { count: runningCount + wrappingUpCount, text: 'active', dot: 'bg-brand' }
      ].filter((item) => item.count > 0)
      const detail = states.map((item) => `${item.count} ${item.text}`).join(', ')
      return {
        ...base,
        icon: <BotIcon aria-hidden="true" className="size-3.5" />,
        description: totalCount ? `Agents (${detail || totalCount})` : label,
        count: states[0]?.count ?? totalCount,
        dot: states[0]?.dot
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

// Keep keyboard shortcuts tied to the full list, independent of how many icons fit.
function fitPanelItems(items: PanelItem[], width: number, selected?: WorkspaceDockTab) {
  const slots = Math.floor((width + 2) / 30)
  if (slots >= items.length) return { shown: items, hidden: [] }
  const shown = items.slice(0, Math.max(selected ? 1 : 0, slots - 1))
  const active = items.find((item) => item.id === selected)
  if (active && !shown.includes(active)) shown[shown.length - 1] = active
  return { shown, hidden: items.filter((item) => !shown.includes(item)) }
}

function PanelOverflow({
  items,
  onSelect,
  onRegisterTrigger
}: {
  items: PanelItem[]
  onSelect: (tab: WorkspaceDockTab) => void
  onRegisterTrigger?: (tab: WorkspaceDockTab, node: HTMLButtonElement | null) => void
}): React.JSX.Element | null {
  if (!items.length) return null
  const dot = ['bg-warning', 'bg-destructive', 'bg-brand', 'bg-success'].find((tone) =>
    items.some((item) => item.dot === tone)
  )
  return (
    <IconMenuButton
      ref={(node) => {
        for (const item of items) onRegisterTrigger?.(item.id, node)
      }}
      className="relative size-7 shrink-0 rounded-[7px] text-text-secondary hover:bg-surface-hover hover:text-text-primary aria-expanded:bg-surface-active"
      icon={
        <>
          <MoreHorizontalIcon aria-hidden="true" className="size-3.5" />
          {dot && (
            <span
              aria-hidden="true"
              className={cn('absolute top-1 right-1 size-1.5 rounded-full', dot)}
            />
          )}
        </>
      }
      ink={false}
      label="More workspace panels"
      menuAlign="end"
      menuContentClassName="min-w-48 max-w-80"
      size="icon-sm"
      title="More workspace panels"
    >
      {items.map((item) => (
        <DropdownMenuItem key={item.id} onSelect={() => onSelect(item.id)}>
          {item.icon}
          <span className="min-w-0 flex-1 whitespace-normal">{item.description}</span>
          {item.shortcut && (
            <kbd aria-hidden="true" className="font-mono text-[11px] text-text-tertiary">
              {item.shortcut}
            </kbd>
          )}
        </DropdownMenuItem>
      ))}
    </IconMenuButton>
  )
}

export { fitPanelItems, getPanelItem, PanelOverflow }
