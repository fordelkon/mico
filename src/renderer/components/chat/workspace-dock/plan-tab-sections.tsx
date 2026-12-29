import type {
  SubagentRunState,
  TaskGraphNode,
  TaskGraphNodeStatus,
  TaskProgress
} from '@mico/protocol'
import { Button, Skeleton } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { useSubagentLiveActivity, useSubagentRun } from '@renderer/stores'
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronRightIcon,
  CircleDotIcon,
  CircleIcon,
  FileCode2Icon,
  XCircleIcon
} from 'lucide-react'
import * as React from 'react'
import { type SubagentGlyphTone, SubagentStateGlyph } from '../subagent-status-glyph'

function formatRoleLabel(role: string): string {
  const trimmed = role.trim()
  if (!trimmed) return 'Agent'
  return trimmed[0].toUpperCase() + trimmed.slice(1)
}

function getSubagentGlyphTone(state: SubagentRunState): SubagentGlyphTone {
  switch (state) {
    case 'running':
    case 'wrapping_up':
      return 'active'
    case 'waiting_approval':
    case 'waiting_parent':
    case 'needs_decision':
    case 'waiting_merge':
    case 'partial_budget':
    case 'timeout':
      return 'warning'
    case 'failed':
      return 'error'
    case 'completed':
    case 'merged':
      return 'success'
    case 'queued':
    case 'aborted':
    case 'discarded':
      return 'muted'
  }
}

interface TaskNodeStatusMeta {
  readonly label: string
  readonly textClass: string
}

const TASK_NODE_STATUS_META = {
  verified: { label: 'Verified', textClass: 'text-success' },
  in_progress: { label: 'In progress', textClass: 'text-brand' },
  blocked: { label: 'Blocked', textClass: 'text-warning' },
  failed: { label: 'Failed', textClass: 'text-destructive' },
  pending: { label: 'Pending', textClass: 'text-text-tertiary' },
  superseded: { label: 'Superseded', textClass: 'text-text-tertiary' }
} as const satisfies Record<TaskGraphNodeStatus, TaskNodeStatusMeta>

function renderNodeStatusIcon(status: TaskGraphNodeStatus): React.JSX.Element {
  switch (status) {
    case 'verified':
      return (
        <CheckCircle2Icon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-success" />
      )
    case 'in_progress':
      return <CircleDotIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-brand" />
    case 'blocked':
      return (
        <AlertTriangleIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-warning" />
      )
    case 'failed':
      return (
        <XCircleIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-destructive" />
      )
    case 'pending':
    case 'superseded':
      return (
        <CircleIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-text-tertiary" />
      )
  }
}

function PlanSkeleton(): React.JSX.Element {
  return (
    <div className="space-y-3" role="status">
      <span className="sr-only">Loading session plan…</span>
      <div aria-hidden="true" className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <Skeleton className="h-3.5 w-24 motion-reduce:animate-none" />
          <Skeleton className="h-3.5 w-12 motion-reduce:animate-none" />
        </div>
        <Skeleton className="h-1.5 w-full rounded-full motion-reduce:animate-none" />
        <Skeleton className="h-10 w-full rounded-lg motion-reduce:animate-none" />
        <Skeleton className="h-10 w-full rounded-lg motion-reduce:animate-none" />
      </div>
    </div>
  )
}

