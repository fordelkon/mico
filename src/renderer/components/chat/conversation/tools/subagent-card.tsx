import { type SubagentRunRecord, type SubagentRunState, toolLabel } from '@mico/protocol'
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger, Input, Paper } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import {
  formatLiveToolAction,
  isRunActive,
  type SubagentLiveActivity,
  type SubagentRecentToolItem,
  steerSubagent,
  useSessionActiveSubagents,
  useSubagentEvents,
  useSubagentLiveActivity,
  useSubagentRun,
  useSubagentRunsByIds,
  useSubagentsByToolCall
} from '@renderer/stores'
import { ArrowUpRightIcon, CheckIcon, ChevronRightIcon, CircleAlertIcon } from 'lucide-react'
import * as React from 'react'
import { Markdown } from '../../../markdown/markdown'
import {
  SubagentLiveDuration,
  SubagentStateGlyph,
  SubagentWorkingDots
} from '../../subagent-status-glyph'
import { formatElapsedDuration, formatSubagentSteps } from '../../subagent-steps'
import { pendingParentQuestion } from '../../subagent-tools'
import {
  type DecodedSubagentEntry,
  decodeSubagentTrace,
  mergeSpawnEntriesWithRuns,
  type SubagentCardToolName
} from './subagent-trace-decoder'
import type { ToolActivityPart, ToolActivityState } from './tool-trace-summary'

const MAX_RECENT_TOOLS_PREVIEW = 5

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

function formatToolDuration(durationMs: number): string {
  if (durationMs < 1_000) return `${Math.max(1, Math.round(durationMs))}ms`
  return formatElapsedDuration(durationMs)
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
  if (activityState === 'preparing') return { label: 'Drafting', tone: 'muted' }
  return { label: 'Running', tone: 'active' }
}

function resolveRowLiveHeadline(
  run: SubagentRunRecord | null,
  liveActivity: SubagentLiveActivity
): string | null {
  if (!run) return null
  if (run.state === 'queued') {
    if (liveActivity.phase !== 'preparing_worktree' && liveActivity.phase !== 'stagger_wait') {
      return null
    }
    return liveActivity.headline
  }
  if (run.state !== 'running' && run.state !== 'wrapping_up') {
    return null
  }
  if (liveActivity.phase === 'tool') {
    const activeTools = liveActivity.recentTools.filter((tool) => tool.state === 'running')
    const primary = activeTools[0]
    if (primary && !primary.target) {
      const suffix = liveActivity.activeToolCount > 1 ? ` +${liveActivity.activeToolCount - 1}` : ''
      return `Using ${toolLabel(primary.toolName)}${suffix}`
    }
  }
  return liveActivity.headline
}

