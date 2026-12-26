import { type SubagentRunState, toolLabel } from '@mico/protocol'
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Paper,
  Spinner
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import { isRunActive, useSubagentRun, useSubagentsByToolCall } from '@renderer/stores'
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  BanIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  GitBranchIcon,
  ShieldAlertIcon
} from 'lucide-react'
import * as React from 'react'
import { Markdown } from '../../../markdown/markdown'
import { formatSubagentSteps } from '../../subagent-steps'
import {
  type DecodedSubagentEntry,
  decodeSubagentTrace,
  type SubagentCardToolName
} from './subagent-trace-decoder'
import type { ToolActivityPart, ToolActivityState } from './tool-trace-summary'

function formatCardRole(role: string): string {
  const trimmed = role.trim()
  if (!trimmed) return 'Agent'
  return trimmed[0].toUpperCase() + trimmed.slice(1)
}

function formatCardTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0 tok'
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M tok`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k tok`
  return `${Math.round(tokens)} tok`
}

type SubagentCardTone = 'active' | 'warning' | 'success' | 'error' | 'muted'

type SubagentCardStatus = {
  readonly label: string
  readonly tone: SubagentCardTone
}

function formatCardState(
  state: SubagentRunState | undefined,
  status: string | undefined,
  activityState: ToolActivityState
): SubagentCardStatus {
  if (state) {
    switch (state) {
      case 'waiting_approval':
        return { label: 'Waiting approval', tone: 'warning' }
      case 'running':
        return { label: 'Running', tone: 'active' }
      case 'queued':
        return { label: 'Queued', tone: 'muted' }
      case 'wrapping_up':
        return { label: 'Wrapping up', tone: 'active' }
      case 'waiting_merge':
        return { label: 'Ready to merge', tone: 'warning' }
      case 'partial_budget':
        return { label: 'Budget reached', tone: 'warning' }
      case 'timeout':
        return { label: 'Timed out', tone: 'warning' }
      case 'failed':
        return { label: 'Failed', tone: 'error' }
      case 'completed':
        return { label: 'Completed', tone: 'success' }
      case 'merged':
        return { label: 'Merged', tone: 'success' }
      case 'aborted':
        return { label: 'Aborted', tone: 'muted' }
      case 'discarded':
        return { label: 'Discarded', tone: 'muted' }
    }
  }

  if (status === 'running_in_background') return { label: 'Background', tone: 'active' }
  if (status === 'completed') return { label: 'Completed', tone: 'success' }
  if (status === 'failed') return { label: 'Failed', tone: 'error' }
  if (status === 'timeout') return { label: 'Timed out', tone: 'warning' }
  if (status === 'aborted') return { label: 'Aborted', tone: 'muted' }

  if (activityState === 'denied') return { label: 'Denied', tone: 'error' }
  if (activityState === 'failed') return { label: 'Failed', tone: 'error' }
  if (activityState === 'completed') return { label: 'Completed', tone: 'success' }
  if (activityState === 'incomplete') return { label: 'Interrupted', tone: 'muted' }
  if (activityState === 'awaiting-approval') return { label: 'Waiting approval', tone: 'warning' }
  return { label: 'Running', tone: 'active' }
}

function CardStatusIcon({
  state,
  tone
}: {
  readonly state?: SubagentRunState
  readonly tone: 'active' | 'warning' | 'success' | 'error' | 'muted'
}): React.JSX.Element {
  if (state === 'waiting_approval') {
    return <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
  }
  if (state === 'waiting_merge') {
    return <GitBranchIcon aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
  }
  if (tone === 'active') {
    return (
      <Spinner
        aria-hidden="true"
        aria-label={undefined}
        className="size-3.5 shrink-0 text-brand"
        role={undefined}
      />
    )
  }
  if (tone === 'success') {
    return <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
  }
  if (tone === 'error') {
    return <CircleAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
  }
  if (tone === 'warning') {
    return <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
  }
  return <BanIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
}

interface SubagentCardProps {
  readonly part: ToolActivityPart
  readonly toolName: SubagentCardToolName
  readonly sessionId?: string
  readonly activityState: ToolActivityState
  readonly onOpenAgent?: (runId: string) => void
}

