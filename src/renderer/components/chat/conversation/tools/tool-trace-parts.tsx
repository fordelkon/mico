import { getToolPresentation } from '@mico/protocol'
import { getClockNow, useSharedClockNow } from '@renderer/stores'
import {
  BookOpenIcon,
  FilePenLineIcon,
  FilePlus2Icon,
  FileSearchIcon,
  ListChecksIcon,
  SearchIcon,
  TerminalIcon,
  UsersIcon,
  WrenchIcon
} from 'lucide-react'
import * as React from 'react'
import type { ToolNodeState, ToolSummary } from './tool-trace-summary'

function ToolIcon({ toolName }: { toolName: string }): React.JSX.Element {
  const Icon = {
    command: TerminalIcon,
    edit: FilePenLineIcon,
    handoff: ListChecksIcon,
    research: UsersIcon,
    search: SearchIcon,
    read: FileSearchIcon,
    skill: BookOpenIcon,
    write: FilePlus2Icon,
    tool: WrenchIcon
  }[getToolPresentation(toolName).iconKind]
  return <Icon aria-hidden="true" className="size-3.5" />
}

/** The row's leading marker: the tool's icon in a node box, tinted by run state. */
function ToolNode({
  state,
  toolName
}: {
  state: ToolNodeState
  toolName: string
}): React.JSX.Element {
  return (
    <span aria-hidden="true" className="agent-activity__node" data-state={state}>
      <ToolIcon toolName={toolName} />
    </span>
  )
}

function ToolInlineSummary({ summary }: { summary: ToolSummary }): React.JSX.Element | null {
  if (summary.kind === 'failure') return null
  if (summary.kind === 'diff') {
    return (
      <span className="agent-activity__meta font-mono tabular-nums" title={summary.text}>
        <span className="font-medium text-(--chat-diff-added)">+{summary.added}</span>
        <span className="font-medium text-(--chat-diff-removed)">-{summary.removed}</span>
      </span>
    )
  }
  if (summary.kind === 'output') {
    if (!summary.text) return null
    return (
      <span className="agent-activity__meta font-mono" title={summary.text}>
        <span className="min-w-0 truncate">{summary.text}</span>
      </span>
    )
  }
  if (summary.isError) return null
  const display = summary.chip ?? summary.text
  if (!display) return null
  return (
    <span
      aria-live={summary.announce ? 'polite' : undefined}
      className="agent-activity__meta tabular-nums"
      title={summary.text}
    >
      <span className="min-w-0 truncate">{display}</span>
    </span>
  )
}

function ToolSummaryLine({ summary }: { summary: ToolSummary }): React.JSX.Element {
  if (summary.kind === 'failure') {
    return (
      <div className="agent-activity__result agent-activity__result--error">
        <div>{summary.text}</div>
        {summary.detail ? (
          <div className="agent-activity__error-detail font-mono">{summary.detail}</div>
        ) : null}
      </div>
    )
  }
  if (summary.kind === 'diff') {
    return (
      <div className="agent-activity__result flex items-center gap-2 font-mono text-xs tabular-nums">
        <span className="font-medium text-(--chat-diff-added)">+{summary.added}</span>
        <span className="font-medium text-(--chat-diff-removed)">-{summary.removed}</span>
        <span className="sr-only">{summary.text}</span>
      </div>
    )
  }
  if (summary.kind === 'message') {
    return (
      <div
        aria-live={summary.announce ? 'polite' : undefined}
        className={
          summary.isError
            ? 'agent-activity__result agent-activity__result--error'
            : 'agent-activity__result'
        }
      >
        {summary.text}
      </div>
    )
  }
  return (
    <div className="agent-activity__result agent-activity__result--output">
      <pre>{summary.text}</pre>
    </div>
  )
}

function useElapsedSeconds(active: boolean): number {
  const now = useSharedClockNow(active)
  const [anchor, setAnchor] = React.useState<{
    readonly active: boolean
    readonly startedAt: number
  }>(() => ({ active, startedAt: getClockNow() }))
  let startedAt = anchor.startedAt
  if (anchor.active !== active) {
    startedAt = now
    setAnchor({ active, startedAt: now })
  }
  if (!active) return 0
  return Math.max(0, Math.floor((now - startedAt) / 1_000))
}

const ElapsedSecondsLabel = React.memo(function ElapsedSecondsLabel({
  active,
  className,
  minSeconds = 1,
  prefix = '',
  renderEmpty = false
}: {
  active: boolean
  className?: string
  minSeconds?: number
  prefix?: string
  renderEmpty?: boolean
}): React.JSX.Element | null {
  const elapsedSeconds = useElapsedSeconds(active)
  const visible = active && elapsedSeconds >= minSeconds
  if (!visible && !renderEmpty) return null
  return (
    <span aria-hidden="true" className={className}>
      {visible ? `${prefix}${elapsedSeconds}s` : null}
    </span>
  )
})

export { ElapsedSecondsLabel, ToolInlineSummary, ToolNode, ToolSummaryLine, useElapsedSeconds }