function TaskGraphNodeItem({
  node,
  sessionId,
  onSelectFile,
  onOpenAgent
}: {
  node: TaskGraphNode
  sessionId?: string
  onSelectFile?: (relativePath: string) => void
  onOpenAgent?: (runId: string) => void
}): React.JSX.Element {
  const statusMeta: TaskNodeStatusMeta = TASK_NODE_STATUS_META[node.status]
  const isSuperseded = node.status === 'superseded'
  const assignedRunId = node.assignedRunId
  const assignedRun = useSubagentRun(sessionId || null, assignedRunId ?? null)
  const liveActivity = useSubagentLiveActivity(sessionId || null, assignedRunId ?? null)

  return (
    <li className="flex items-start gap-2.5 py-2.5 first:pt-1 last:pb-1">
      {renderNodeStatusIcon(node.status)}

      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="space-y-0.5">
          <p
            className={cn(
              'text-xs font-medium wrap-anywhere',
              isSuperseded ? 'text-text-tertiary line-through' : 'text-foreground'
            )}
          >
            {node.title}
          </p>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-text-tertiary">
            <span className={cn('font-medium', statusMeta.textClass)}>{statusMeta.label}</span>
            {node.role && (
              <span className="rounded-sm bg-surface-well px-1.5 py-0.5 text-[10px] font-medium text-text-secondary">
                {formatRoleLabel(node.role)}
              </span>
            )}
            <span className="font-mono">{node.nodeId}</span>
            {node.attemptCount > 0 && (
              <span className="tabular-nums">
                {node.attemptCount} {node.attemptCount === 1 ? 'attempt' : 'attempts'}
              </span>
            )}
            {assignedRunId && (
              <span className="inline-flex items-center gap-1">
                {assignedRun ? (
                  <SubagentStateGlyph
                    phase={liveActivity.phase}
                    seed={assignedRun.runId}
                    state={assignedRun.state}
                    tone={getSubagentGlyphTone(assignedRun.state)}
                  />
                ) : null}
                {onOpenAgent ? (
                  <button
                    aria-label={`Inspect agent ${assignedRunId}`}
                    className="inline-flex cursor-pointer items-center gap-0.5 rounded-sm px-1 py-0.5 text-[11px] font-medium text-text-secondary transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none"
                    type="button"
                    onClick={() => onOpenAgent(assignedRunId)}
                  >
                    <span>Inspect</span>
                    <span aria-hidden="true">↗</span>
                  </button>
                ) : null}
              </span>
            )}
          </div>
        </div>

        {node.dependsOn.length > 0 && (
          <div className="flex flex-wrap items-center gap-1 text-[11px] text-text-tertiary">
            <span>Depends on</span>
            {node.dependsOn.map((depId) => (
              <span
                key={depId}
                className="rounded-sm bg-surface-well px-1.5 py-0.5 font-mono text-[11px] text-text-secondary"
              >
                {depId}
              </span>
            ))}
          </div>
        )}

        {node.scopeFiles.length > 0 && (
          <div className="flex flex-wrap items-center gap-1">
            {node.scopeFiles.map((filePath) =>
              onSelectFile ? (
                <button
                  key={filePath}
                  className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md bg-surface-well/65 px-1.5 py-0.5 font-mono text-[11px] text-text-secondary transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none"
                  title={`Open ${filePath}`}
                  type="button"
                  onClick={() => onSelectFile(filePath)}
                >
                  <FileCode2Icon
                    aria-hidden="true"
                    className="size-3 shrink-0 text-text-tertiary"
                  />
                  <span className="truncate">{filePath}</span>
                </button>
              ) : (
                <span
                  key={filePath}
                  className="inline-flex max-w-full items-center gap-1 rounded-md bg-surface-well/65 px-1.5 py-0.5 font-mono text-[11px] text-text-secondary"
                >
                  <FileCode2Icon
                    aria-hidden="true"
                    className="size-3 shrink-0 text-text-tertiary"
                  />
                  <span className="truncate">{filePath}</span>
                </span>
              )
            )}
          </div>
        )}

        {(node.acceptanceCheck || node.evidenceReceiptId) && (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-text-secondary">
            {node.acceptanceCheck && (
              <span className="min-w-0 wrap-anywhere">
                <span className="text-text-tertiary">Check </span>
                <code className="font-mono text-foreground">{node.acceptanceCheck}</code>
              </span>
            )}
            {node.evidenceReceiptId && (
              <span className="inline-flex items-center gap-1 text-success">
                <CheckCircle2Icon aria-hidden="true" className="size-3 shrink-0" />
                <span>Receipt</span>
                <code className="font-mono">{node.evidenceReceiptId}</code>
              </span>
            )}
          </div>
        )}

        {node.notes && (
          <p className="whitespace-pre-wrap text-[11px] leading-relaxed text-text-secondary wrap-anywhere">
            {node.notes}
          </p>
        )}
      </div>
    </li>
  )
}