function SubagentReport({
  headline,
  summary
}: {
  headline: string
  summary: string
}): React.JSX.Element {
  const firstLine = summary.split('\n', 1)[0].trim()
  const preview = firstLine.replace(/^#{1,6}\s+/, '').replace(/\*\*|`/g, '')

  return (
    <Collapsible className="mt-0.5 min-w-0 pl-5">
      <CollapsibleTrigger
        aria-label={`Report for ${headline}`}
        className="flex w-full min-w-0 cursor-pointer items-center gap-1 rounded-sm py-0.5 text-left text-text-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 transition-transform duration-150 group-data-[state=open]/collapsible:rotate-90 motion-reduce:transition-none"
        />
        <span className="shrink-0 font-medium">Report</span>
        <span className="truncate text-text-tertiary group-data-[state=open]/collapsible:hidden">
          {preview.length > 220 ? preview.slice(0, 220) + '…' : preview}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent ink={false}>
        <div
          aria-label={`Report for ${headline}`}
          className="mt-1 max-h-[min(60vh,40rem)] overflow-auto rounded-sm py-1 pr-2 text-text-primary wrap-anywhere focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          role="region"
          tabIndex={0}
        >
          <Markdown isStreaming={false} text={summary} />
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

function SubagentCardRow({
  entry,
  sessionId,
  activityState,
  onOpenAgent
}: Pick<SubagentCardProps, 'sessionId' | 'activityState' | 'onOpenAgent'> & {
  entry: DecodedSubagentEntry
}): React.JSX.Element {
  const { runId } = entry
  const run = useSubagentRun(sessionId, runId)
  const headline =
    run?.title?.trim() ||
    entry.title ||
    run?.task.trim() ||
    entry.task ||
    run?.workerId ||
    entry.workerId ||
    runId ||
    'Subagent'
  const state = run?.state ?? entry.state
  const active = state ? isRunActive(state) : entry.status === 'running_in_background'
  const statusInfo = formatCardState(state, entry.status, activityState)
  // A resumed run can outlive the saved tool result. Avoid replaying a previous attempt's error.
  const fallback = !run || run.state === entry.state ? entry : undefined
  const worktreeState = run?.worktree?.state ?? fallback?.worktreeState
  const conflict = state === 'waiting_merge' && worktreeState === 'conflict'
  const steps = run
    ? formatSubagentSteps(run.budget)
    : entry.stepsUsed !== undefined
      ? `${entry.stepsUsed} ${entry.stepsUsed === 1 ? 'step' : 'steps'}`
      : undefined
  const tokens = run?.usage.totalTokens ?? entry.totalTokens
  const files = run?.worktree?.diffStat?.filesChanged ?? fallback?.filesChanged
  const metaParts = [
    steps,
    tokens && tokens > 0 ? formatCardTokens(tokens) : undefined,
    run?.worktree?.diffStat?.filesChanged === 0
      ? 'No file changes'
      : files
        ? `${files} ${files === 1 ? 'file' : 'files'}`
        : undefined,
    !active && state !== 'waiting_merge' && worktreeState === 'ready_for_merge'
      ? 'Changes awaiting review'
      : undefined
  ].filter(Boolean)

  const rawError = active ? undefined : (run?.error ?? fallback?.error)?.trim()
  const error =
    run?.state === 'timeout'
      ? `Active time limit reached after ${Math.ceil(run.budget.timeoutMs / 1000)} seconds.`
      : rawError
  const summary = active ? undefined : (run?.summary ?? fallback?.summary)?.trim()

  return (
    <div className="flex min-w-0 flex-col gap-0.5 py-2 first:pt-0 last:pb-0" data-run-state={state}>
      <div className="relative flex min-w-0 items-center gap-2">
        <CardStatusIcon state={state} tone={statusInfo.tone} />
        <span
          className="line-clamp-2 min-w-0 flex-1 text-[13px] font-medium text-text-primary wrap-anywhere"
          title={headline}
        >
          {headline}
        </span>
        <span
          className={cn(
            'shrink-0 text-[11px] font-medium',
            statusInfo.tone === 'warning'
              ? 'text-warning'
              : statusInfo.tone === 'error'
                ? 'text-destructive'
                : statusInfo.tone === 'success'
                  ? 'text-success'
                  : statusInfo.tone === 'active'
                    ? 'text-brand'
                    : 'text-text-tertiary'
          )}
        >
          {conflict ? 'Merge conflict' : statusInfo.label}
        </span>
        {runId && onOpenAgent ? (
          <Button
            className="static h-6 shrink-0 gap-1 px-1.5 text-[11px] text-text-secondary after:absolute after:inset-0 hover:text-text-primary"
            title={`Open conversation · ${headline}`}
            ink={false}
            size="xs"
            type="button"
            variant="ghost"
            onClick={() => onOpenAgent(runId)}
          >
            <span>Inspect</span>
            <ArrowUpRightIcon aria-hidden="true" className="size-3" />
          </Button>
        ) : null}
      </div>

      <div className="min-w-0 pl-5.5 text-xs text-text-tertiary">
        <span>{formatCardRole(run?.role ?? entry.role)}</span>
        {metaParts.length > 0 && <span className="tabular-nums"> · {metaParts.join(' · ')}</span>}
        {error && (
          <p
            className={cn(
              'mt-0.5 max-h-24 overflow-auto whitespace-pre-wrap wrap-anywhere',
              statusInfo.tone === 'warning' ? 'text-warning' : 'text-destructive'
            )}
          >
            {error}
          </p>
        )}
      </div>
      {summary && summary !== rawError && summary !== error && (
        <SubagentReport headline={headline} summary={summary} />
      )}
    </div>
  )
}

const SubagentCard = React.memo(function SubagentCard({
  part,
  toolName,
  sessionId,
  activityState,
  onOpenAgent
}: SubagentCardProps): React.JSX.Element {
  const rawOutput = 'output' in part ? part.output : undefined
  const decoded = React.useMemo(
    () => decodeSubagentTrace(toolName, part.input, rawOutput),
    [part.input, rawOutput, toolName]
  )

  const spawned = useSubagentsByToolCall(
    sessionId,
    toolName === 'SpawnAgent' ? part.toolCallId : null
  )
  const entries = React.useMemo((): readonly DecodedSubagentEntry[] => {
    // Run snapshots can arrive before the batch result, or hydrate one at a time on replay.
    if (spawned.length > 0 && decoded.targetRunIds.length === 0) {
      return spawned.map(({ runId, role }) => ({ runId, role }))
    }
    if (decoded.entries.length === 1 && !decoded.entries[0].runId && decoded.primaryRunId) {
      return [{ ...decoded.entries[0], runId: decoded.primaryRunId }]
    }
    if (decoded.entries.length > 0) return decoded.entries
    return [{ role: 'agent', title: toolLabel(toolName) }]
  }, [decoded, spawned, toolName])
  return (
    <section
      aria-label={`${toolLabel(toolName)} subagent activity`}
      className="my-1 w-full min-w-0"
      data-subagent-tool={toolName}
    >
      <Paper
        className={cn(
          'rounded-xl border border-border-subtle px-3 py-2 text-xs text-foreground [--ll-paper:var(--surface-primary)]',
          'has-[[data-run-state=waiting_approval]]:border-warning/45 has-[[data-run-state=waiting_approval]]:bg-warning-surface/35'
        )}
        ink={false}
        radius={12}
        seed={part.toolCallId}
        shadow="none"
        stock="slip"
      >
        <div className="divide-y divide-border-hairline/70">
          {entries.map((entry, index) => (
            <SubagentCardRow
              key={entry.runId ?? entry.workerId ?? index}
              entry={entry}
              sessionId={sessionId}
              activityState={activityState}
              onOpenAgent={onOpenAgent}
            />
          ))}
        </div>
        {part.state === 'output-error' && part.errorText && (
          <p className="mt-1 max-h-24 overflow-auto pl-5.5 whitespace-pre-wrap text-destructive wrap-anywhere">
            {part.errorText}
          </p>
        )}
        {decoded.timedOut ? (
          <p className="mt-1 pl-5.5 text-[11px] text-warning">
            Wait timed out. Pending agents were left running.
          </p>
        ) : null}
      </Paper>
    </section>
  )
})

export { SubagentCard, type SubagentCardProps }
