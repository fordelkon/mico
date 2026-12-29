import { type SubagentRunRecord, type SubagentRunState, toolLabel } from '@mico/protocol'
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger, Input } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import {
  isRunActive,
  type SubagentLiveActivity,
  steerSubagent,
  useSessionActiveSubagents,
  useSubagentEvents,
  useSubagentLiveActivity,
  useSubagentRun,
  useSubagentRunsByIds,
  useSubagentsByToolCall
} from '@renderer/stores'
import { ArrowUpRightIcon, ChevronRightIcon } from 'lucide-react'
import * as React from 'react'
import { Markdown } from '../../../markdown/markdown'
import {
  SubagentLiveDuration,
  SubagentShimmerText,
  SubagentStateGlyph,
  SubagentWorkingDots
} from '../../subagent-status-glyph'
import { formatSubagentSteps } from '../../subagent-steps'
import { pendingParentQuestion } from '../../subagent-tools'
import {
  type DecodedSubagentEntry,
  type DecodedSubagentTrace,
  decodeSubagentTrace,
  mergeSpawnEntriesWithRuns,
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
      case 'needs_decision':
        return { label: 'Needs a decision', tone: 'warning' }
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

function getPreparingLabel(toolName: SubagentCardToolName, decoded: DecodedSubagentTrace): string {
  if (toolName === 'WaitAgents') return 'Waiting for agents…'
  if (toolName === 'SendAgent') return 'Messaging agent…'
  if (toolName === 'StopAgent') return 'Stopping agent…'
  if (decoded.entries.length > 1) {
    return `Spawning ${decoded.entries.length} agents…`
  }
  if (decoded.entries.length === 1 && !decoded.entries[0].roleInferred && decoded.entries[0].role) {
    return `Spawning ${formatCardRole(decoded.entries[0].role)}…`
  }
  return 'Spawning agents…'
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

function needsEntryAttentionOrActive(
  entry: DecodedSubagentEntry,
  run: SubagentRunRecord | undefined
): boolean {
  const state = run?.state ?? entry.state
  if (state) {
    if (isRunActive(state)) return true
    if (
      state === 'waiting_approval' ||
      state === 'waiting_parent' ||
      state === 'needs_decision' ||
      state === 'waiting_merge' ||
      state === 'partial_budget' ||
      state === 'timeout' ||
      state === 'failed'
    ) {
      return true
    }
  }
  if (
    entry.status === 'running_in_background' ||
    entry.status === 'launch_failed' ||
    entry.status === 'failed' ||
    entry.status === 'timeout'
  ) {
    return true
  }
  const active = state ? isRunActive(state) : entry.status === 'running_in_background'
  const fallback = !run || run.state === entry.state ? entry : undefined
  const error = active ? undefined : (run?.error ?? fallback?.error)?.trim()
  return Boolean(error)
}

type BatchSummaryMetrics = {
  readonly counts: ReadonlyMap<string, { readonly tone: SubagentCardTone; readonly count: number }>
  readonly completedCount: number
  readonly activeCount: number
  readonly warningCount: number
  readonly failedCount: number
  readonly stillPendingCount: number
  readonly hasActiveOrAttention: boolean
  readonly hasFailureOrTimeout: boolean
  readonly hasWaitingParent: boolean
  readonly hasActiveUpdates: boolean
  readonly dominantState?: SubagentRunState
  readonly dominantTone: SubagentCardTone
}

function summarizeBatchEntries(
  entries: readonly DecodedSubagentEntry[],
  runs: ReadonlyMap<string, SubagentRunRecord>,
  activityState: ToolActivityState,
  timedOut?: boolean
): BatchSummaryMetrics {
  const counts = new Map<string, { tone: SubagentCardTone; count: number }>()
  let completedCount = 0
  let activeCount = 0
  let warningCount = 0
  let failedCount = 0
  let queuedCount = 0
  let stillPendingCount = 0
  let hasActiveOrAttention = false
  let hasFailureOrTimeout = false
  let hasWaitingParent = false
  let needsDecision = false
  let hasActiveUpdates = false
  let hasWaitingApproval = false
  let hasWaitingMerge = false

  for (const entry of entries) {
    const run = entry.runId ? runs.get(entry.runId) : undefined
    const state = run?.state ?? entry.state
    const active = state ? isRunActive(state) : entry.status === 'running_in_background'

    if (timedOut && entry.state && isRunActive(entry.state) && (!run || isRunActive(run.state))) {
      stillPendingCount += 1
    }
    if (needsEntryAttentionOrActive(entry, run)) {
      hasActiveOrAttention = true
    }
    if (state === 'waiting_parent') hasWaitingParent = true
    if (state === 'needs_decision') needsDecision = true
    if (state === 'waiting_approval') hasWaitingApproval = true
    if (state === 'waiting_merge') hasWaitingMerge = true
    if (state === 'queued') queuedCount += 1

    const fallback = !run || run.state === entry.state ? entry : undefined
    const rawError = active ? undefined : (run?.error ?? fallback?.error)?.trim()
    if (
      state === 'failed' ||
      state === 'timeout' ||
      state === 'partial_budget' ||
      entry.status === 'launch_failed' ||
      entry.status === 'failed' ||
      entry.status === 'timeout' ||
      Boolean(rawError)
    ) {
      hasFailureOrTimeout = true
    }
    if (active && entry.messages && entry.messages.length > 0) {
      hasActiveUpdates = true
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

  let dominantState: SubagentRunState | undefined
  let dominantTone: SubagentCardTone = 'muted'
  if (activeCount > 0) {
    dominantState = 'running'
    dominantTone = 'active'
  } else if (hasWaitingApproval) {
    dominantState = 'waiting_approval'
    dominantTone = 'warning'
  } else if (hasWaitingParent) {
    dominantState = 'waiting_parent'
    dominantTone = 'warning'
  } else if (needsDecision) {
    dominantState = 'needs_decision'
    dominantTone = 'warning'
  } else if (failedCount > 0) {
    dominantTone = 'error'
  } else if (warningCount > 0 || stillPendingCount > 0) {
    dominantState = hasWaitingMerge ? 'waiting_merge' : undefined
    dominantTone = 'warning'
  } else if (queuedCount > 0) {
    dominantState = 'queued'
    dominantTone = 'muted'
  } else if (completedCount > 0) {
    dominantTone = 'success'
  }

  return {
    counts,
    completedCount,
    activeCount,
    warningCount,
    failedCount,
    stillPendingCount,
    hasActiveOrAttention,
    hasFailureOrTimeout,
    hasWaitingParent,
    hasActiveUpdates,
    dominantState,
    dominantTone
  }
}

interface SubagentCardProps {
  readonly part: ToolActivityPart
  readonly toolName: SubagentCardToolName
  readonly sessionId?: string
  readonly activityState: ToolActivityState
  readonly onOpenAgent?: (runId: string) => void
}

function AgentQuestionReplyForm({
  questionId,
  assignmentId,
  runId,
  sessionId
}: {
  questionId: string
  assignmentId?: string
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
      const response = await steerSubagent(sessionId, runId, trimmed, questionId, assignmentId)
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
        className="mt-1 flex items-center gap-1.5"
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
  const question = React.useMemo(
    () => pendingParentQuestion(events, run.assignmentId),
    [events, run.assignmentId]
  )

  if (!question) return null

  return (
    <div className="mt-1 text-xs">
      <p role="status" className="line-clamp-4 whitespace-pre-wrap text-text-primary wrap-anywhere">
        {question.message}
      </p>
      {sessionId ? (
        <AgentQuestionReplyForm
          key={JSON.stringify([run.assignmentId, question.id])}
          assignmentId={run.assignmentId}
          questionId={question.id}
          runId={run.runId}
          sessionId={sessionId}
        />
      ) : null}
    </div>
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
    <Collapsible className="mt-0.5 min-w-0 text-xs">
      <CollapsibleTrigger
        aria-label={`Report for ${headline}`}
        className="flex w-full min-w-0 cursor-pointer items-center gap-1 rounded-sm py-0.5 text-left text-text-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 transition-transform duration-150 group-data-[state=open]/collapsible:rotate-90 motion-reduce:transition-none"
        />
        <span className="shrink-0 font-medium">Report</span>
        <span className="min-w-0 truncate text-text-tertiary group-data-[state=open]/collapsible:hidden">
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

function SubagentInlineRow({
  entry,
  toolName,
  sessionId,
  activityState,
  failedOperation,
  nested = false,
  onOpenAgent
}: Pick<SubagentCardProps, 'toolName' | 'sessionId' | 'activityState' | 'onOpenAgent'> & {
  entry: DecodedSubagentEntry
  failedOperation?: SubagentCardToolName
  nested?: boolean
}): React.JSX.Element {
  const { runId } = entry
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
  const settledMeta = metaParts.join(' · ')

  const rawError = active ? undefined : (run?.error ?? fallback?.error)?.trim()
  const error =
    run?.state === 'timeout'
      ? `Active time limit reached after ${Math.ceil(run.budget.timeoutMs / 1000)} seconds.`
      : rawError
  const summary = active ? undefined : (run?.summary ?? fallback?.summary)?.trim()
  const hasDetail = Boolean(
    (waitingForReply && run) ||
      (active && entry.messages && entry.messages.length > 0) ||
      error ||
      (summary && summary !== rawError && summary !== error)
  )

  return (
    <div className="min-w-0">
      <div className="subagent-inline__row" data-run-state={state}>
        <span
          className={
            nested
              ? 'inline-flex size-3.5 shrink-0 items-center justify-center'
              : 'agent-activity__node'
          }
        >
          <SubagentStateGlyph
            drafting={isDrafting}
            phase={liveActivity.phase}
            seed={runId ?? entry.workerId ?? headline}
            state={state}
            tone={statusInfo.tone}
          />
        </span>
        <span className="shrink-0 text-[11px] font-medium text-text-secondary">{roleLabel}</span>
        <span
          className="min-w-0 flex-1 truncate text-[13px] font-medium text-text-primary"
          title={headline}
        >
          {headline}
        </span>
        {liveHeadline ? (
          <span
            className="min-w-0 max-w-[14rem] shrink-[2] truncate text-xs text-text-secondary"
            title={liveHeadline}
          >
            {liveHeadline}
          </span>
        ) : settledMeta ? (
          <span
            className="min-w-0 max-w-[14rem] shrink-[2] truncate text-[11px] tabular-nums text-text-tertiary"
            title={settledMeta}
          >
            {settledMeta}
          </span>
        ) : null}
        {run && showDuration ? (
          <SubagentLiveDuration
            className="shrink-0 text-[11px] text-text-tertiary"
            run={run}
            showQueuedWait={showQueuedWait}
          />
        ) : null}
        <span className={cn('shrink-0 text-[11px] font-medium', toneClasses[statusInfo.tone])}>
          {conflict ? 'Merge conflict' : statusInfo.label}
        </span>
        {runId && onOpenAgent ? (
          <Button
            className="h-6 shrink-0 gap-1 rounded-md px-1.5 text-[11px] text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            ink={false}
            size="xs"
            title={`Open conversation · ${headline}`}
            type="button"
            variant="ghost"
            onClick={() => onOpenAgent(runId)}
          >
            <span>
              {waitingForReply ? 'Reply' : state === 'needs_decision' ? 'Review' : 'Inspect'}
            </span>
            <ArrowUpRightIcon aria-hidden="true" className="size-3" />
          </Button>
        ) : null}
      </div>

      {hasDetail ? (
        <div className="subagent-inline__detail">
          {waitingForReply && run ? <AgentQuestion run={run} sessionId={sessionId} /> : null}
          {active && entry.messages && entry.messages.length > 0 ? (
            <div className="mt-1 space-y-0.5 text-xs text-text-secondary">
              <span className="text-[11px] font-medium text-text-tertiary">
                {entry.messages.length === 1 ? 'Worker update' : 'Worker updates'}
              </span>
              {entry.messages.map((message) => (
                <p className="whitespace-pre-wrap wrap-anywhere" key={message}>
                  {message}
                </p>
              ))}
            </div>
          ) : null}
          {error ? (
            <p
              className={cn(
                'mt-0.5 max-h-24 overflow-auto text-xs whitespace-pre-wrap wrap-anywhere',
                statusInfo.tone === 'warning' ? 'text-warning' : 'text-destructive'
              )}
            >
              {error}
            </p>
          ) : null}
          {summary && summary !== rawError && summary !== error ? (
            <SubagentReport headline={headline} summary={summary} />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function SimpleAgentActionRow({
  entry,
  toolName,
  sessionId,
  activityState,
  failedOperation,
  failureReason,
  toolCallId,
  onOpenAgent
}: {
  entry: DecodedSubagentEntry
  toolName: 'SendAgent' | 'StopAgent'
  sessionId?: string
  activityState: ToolActivityState
  failedOperation?: SubagentCardToolName
  failureReason?: string
  toolCallId: string
  onOpenAgent?: (runId: string) => void
}): React.JSX.Element {
  const { runId } = entry
  const target = useSubagentRun(sessionId, runId)
  const headline =
    target?.title?.trim() ||
    entry.title ||
    target?.task.trim() ||
    (failedOperation && runId) ||
    entry.task ||
    target?.workerId ||
    entry.workerId ||
    runId ||
    ''

  const isActiveOp =
    activityState === 'executing' ||
    activityState === 'streaming-output' ||
    activityState === 'awaiting-approval' ||
    activityState === 'preparing'
  const isCompletedOp = !failedOperation && activityState === 'completed'
  const entryError = !failedOperation && !isActiveOp ? entry.error?.trim() : undefined
  const errorMessage = failureReason ?? entryError

  const actionLabel =
    failedOperation || activityState === 'incomplete'
      ? toolLabel(toolName)
      : isCompletedOp
        ? toolName === 'SendAgent'
          ? 'Messaged'
          : 'Stopped'
        : toolName === 'SendAgent'
          ? 'Messaging'
          : 'Stopping'

  const statusInfo: SubagentCardStatus = failedOperation
    ? formatCardState(undefined, undefined, activityState)
    : errorMessage
      ? { label: 'Failed', tone: 'error' }
      : isActiveOp
        ? formatCardState(undefined, undefined, activityState)
        : activityState === 'incomplete'
          ? { label: 'Interrupted', tone: 'muted' }
          : { label: 'Completed', tone: 'success' }

  const showStatusWord = Boolean(
    failedOperation || errorMessage || isActiveOp || activityState === 'incomplete'
  )
  const showHeadline = Boolean(headline && headline !== toolLabel(toolName))
  const glyphState: SubagentRunState | undefined =
    activityState === 'awaiting-approval' ? 'waiting_approval' : isActiveOp ? 'running' : undefined

  return (
    <div className="min-w-0">
      <div className="subagent-inline__row">
        <span className="agent-activity__node">
          <SubagentStateGlyph
            seed={runId ?? toolCallId}
            state={glyphState}
            tone={statusInfo.tone}
          />
        </span>
        <span className="shrink-0 font-medium text-text-secondary">{actionLabel}</span>
        {showHeadline ? (
          <span className="min-w-0 flex-1 truncate text-[13px] text-text-primary" title={headline}>
            {headline}
          </span>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        {showStatusWord ? (
          <span className={cn('shrink-0 text-[11px] font-medium', toneClasses[statusInfo.tone])}>
            {statusInfo.label}
          </span>
        ) : null}
        {runId && onOpenAgent ? (
          <Button
            className="h-6 shrink-0 gap-1 rounded-md px-1.5 text-[11px] text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            ink={false}
            size="xs"
            title={showHeadline ? `Open conversation · ${headline}` : 'Open conversation'}
            type="button"
            variant="ghost"
            onClick={() => onOpenAgent(runId)}
          >
            <span>Inspect</span>
            <ArrowUpRightIcon aria-hidden="true" className="size-3" />
          </Button>
        ) : null}
      </div>
      {errorMessage ? (
        <div className="subagent-inline__detail">
          <p className="mt-0.5 max-h-24 overflow-auto text-xs whitespace-pre-wrap text-destructive wrap-anywhere">
            {errorMessage}
          </p>
        </div>
      ) : null}
    </div>
  )
}

function WaitAgentsTrace({
  entries,
  hasRealTargets,
  timedOut,
  sessionId,
  activityState,
  failedOperation,
  failureReason,
  toolCallId,
  onOpenAgent
}: {
  entries: readonly DecodedSubagentEntry[]
  hasRealTargets: boolean
  timedOut?: boolean
  sessionId?: string
  activityState: ToolActivityState
  failedOperation?: SubagentCardToolName
  failureReason?: string
  toolCallId: string
  onOpenAgent?: (runId: string) => void
}): React.JSX.Element {
  const [userExpanded, setUserExpanded] = React.useState<boolean | null>(null)
  const listId = React.useId()
  const runIds = React.useMemo(
    () => (hasRealTargets ? entries.flatMap((entry) => (entry.runId ? [entry.runId] : [])) : []),
    [entries, hasRealTargets]
  )
  const runs = useSubagentRunsByIds(sessionId, runIds)
  const metrics = React.useMemo(
    () => summarizeBatchEntries(hasRealTargets ? entries : [], runs, activityState, timedOut),
    [activityState, entries, hasRealTargets, runs, timedOut]
  )

  const isWaitingActive =
    !failedOperation &&
    (activityState === 'executing' ||
      activityState === 'streaming-output' ||
      activityState === 'awaiting-approval')
  const count = hasRealTargets ? entries.length : 0
  const hasExpandableTargets = !failedOperation && count > 0
  const autoOpen =
    hasExpandableTargets &&
    (metrics.stillPendingCount > 0 ||
      metrics.hasActiveUpdates ||
      metrics.hasFailureOrTimeout ||
      metrics.hasWaitingParent ||
      metrics.dominantState === 'needs_decision' ||
      Boolean(failureReason))
  const isExpanded = hasExpandableTargets && (userExpanded ?? autoOpen)

  const glyphState: SubagentRunState | undefined = failedOperation
    ? undefined
    : activityState === 'awaiting-approval'
      ? 'waiting_approval'
      : isWaitingActive
        ? 'running'
        : metrics.stillPendingCount > 0
          ? undefined
          : metrics.dominantState
  const glyphTone: SubagentCardTone = failedOperation
    ? 'error'
    : activityState === 'awaiting-approval'
      ? 'warning'
      : isWaitingActive
        ? 'active'
        : metrics.stillPendingCount > 0
          ? 'warning'
          : activityState === 'incomplete'
            ? 'muted'
            : metrics.hasFailureOrTimeout || metrics.dominantState === 'needs_decision'
              ? metrics.failedCount > 0
                ? 'error'
                : 'warning'
              : 'success'

  const headerLabelText = failedOperation
    ? toolLabel('WaitAgents')
    : isWaitingActive
      ? count > 0
        ? `Waiting for ${count} ${count === 1 ? 'agent' : 'agents'}…`
        : 'Waiting for agents…'
      : metrics.stillPendingCount > 0
        ? `Wait timed out · ${metrics.stillPendingCount} still running`
        : count > 0
          ? `Waited for ${count} ${count === 1 ? 'agent' : 'agents'}`
          : 'Waited for agents'

  const countEntries = Array.from(metrics.counts)
  const countSummaryText = countEntries
    .map(([label, { count: itemCount }]) => `${itemCount} ${label}`)
    .join(', ')
  const buttonAriaLabel = [headerLabelText, countSummaryText].filter(Boolean).join(' · ')
  const showBatchStatus = hasExpandableTargets && count > 1

  const headerInner = (
    <>
      <span className={cn('agent-activity__node', hasExpandableTargets && 'pointer-events-none')}>
        <SubagentStateGlyph seed={toolCallId} state={glyphState} tone={glyphTone} />
      </span>
      <span
        aria-label={showBatchStatus ? 'Batch progress' : undefined}
        className={cn(
          'flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-0.5',
          hasExpandableTargets && 'pointer-events-none'
        )}
        role={showBatchStatus ? 'status' : undefined}
      >
        <span
          className={cn(
            'min-w-0 truncate text-[13px] font-medium',
            metrics.stillPendingCount > 0
              ? 'text-warning'
              : isWaitingActive
                ? 'text-text-primary'
                : 'text-text-secondary'
          )}
        >
          {isWaitingActive && activityState !== 'awaiting-approval' ? (
            <SubagentShimmerText active>{headerLabelText}</SubagentShimmerText>
          ) : (
            headerLabelText
          )}
        </span>
        {!failedOperation && countEntries.length > 0 ? (
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] font-medium tabular-nums">
            {countEntries.map(([label, { tone, count: itemCount }]) => (
              <span className={toneClasses[tone]} key={label}>
                {itemCount} {label}
              </span>
            ))}
          </span>
        ) : null}
      </span>
      {failedOperation ? (
        <span className="shrink-0 text-[11px] font-medium text-destructive">
          {activityState === 'denied' ? 'Denied' : 'Failed'}
        </span>
      ) : null}
      {hasExpandableTargets ? (
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            'subagent-inline__chevron pointer-events-none ml-auto size-3.5 shrink-0 text-text-tertiary',
            isExpanded && 'rotate-90'
          )}
        />
      ) : null}
    </>
  )

  return (
    <div className="min-w-0">
      {hasExpandableTargets ? (
        <div className="subagent-inline__header">
          <button
            aria-controls={listId}
            aria-expanded={isExpanded}
            aria-label={buttonAriaLabel}
            className="subagent-inline__header-toggle focus-visible:outline-2 focus-visible:outline-ring"
            type="button"
            onClick={() => setUserExpanded(!isExpanded)}
          />
          {headerInner}
        </div>
      ) : (
        <div className="subagent-inline__row">{headerInner}</div>
      )}

      {isExpanded ? (
        <div className="subagent-inline__rail space-y-1" id={listId}>
          {entries.map((entry, index) => (
            <SubagentInlineRow
              activityState={activityState}
              entry={entry}
              key={entry.runId ?? entry.workerId ?? index}
              nested
              sessionId={sessionId}
              toolName="WaitAgents"
              onOpenAgent={onOpenAgent}
            />
          ))}
        </div>
      ) : null}

      {failureReason ? (
        <div className="subagent-inline__detail">
          <p className="mt-0.5 max-h-24 overflow-auto text-xs whitespace-pre-wrap text-destructive wrap-anywhere">
            {failureReason}
          </p>
        </div>
      ) : null}
    </div>
  )
}

function SpawnAgentBatchGroup({
  entries,
  toolName,
  sessionId,
  activityState,
  failedOperation,
  failureReason,
  toolCallId,
  onOpenAgent
}: {
  entries: readonly DecodedSubagentEntry[]
  toolName: 'SpawnAgent' | 'DelegateTask'
  sessionId?: string
  activityState: ToolActivityState
  failedOperation?: SubagentCardToolName
  failureReason?: string
  toolCallId: string
  onOpenAgent?: (runId: string) => void
}): React.JSX.Element {
  const [userExpanded, setUserExpanded] = React.useState<boolean | null>(null)
  const listId = React.useId()
  const runIds = React.useMemo(
    () => entries.flatMap((entry) => (entry.runId ? [entry.runId] : [])),
    [entries]
  )
  const runs = useSubagentRunsByIds(sessionId, runIds)
  const metrics = React.useMemo(
    () => summarizeBatchEntries(entries, runs, activityState, false),
    [activityState, entries, runs]
  )

  const defaultExpanded =
    Boolean(failedOperation) ||
    Boolean(failureReason) ||
    activityState === 'executing' ||
    activityState === 'streaming-output' ||
    activityState === 'awaiting-approval' ||
    metrics.hasActiveOrAttention
  const isExpanded = userExpanded ?? defaultExpanded
  const total = entries.length
  const countEntries = Array.from(metrics.counts)
  const countSummaryText = countEntries
    .map(([label, { count: itemCount }]) => `${itemCount} ${label}`)
    .join(', ')
  const buttonAriaLabel = [`${total} agents`, countSummaryText].filter(Boolean).join(' · ')

  return (
    <div className="min-w-0">
      <div className="subagent-inline__header">
        <button
          aria-controls={listId}
          aria-expanded={isExpanded}
          aria-label={buttonAriaLabel}
          className="subagent-inline__header-toggle focus-visible:outline-2 focus-visible:outline-ring"
          type="button"
          onClick={() => setUserExpanded(!isExpanded)}
        />
        <span className="agent-activity__node pointer-events-none">
          <SubagentStateGlyph
            seed={toolCallId}
            state={failedOperation ? undefined : metrics.dominantState}
            tone={failedOperation ? 'error' : metrics.dominantTone}
          />
        </span>
        <span
          aria-label="Batch progress"
          className="pointer-events-none flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] font-medium tabular-nums"
          role="status"
        >
          <span className="text-[13px] font-medium text-text-primary">{total} agents</span>
          {countEntries.map(([label, { tone, count }]) => (
            <span className={toneClasses[tone]} key={label}>
              {count} {label}
            </span>
          ))}
        </span>
        <span aria-hidden="true" className="subagent-progress-bar pointer-events-none">
          {metrics.completedCount > 0 ? (
            <span
              className="subagent-progress-bar__segment bg-success/80"
              style={{ width: `${(metrics.completedCount / total) * 100}%` }}
            />
          ) : null}
          {metrics.activeCount > 0 ? (
            <span
              className="subagent-progress-bar__segment bg-brand/70"
              style={{ width: `${(metrics.activeCount / total) * 100}%` }}
            />
          ) : null}
          {metrics.warningCount > 0 ? (
            <span
              className="subagent-progress-bar__segment bg-warning/85"
              style={{ width: `${(metrics.warningCount / total) * 100}%` }}
            />
          ) : null}
          {metrics.failedCount > 0 ? (
            <span
              className="subagent-progress-bar__segment bg-destructive/80"
              style={{ width: `${(metrics.failedCount / total) * 100}%` }}
            />
          ) : null}
        </span>
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            'subagent-inline__chevron pointer-events-none size-3.5 shrink-0 text-text-tertiary',
            isExpanded && 'rotate-90'
          )}
        />
      </div>

      {isExpanded ? (
        <div className="subagent-inline__rail space-y-1" id={listId}>
          {entries.map((entry, index) => (
            <SubagentInlineRow
              activityState={activityState}
              entry={entry}
              failedOperation={failedOperation}
              key={entry.runId ?? entry.workerId ?? index}
              nested
              sessionId={sessionId}
              toolName={toolName}
              onOpenAgent={onOpenAgent}
            />
          ))}
        </div>
      ) : null}

      {failureReason ? (
        <div className="subagent-inline__detail">
          <p className="mt-0.5 max-h-24 overflow-auto text-xs whitespace-pre-wrap text-destructive wrap-anywhere">
            {failureReason}
          </p>
        </div>
      ) : null}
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

  // Lock input-streaming to a single fixed-height shimmer row so JSON token arrival
  // never stretches or bounces the transcript before execution starts.
  const isPreparingShimmer =
    activityState === 'preparing' && !failedOperation && spawned.length === 0

  const entries = React.useMemo((): readonly DecodedSubagentEntry[] => {
    if (isPreparingShimmer) return []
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
      return []
    }
    return [{ role: 'agent', title: toolLabel(toolName) }]
  }, [decoded, failedOperation, isPreparingShimmer, sessionActiveRuns, spawned, toolName])

  return (
    <section
      aria-label={`${toolLabel(toolName)} subagent activity`}
      className="subagent-inline my-0.5 w-full min-w-0"
      data-subagent-tool={toolName}
    >
      {isPreparingShimmer ? (
        <div className="subagent-inline__row min-h-7" data-drafting="true">
          <span className="agent-activity__node">
            <SubagentWorkingDots className="text-text-tertiary" seed={part.toolCallId} />
          </span>
          <SubagentShimmerText
            active
            className="min-w-0 flex-1 truncate text-[13px] font-medium text-text-secondary"
          >
            {getPreparingLabel(toolName, decoded)}
          </SubagentShimmerText>
          <span className="ml-auto shrink-0 text-[11px] font-medium text-text-tertiary">
            Drafting
          </span>
        </div>
      ) : toolName === 'SendAgent' || toolName === 'StopAgent' ? (
        <SimpleAgentActionRow
          activityState={activityState}
          entry={entries[0] ?? { role: 'agent', title: toolLabel(toolName) }}
          failedOperation={failedOperation}
          failureReason={failureReason}
          sessionId={sessionId}
          toolCallId={part.toolCallId}
          toolName={toolName}
          onOpenAgent={onOpenAgent}
        />
      ) : toolName === 'WaitAgents' ? (
        <WaitAgentsTrace
          activityState={activityState}
          entries={entries}
          failedOperation={failedOperation}
          failureReason={failureReason}
          hasRealTargets={entries.length > 0}
          sessionId={sessionId}
          timedOut={decoded.timedOut}
          toolCallId={part.toolCallId}
          onOpenAgent={onOpenAgent}
        />
      ) : entries.length > 1 ? (
        <SpawnAgentBatchGroup
          activityState={activityState}
          entries={entries}
          failedOperation={failedOperation}
          failureReason={failureReason}
          sessionId={sessionId}
          toolCallId={part.toolCallId}
          toolName={toolName}
          onOpenAgent={onOpenAgent}
        />
      ) : (
        <div className="min-w-0">
          <SubagentInlineRow
            activityState={activityState}
            entry={entries[0] ?? { role: 'agent', title: toolLabel(toolName) }}
            failedOperation={failedOperation}
            sessionId={sessionId}
            toolName={toolName}
            onOpenAgent={onOpenAgent}
          />
          {failureReason ? (
            <div className="subagent-inline__detail">
              <p className="mt-0.5 max-h-24 overflow-auto text-xs whitespace-pre-wrap text-destructive wrap-anywhere">
                {failureReason}
              </p>
            </div>
          ) : null}
        </div>
      )}
    </section>
  )
})

export { SubagentCard, type SubagentCardProps }