function willRenderLiveDuration(run: SubagentRunRecord, showQueuedWait: boolean): boolean {
  if (run.state === 'queued') return showQueuedWait
  if (run.state === 'running' || run.state === 'wrapping_up') return true
  return run.budget.elapsedMs > 0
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
  let completedCount = 0
  let activeCount = 0
  let warningCount = 0
  let failedCount = 0
  let stillWaiting = false
  for (const entry of entries) {
    const run = entry.runId ? runs.get(entry.runId) : undefined
    const state = run?.state ?? entry.state
    // Already completed targets can later be resumed under the same run ID.
    if (timedOut && entry.state && isRunActive(entry.state) && (!run || isRunActive(run.state))) {
      stillWaiting = true
    }
    const status = formatCardState(state, entry.status, activityState)
    const isConflict =
      state === 'waiting_merge' && (run?.worktree?.state ?? entry.worktreeState) === 'conflict'
    const label = isConflict ? 'merge conflict' : status.label.toLowerCase()
    counts.set(label, { tone: status.tone, count: (counts.get(label)?.count ?? 0) + 1 })
    if (status.tone === 'success') completedCount += 1
    else if (status.tone === 'active') activeCount += 1
    else if (status.tone === 'warning') warningCount += 1
    else if (status.tone === 'error') failedCount += 1
  }
  const waitNotice = stillWaiting ? (
    <p className="mb-1 w-full text-[11px] text-warning">
      Wait timed out. Pending agents were left running.
    </p>
  ) : null
  if (entries.length === 1) return waitNotice
  const total = entries.length
  return (
    <div
      aria-label="Batch progress"
      className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border-hairline pb-2 text-[11px] font-medium tabular-nums"
      role="status"
    >
      <span className="text-xs text-text-primary">{total} agents</span>
      {Array.from(counts, ([label, { tone, count }]) => (
        <span className={toneClasses[tone]} key={label}>
          {count} {label}
        </span>
      ))}
      <span aria-hidden="true" className="subagent-progress-bar ml-auto">
        {completedCount > 0 ? (
          <span
            className="subagent-progress-bar__segment bg-success/80"
            style={{ width: `${(completedCount / total) * 100}%` }}
          />
        ) : null}
        {activeCount > 0 ? (
          <span
            className="subagent-progress-bar__segment bg-brand/70"
            style={{ width: `${(activeCount / total) * 100}%` }}
          />
        ) : null}
        {warningCount > 0 ? (
          <span
            className="subagent-progress-bar__segment bg-warning/85"
            style={{ width: `${(warningCount / total) * 100}%` }}
          />
        ) : null}
        {failedCount > 0 ? (
          <span
            className="subagent-progress-bar__segment bg-destructive/80"
            style={{ width: `${(failedCount / total) * 100}%` }}
          />
        ) : null}
      </span>
      {waitNotice}
    </div>
  )
}

function AgentQuestionReplyForm({
  questionId,
  runId,
  sessionId
}: {
  questionId: string
  runId: string
  sessionId: string
}): React.JSX.Element {
  const [draft, setDraft] = React.useState('')
  const [submitting, setSubmitting] = React.useState(false)
  const [submitError, setSubmitError] = React.useState<string | null>(null)
  const mountedRef = React.useRef(true)

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    event.stopPropagation()
    const trimmed = draft.trim()
    if (!trimmed || submitting) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      const response = await steerSubagent(sessionId, runId, trimmed, questionId)
      if (!mountedRef.current) return
      if (response.error) {
        setSubmitError(response.error)
      } else {
        setDraft('')
      }
    } catch (error) {
      if (!mountedRef.current) return
      setSubmitError(error instanceof Error ? error.message : 'Could not send reply.')
    } finally {
      if (mountedRef.current) {
        setSubmitting(false)
      }
    }
  }

  return (
    <>
      <form
        className="mt-1.5 flex items-center gap-1.5"
        onClick={(event) => event.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <Input
          aria-label="Quick reply to agent"
          className="h-7 min-w-0 flex-1 rounded-md border-border-subtle bg-surface-well/60 px-2 text-xs text-text-primary placeholder:text-text-tertiary"
          disabled={submitting}
          ink={false}
          placeholder="Reply directly…"
          type="text"
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value)
            if (submitError) setSubmitError(null)
          }}
        />
        <Button
          className="h-7 shrink-0 px-2 text-[11px] text-text-secondary hover:bg-surface-hover hover:text-text-primary"
          disabled={submitting || !draft.trim()}
          ink={false}
          size="xs"
          type="submit"
          variant="ghost"
        >
          {submitting ? 'Sending…' : 'Send'}
        </Button>
      </form>
      {submitError ? (
        <p className="mt-1 text-[11px] text-destructive" role="alert">
          {submitError}
        </p>
      ) : null}
    </>
  )
}

function AgentQuestion({
  run,
  sessionId
}: {
  run: SubagentRunRecord
  sessionId?: string
}): React.JSX.Element | null {
  const events = useSubagentEvents(run.sessionId, run.runId)
  const question = React.useMemo(() => pendingParentQuestion(events), [events])

  if (!question) return null

  return (
    <div className="mt-1">
      <p role="status" className="line-clamp-4 whitespace-pre-wrap text-text-primary wrap-anywhere">
        {question.message}
      </p>
      {sessionId ? (
        <AgentQuestionReplyForm
          key={question.id}
          questionId={question.id}
          runId={run.runId}
          sessionId={sessionId}
        />
      ) : null}
    </div>
  )
}