function TaskGraphSection({
  nodes,
  goal,
  sessionId,
  onSelectFile,
  onOpenAgent
}: {
  nodes: readonly TaskGraphNode[]
  goal?: string
  sessionId?: string
  onSelectFile?: (relativePath: string) => void
  onOpenAgent?: (runId: string) => void
}): React.JSX.Element {
  const totalCount = nodes.length
  const verifiedCount = nodes.filter((node) => node.status === 'verified').length
  const progressPct = totalCount > 0 ? Math.round((verifiedCount / totalCount) * 100) : 0
  const allVerified = totalCount > 0 && verifiedCount === totalCount

  return (
    <section aria-label="Task graph" className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[11px] font-medium uppercase tracking-wider text-text-tertiary">
          Task graph
        </h3>
        <span className="text-[11px] text-text-tertiary tabular-nums">{progressPct}%</span>
      </div>

      {goal ? (
        <p className="whitespace-pre-wrap text-xs font-medium text-foreground wrap-anywhere">
          {goal}
        </p>
      ) : null}

      <div
        aria-label="Task graph verification progress"
        aria-valuemax={totalCount}
        aria-valuemin={0}
        aria-valuenow={verifiedCount}
        className="h-1.5 w-full overflow-hidden rounded-full bg-surface-well-strong"
        role="progressbar"
      >
        <div
          className={cn(
            'h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none',
            allVerified ? 'bg-success' : 'bg-brand'
          )}
          style={{ width: `${progressPct}%` }}
        />
      </div>

      <ol className="divide-y divide-border-hairline">
        {nodes.map((node) => (
          <TaskGraphNodeItem
            key={node.nodeId}
            node={node}
            sessionId={sessionId}
            onOpenAgent={onOpenAgent}
            onSelectFile={onSelectFile}
          />
        ))}
      </ol>
    </section>
  )
}

function CollapsibleHandoffNotes({
  progress,
  copyFeedback,
  onCopyNextSteps
}: {
  readonly progress: TaskProgress
  readonly copyFeedback: string
  readonly onCopyNextSteps: () => void
}): React.JSX.Element {
  const [expanded, setExpanded] = React.useState(false)
  const panelId = React.useId()
  const doneCount = progress.completed.length
  const nextCount = progress.next.length

  return (
    <section aria-label="Handoff notes" className="rounded-lg bg-surface-well/45">
      <button
        aria-controls={panelId}
        aria-expanded={expanded}
        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-xs transition-colors hover:bg-surface-hover/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none"
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-text-secondary">
          <ChevronRightIcon
            aria-hidden="true"
            className={cn(
              'size-3 shrink-0 text-text-tertiary transition-transform duration-150 motion-reduce:transition-none',
              expanded && 'rotate-90'
            )}
          />
          <span>Handoff notes</span>
        </span>
        <span className="flex shrink-0 items-center gap-2 text-[11px] text-text-tertiary tabular-nums">
          {doneCount > 0 ? <span>{doneCount} done</span> : null}
          {nextCount > 0 ? <span>{nextCount} next</span> : null}
        </span>
      </button>

      {expanded ? (
        <div
          className="space-y-3 border-t border-border-hairline px-3 py-2.5 text-xs leading-relaxed text-text-secondary"
          id={panelId}
        >
          {progress.next.length > 0 && (
            <div className="space-y-1.5">
              <p className="flex items-center gap-1.5 font-medium text-foreground">
                <ArrowRightIcon aria-hidden="true" className="size-3.5 text-brand" />
                <span>Next steps</span>
              </p>
              <ul aria-label="Next steps" className="list-disc space-y-1 pl-4">
                {progress.next.map((note, index) => (
                  <li className="whitespace-pre-wrap wrap-anywhere" key={index}>
                    {note}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {progress.completed.length > 0 && (
            <div className="space-y-1.5">
              <p className="flex items-center gap-1.5 font-medium text-foreground">
                <CheckIcon aria-hidden="true" className="size-3.5 text-success" />
                <span>Completed</span>
              </p>
              <ul aria-label="Completed" className="list-disc space-y-1 pl-4">
                {progress.completed.map((note, index) => (
                  <li className="whitespace-pre-wrap wrap-anywhere" key={index}>
                    {note}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {progress.next.length > 0 && (
            <div className="flex items-center justify-between gap-3 pt-0.5">
              <span className="text-[11px] text-text-secondary" role="status">
                {copyFeedback}
              </span>
              <Button
                className="shrink-0 text-xs"
                ink={false}
                size="xs"
                type="button"
                variant="outline"
                onClick={onCopyNextSteps}
              >
                Copy next steps
              </Button>
            </div>
          )}
        </div>
      ) : null}
    </section>
  )
}

export { CollapsibleHandoffNotes, PlanSkeleton, TaskGraphSection }
