import { type SubagentRunRecord, type SubagentRunState, toolLabel } from '@mico/protocol'
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Paper,
  Spinner
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import {
  isRunActive,
  useSubagentEvents,
  useSubagentRun,
  useSubagentRunsByIds,
  useSubagentsByToolCall,
  useSubagentThinking
} from '@renderer/stores'
import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  BanIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  ClockIcon,
  GitBranchIcon,
  MessagesSquareIcon,
  ShieldAlertIcon
} from 'lucide-react'
import * as React from 'react'
import { Markdown } from '../../../markdown/markdown'
import { formatElapsedDuration, formatSubagentSteps } from '../../subagent-steps'
import { currentTools, pendingParentQuestion } from '../../subagent-tools'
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

const toneClasses = {
  active: 'text-brand',
  warning: 'text-warning',
  success: 'text-success',
  error: 'text-destructive',
  muted: 'text-text-tertiary'
} satisfies Record<SubagentCardTone, string>

type SubagentCardStatus = {
  readonly label: string
  readonly tone: SubagentCardTone
}

function formatCardState(
  state: SubagentRunState | undefined,
  status: string | undefined,
  activityState: ToolActivityState
): SubagentCardStatus {
  if (status === 'launch_failed' && state === 'failed') {
    return { label: 'Failed to start', tone: 'error' }
  }
  if (state) {
    switch (state) {
      case 'waiting_approval':
        return { label: 'Waiting approval', tone: 'warning' }
      case 'waiting_parent':
        return { label: 'Waiting for reply', tone: 'warning' }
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
  readonly tone: SubagentCardTone
}): React.JSX.Element {
  if (state === 'queued') {
    return <ClockIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
  }
  if (state === 'waiting_approval') {
    return <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
  }
  if (state === 'waiting_parent') {
    return <MessagesSquareIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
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

function SubagentProgress({
  entries,
  sessionId,
  timedOut,
  activityState
}: Pick<SubagentCardProps, 'sessionId' | 'activityState'> & {
  entries: readonly DecodedSubagentEntry[]
  timedOut?: boolean
}): React.JSX.Element | null {
  const runIds = React.useMemo(
    () => entries.flatMap((entry) => (entry.runId ? [entry.runId] : [])),
    [entries]
  )
  const runs = useSubagentRunsByIds(sessionId, runIds)
  // A wait can return both terminal and still-running workers. Count only this call's targets.
  const counts = new Map<string, { tone: SubagentCardTone; count: number }>()
  let stillWaiting = false
  for (const entry of entries) {
    const run = entry.runId ? runs.get(entry.runId) : undefined
    const state = run?.state ?? entry.state
    // Already completed targets can later be resumed under the same run ID.
    if (timedOut && entry.state && isRunActive(entry.state) && (!run || isRunActive(run.state))) {
      stillWaiting = true
    }
    const status = formatCardState(state, entry.status, activityState)
    const label =
      state === 'waiting_merge' && (run?.worktree?.state ?? entry.worktreeState) === 'conflict'
        ? 'merge conflict'
        : status.label.toLowerCase()
    counts.set(label, { tone: status.tone, count: (counts.get(label)?.count ?? 0) + 1 })
  }
  const waitNotice = stillWaiting ? (
    <p className="mb-1 w-full text-[11px] text-warning">
      Wait timed out. Pending agents were left running.
    </p>
  ) : null
  if (entries.length === 1) return waitNotice
  return (
    <div
      aria-label="Batch progress"
      className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-border-hairline pb-2 text-[11px] font-medium tabular-nums"
      role="status"
    >
      <span className="text-xs text-text-primary">{entries.length} agents</span>
      {Array.from(counts, ([label, { tone, count }]) => (
        <span className={toneClasses[tone]} key={label}>
          {count} {label}
        </span>
      ))}
      {waitNotice}
    </div>
  )
}

function AgentDuration({ run }: { run: SubagentRunRecord }): React.JSX.Element {
  const ticking = run.state === 'running' || run.state === 'wrapping_up'
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (!ticking) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [ticking])
  // Checkpoints already exclude time spent waiting for approval.
  const elapsed = run.budget.elapsedMs + (ticking ? Math.max(0, now - run.updatedAt) : 0)
  return (
    <span className="tabular-nums" title="Active time">
      {formatElapsedDuration(elapsed)}
    </span>
  )
}

function AgentActivity({ run }: { run: SubagentRunRecord }): React.JSX.Element | null {
  const events = useSubagentEvents(run.sessionId, run.runId)
  const thinking = useSubagentThinking(run.sessionId, run.runId)
  const tools = React.useMemo(
    () =>
      events.length > 0
        ? currentTools(run.runId, run.budget.stepsUsed, events).filter(
            (tool) => tool.state === 'input-available'
          )
        : [],
    [events, run.runId, run.budget.stepsUsed]
  )
  const activity = tools.length
    ? `Using ${toolLabel(tools[0].toolName)}${tools.length > 1 ? ` +${tools.length - 1}` : ''}`
    : thinking
      ? 'Thinking'
      : null
  return activity ? (
    <>
      {' '}
      · <span className="text-text-secondary wrap-anywhere">{activity}</span>
    </>
  ) : null
}

function AgentQuestion({ run }: { run: SubagentRunRecord }): React.JSX.Element | null {
  const events = useSubagentEvents(run.sessionId, run.runId)
  const question = React.useMemo(() => pendingParentQuestion(events), [events])
  return question ? (
    <p
      role="status"
      className="mt-1 line-clamp-4 whitespace-pre-wrap text-text-primary wrap-anywhere"
    >
      {question.message}
    </p>
  ) : null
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
  toolName,
  sessionId,
  activityState,
  failedOperation,
  onOpenAgent
}: Pick<SubagentCardProps, 'toolName' | 'sessionId' | 'activityState' | 'onOpenAgent'> & {
  entry: DecodedSubagentEntry
  failedOperation?: SubagentCardToolName
}): React.JSX.Element {
  const { runId } = entry
  // A rejected operation can name a worker without changing its state or producing a report.
  const target = useSubagentRun(sessionId, runId)
  const run = failedOperation ? null : target
  const headline =
    target?.title?.trim() ||
    entry.title ||
    target?.task.trim() ||
    (failedOperation && runId) ||
    entry.task ||
    target?.workerId ||
    entry.workerId ||
    runId ||
    'Subagent'
  const state = run?.state ?? entry.state
  const waitingForReply = state === 'waiting_parent' && toolName === 'SpawnAgent'
  const active = state ? isRunActive(state) : entry.status === 'running_in_background'
  const statusInfo = formatCardState(state, entry.status, activityState)
  // A resumed run can outlive the saved tool result. Avoid replaying a previous attempt's error.
  const fallback = !run || run.state === entry.state ? entry : undefined
  const worktreeState = run?.worktree?.state ?? fallback?.worktreeState
  const conflict = state === 'waiting_merge' && worktreeState === 'conflict'
  const steps = run
    ? formatSubagentSteps(run.budget)
    : entry.stepsUsed !== undefined
      ? formatSubagentSteps({ stepsUsed: entry.stepsUsed })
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
        <span className={cn('shrink-0 text-[11px] font-medium', toneClasses[statusInfo.tone])}>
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
            <span>{waitingForReply ? 'Reply' : 'Inspect'}</span>
            <ArrowUpRightIcon aria-hidden="true" className="size-3" />
          </Button>
        ) : null}
      </div>

      <div className="min-w-0 pl-5.5 text-xs text-text-tertiary">
        <span>
          {failedOperation ? toolLabel(failedOperation) : formatCardRole(run?.role ?? entry.role)}
        </span>
        {run?.state === 'running' && <AgentActivity run={run} />}
        {run && run.state !== 'queued' && (
          <>
            {' '}
            · <AgentDuration run={run} />
          </>
        )}
        {metaParts.length > 0 && <span className="tabular-nums"> · {metaParts.join(' · ')}</span>}
        {waitingForReply && run && <AgentQuestion run={run} />}
        {active && entry.messages && (
          <div className="mt-1 space-y-1 text-text-secondary">
            <span className="text-[11px] font-medium text-text-tertiary">
              {entry.messages.length === 1 ? 'Worker update' : 'Worker updates'}
            </span>
            {entry.messages.map((message) => (
              <p className="whitespace-pre-wrap wrap-anywhere" key={message}>
                {message}
              </p>
            ))}
          </div>
        )}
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
  const failedOperation =
    activityState === 'failed' || activityState === 'denied' ? toolName : undefined
  const failureReason =
    part.state === 'output-error' && part.errorText.trim()
      ? part.errorText
      : activityState === 'denied'
        ? (part.state === 'output-denied' && part.approval.reason?.trim()) ||
          part.permission?.reason.trim() ||
          'Permission denied.'
        : undefined
  const rawOutput = !failedOperation && 'output' in part ? part.output : undefined
  const decoded = React.useMemo(
    () => decodeSubagentTrace(toolName, part.input, rawOutput),
    [part.input, rawOutput, toolName]
  )

  const spawned = useSubagentsByToolCall(
    sessionId,
    toolName === 'SpawnAgent' && !failedOperation ? part.toolCallId : null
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
          'has-[[data-run-state=waiting_approval]]:border-warning/45 has-[[data-run-state=waiting_approval]]:[--ll-stock:color-mix(in_oklab,var(--warning)_10%,var(--surface-primary))]'
        )}
        ink={false}
        radius={12}
        seed={part.toolCallId}
        shadow="none"
        stock="slip"
      >
        {!failedOperation && (entries.length > 1 || decoded.timedOut) && (
          <SubagentProgress
            entries={entries}
            sessionId={sessionId}
            activityState={activityState}
            timedOut={decoded.timedOut}
          />
        )}
        <div className="divide-y divide-border-hairline/70">
          {entries.map((entry, index) => (
            <SubagentCardRow
              key={entry.runId ?? entry.workerId ?? index}
              toolName={toolName}
              entry={entry}
              sessionId={sessionId}
              activityState={activityState}
              failedOperation={failedOperation}
              onOpenAgent={onOpenAgent}
            />
          ))}
        </div>
        {failureReason && (
          <p className="mt-1 max-h-24 overflow-auto pl-5.5 whitespace-pre-wrap text-destructive wrap-anywhere">
            {failureReason}
          </p>
        )}
      </Paper>
    </section>
  )
})

export { SubagentCard, type SubagentCardProps }