function SubagentRecentTools({
  headline,
  tools
}: {
  headline: string
  tools: readonly SubagentRecentToolItem[]
}): React.JSX.Element {
  const recent = React.useMemo(() => tools.slice(-MAX_RECENT_TOOLS_PREVIEW), [tools])
  return (
    <Collapsible className="mt-0.5 min-w-0 pl-5">
      <CollapsibleTrigger
        aria-label={`Activity · ${recent.length} for ${headline}`}
        className="flex w-full min-w-0 cursor-pointer items-center gap-1 rounded-sm py-0.5 text-left text-[11px] text-text-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        onClick={(event) => event.stopPropagation()}
      >
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3 shrink-0 transition-transform duration-150 group-data-[state=open]/collapsible:rotate-90 motion-reduce:transition-none"
        />
        <span className="shrink-0 font-medium tabular-nums">Activity · {recent.length}</span>
      </CollapsibleTrigger>
      <CollapsibleContent ink={false}>
        <ul
          aria-label={`Recent tool activity for ${headline}`}
          className="mt-0.5 space-y-1 border-l border-border-hairline pl-2.5 text-[11px]"
          role="list"
        >
          {recent.map((item) => {
            const action = item.target
              ? formatLiveToolAction(item.toolName, item.target)
              : toolLabel(item.toolName)
            const detail = item.state === 'failed' ? item.errorLine : item.summary
            return (
              <li
                className="flex min-w-0 items-center gap-1.5 leading-4"
                key={`${item.toolCallId}-${item.startedAt}`}
              >
                <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
                  {item.state === 'running' ? (
                    <SubagentWorkingDots className="text-brand" seed={item.toolCallId} />
                  ) : item.state === 'failed' ? (
                    <CircleAlertIcon
                      aria-hidden="true"
                      className="size-3 shrink-0 text-destructive"
                    />
                  ) : (
                    <CheckIcon aria-hidden="true" className="size-3 shrink-0 text-success" />
                  )}
                </span>
                <span className="min-w-0 shrink truncate font-medium text-text-secondary">
                  {action}
                </span>
                {detail ? (
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate',
                      item.state === 'failed' ? 'text-destructive' : 'text-text-tertiary'
                    )}
                    title={detail}
                  >
                    {detail}
                  </span>
                ) : null}
                {item.durationMs !== undefined && item.durationMs > 0 ? (
                  <span className="ml-auto shrink-0 tabular-nums text-text-tertiary">
                    {formatToolDuration(item.durationMs)}
                  </span>
                ) : null}
              </li>
            )
          })}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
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
  const liveActivity = useSubagentLiveActivity(sessionId, run ? run.runId : null)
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
  const isDrafting = Boolean(
    !state && !entry.status && (entry.drafting || activityState === 'preparing')
  )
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

  const roleLabel = failedOperation
    ? toolLabel(failedOperation)
    : !run && entry.roleInferred
      ? 'Agent'
      : formatCardRole(run?.role ?? entry.role)
  const liveHeadline = resolveRowLiveHeadline(run, liveActivity)
  const showQueuedWait =
    liveActivity.phase === 'preparing_worktree' || liveActivity.phase === 'stagger_wait'
  const showDuration = Boolean(run && willRenderLiveDuration(run, showQueuedWait))
  const tailPreview =
    active &&
    liveActivity.tailPreview &&
    liveActivity.tailPreview !== headline &&
    liveActivity.tailPreview !== liveHeadline
      ? liveActivity.tailPreview
      : null

  const rawError = active ? undefined : (run?.error ?? fallback?.error)?.trim()
  const error =
    run?.state === 'timeout'
      ? `Active time limit reached after ${Math.ceil(run.budget.timeoutMs / 1000)} seconds.`
      : rawError
  const summary = active ? undefined : (run?.summary ?? fallback?.summary)?.trim()

  return (
    <div className="flex min-w-0 flex-col gap-0.5 py-2 first:pt-0 last:pb-0" data-run-state={state}>
      <div className="relative flex min-w-0 items-center gap-2">
        <SubagentStateGlyph
          drafting={isDrafting}
          phase={liveActivity.phase}
          seed={runId ?? entry.workerId ?? headline}
          state={state}
          tone={statusInfo.tone}
        />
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

      <div className="min-h-[18px] min-w-0 pl-5.5 text-xs leading-[18px] text-text-tertiary">
        <span>{roleLabel}</span>
        {liveHeadline ? (
          <>
            {' '}
            · <span className="text-text-secondary wrap-anywhere">{liveHeadline}</span>
          </>
        ) : null}
        {run && showDuration ? (
          <>
            {' '}
            · <SubagentLiveDuration run={run} showQueuedWait={showQueuedWait} />
          </>
        ) : null}
        {metaParts.length > 0 && <span className="tabular-nums"> · {metaParts.join(' · ')}</span>}
        {tailPreview ? (
          <p
            className="mt-0.5 truncate font-mono text-[11px] leading-[1.4] text-text-tertiary/90"
            title={tailPreview}
          >
            {tailPreview}
          </p>
        ) : null}
        {waitingForReply && run && <AgentQuestion run={run} sessionId={sessionId} />}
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
      {run && liveActivity.recentTools.length > 0 && (
        <SubagentRecentTools headline={headline} tools={liveActivity.recentTools} />
      )}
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
  const isStreamingInput = part.state === 'input-streaming'
  const decoded = React.useMemo(
    () => decodeSubagentTrace(toolName, part.input, rawOutput, { isStreamingInput }),
    [isStreamingInput, part.input, rawOutput, toolName]
  )

  const spawned = useSubagentsByToolCall(
    sessionId,
    toolName === 'SpawnAgent' && !failedOperation ? part.toolCallId : null
  )
  const watchSessionActiveForWait =
    toolName === 'WaitAgents' &&
    !failedOperation &&
    decoded.entries.length === 0 &&
    activityState !== 'completed' &&
    activityState !== 'incomplete'
  const sessionActiveRuns = useSessionActiveSubagents(watchSessionActiveForWait ? sessionId : null)
  const isDraftingPlaceholder =
    toolName === 'SpawnAgent' &&
    !failedOperation &&
    Boolean(decoded.isDraftingPlaceholder) &&
    spawned.length === 0

  const entries = React.useMemo((): readonly DecodedSubagentEntry[] => {
    if (isDraftingPlaceholder) return []
    // Run snapshots can arrive before the batch result, or hydrate one at a time on replay.
    if (
      toolName === 'SpawnAgent' &&
      !failedOperation &&
      decoded.targetRunIds.length === 0 &&
      spawned.length > 0
    ) {
      return mergeSpawnEntriesWithRuns(decoded.entries, spawned)
    }
    if (decoded.entries.length === 1 && !decoded.entries[0].runId && decoded.primaryRunId) {
      return [{ ...decoded.entries[0], runId: decoded.primaryRunId }]
    }
    if (decoded.entries.length > 0) return decoded.entries
    if (toolName === 'WaitAgents' && !failedOperation) {
      const awaited = sessionActiveRuns.filter((run) => isRunActive(run.state))
      if (awaited.length > 0) {
        return awaited.map((run) => ({
          runId: run.runId,
          workerId: run.workerId,
          role: run.role,
          ...(run.title ? { title: run.title } : undefined),
          task: run.task,
          state: run.state
        }))
      }
      return [{ role: 'agent', title: 'Waiting for agents' }]
    }
    return [{ role: 'agent', title: toolLabel(toolName) }]
  }, [decoded, failedOperation, isDraftingPlaceholder, sessionActiveRuns, spawned, toolName])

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
        {isDraftingPlaceholder ? (
          <div className="flex min-w-0 items-center gap-2 py-0.5" data-drafting="true">
            <SubagentStateGlyph drafting tone="muted" />
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-text-secondary">
              Preparing agent assignments…
            </span>
            <span className="shrink-0 text-[11px] font-medium text-text-tertiary">Drafting</span>
          </div>
        ) : (
          <>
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
          </>
        )}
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
