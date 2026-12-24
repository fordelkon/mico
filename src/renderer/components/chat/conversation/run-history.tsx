import {
  Badge,
  Button,
  EnsureTooltipProvider,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Separator,
  Skeleton,
  Spinner,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import type { RunDiagnostics, SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { ActivityIcon, ChevronDownIcon, InfoIcon, RefreshCwIcon } from 'lucide-react'
import * as React from 'react'

const VISIBLE_RUNS_CAP = 5

function exceptionStatusBadge(
  status: RunDiagnostics['status']
): { label: string; variant: 'destructive' | 'warning' } | null {
  if (status === 'failed') return { label: 'Failed', variant: 'destructive' }
  if (status === 'interrupted') return { label: 'Interrupted', variant: 'destructive' }
  if (status === 'cancelled') return { label: 'Stopped', variant: 'warning' }
  return null
}

function MetricTooltip({
  children,
  note
}: {
  children: React.ReactNode
  note: string
}): React.JSX.Element {
  return (
    <EnsureTooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            className="inline-flex cursor-default items-center gap-1 rounded-xs underline decoration-border-strong decoration-dotted underline-offset-2 transition-colors hover:text-text-secondary focus-visible:outline-2 focus-visible:outline-ring"
            type="button"
          >
            {children}
          </button>
        </TooltipTrigger>
        <TooltipContent side="top">{note}</TooltipContent>
      </Tooltip>
    </EnsureTooltipProvider>
  )
}

function RunRow({ run }: { run: RunDiagnostics }): React.JSX.Element {
  const known = run.toolSuccesses + run.toolFailures
  const statusBadge = exceptionStatusBadge(run.status)
  const hasIssues = run.toolFailures > 0 || run.permissionDenials > 0 || run.repeatedFailures > 0
  const partialNotes: string[] = []
  if (known < run.toolCalls) {
    partialNotes.push(`${known} of ${run.toolCalls} tool outcomes available.`)
  }
  if (run.sampled) {
    partialNotes.push('Some step details were omitted; counts from those details are lower bounds.')
  }

  return (
    <li className="space-y-1.5 py-2.5 text-text-secondary first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-foreground">
        <strong className="text-xs font-medium">Message {run.turnOrdinal}</strong>
        {run.attempt > 1 && (
          <span className="text-[11px] text-text-tertiary">Retry {run.attempt - 1}</span>
        )}
        <div className="ml-auto flex items-center gap-2">
          {run.elapsedMs !== null && (
            <span className="text-[11px] text-text-tertiary tabular-nums">
              {run.elapsedMs < 1000
                ? `${run.elapsedMs} ms`
                : `${(run.elapsedMs / 1000).toFixed(1)} s`}
            </span>
          )}
          {statusBadge && (
            <Badge ink={false} size="sm" variant={statusBadge.variant}>
              {statusBadge.label}
            </Badge>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-text-tertiary tabular-nums">
        <span>
          {run.modelSteps} {run.modelSteps === 1 ? 'step' : 'steps'}
        </span>
        {run.toolCalls > 0 && (
          <span>
            {run.toolCalls} {run.toolCalls === 1 ? 'tool' : 'tools'}
          </span>
        )}
        {run.reportedTokens !== null && (
          <MetricTooltip
            note={`Parent model steps only (${run.tokenSteps} of ${run.modelSteps} ${run.modelSteps === 1 ? 'step' : 'steps'} reported).`}
          >
            <span>{run.reportedTokens.toLocaleString()} tokens</span>
          </MetricTooltip>
        )}
        {run.updatesReceived > 0 && (
          <span>
            {run.updatesApplied} of {run.updatesReceived} corrections applied
          </span>
        )}
        {partialNotes.length > 0 && (
          <MetricTooltip note={partialNotes.join(' ')}>
            <InfoIcon aria-hidden="true" className="size-3" />
            <span>Partial log</span>
          </MetricTooltip>
        )}
      </div>
      {hasIssues && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {run.toolFailures > 0 && (
            <Badge className="font-normal" ink={false} size="sm" variant="destructive">
              {run.toolFailures} failed
            </Badge>
          )}
          {run.permissionDenials > 0 && (
            <Badge className="font-normal" ink={false} size="sm" variant="warning">
              {run.permissionDenials} denied
            </Badge>
          )}
          {run.repeatedFailures > 0 && (
            <Badge className="font-normal" ink={false} size="sm" variant="warning">
              {run.repeatedFailures} repeated
            </Badge>
          )}
        </div>
      )}
    </li>
  )
}

function ActivitySkeleton(): React.JSX.Element {
  return (
    <div className="space-y-3 py-1" role="status">
      <span className="sr-only">Loading activity…</span>
      <div aria-hidden="true" className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <Skeleton className="h-3.5 w-24 motion-reduce:animate-none" />
          <Skeleton className="h-3 w-12 motion-reduce:animate-none" />
        </div>
        <Skeleton className="h-3 w-44 motion-reduce:animate-none" />
      </div>
      <div aria-hidden="true" className="space-y-1.5 border-t border-border-hairline pt-2.5">
        <div className="flex items-center justify-between gap-2">
          <Skeleton className="h-3.5 w-20 motion-reduce:animate-none" />
          <Skeleton className="h-3 w-10 motion-reduce:animate-none" />
        </div>
        <Skeleton className="h-3 w-36 motion-reduce:animate-none" />
      </div>
    </div>
  )
}

type RunHistoryState = {
  failed: boolean
  loading: boolean
  report?: SessionDiagnostics
  sessionId: string
}

function RunHistory({ sessionId }: { sessionId: string }): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const [showAll, setShowAll] = React.useState(false)
  const [state, setState] = React.useState<RunHistoryState>(() => ({
    failed: false,
    loading: false,
    sessionId
  }))
  const requestIdRef = React.useRef(0)

  const current =
    state.sessionId === sessionId
      ? state
      : { failed: false, loading: false, report: undefined, sessionId }
  const { failed, loading, report } = current

  const read = async (): Promise<void> => {
    if (loading) return
    const requestId = ++requestIdRef.current
    setState((previous) => ({
      failed: false,
      loading: true,
      report: previous.sessionId === sessionId ? previous.report : undefined,
      sessionId
    }))
    try {
      const next = await window.api.sessions.diagnostics(sessionId)
      if (requestId !== requestIdRef.current) return
      setState({ failed: false, loading: false, report: next, sessionId })
    } catch {
      if (requestId !== requestIdRef.current) return
      setState((previous) => ({
        failed: true,
        loading: false,
        report: previous.sessionId === sessionId ? previous.report : undefined,
        sessionId
      }))
    }
  }

  const visibleRecent = report
    ? showAll
      ? report.recent
      : report.recent.slice(0, VISIBLE_RUNS_CAP)
    : []
  const hasMoreRecent = Boolean(report && report.recent.length > VISIBLE_RUNS_CAP)
  const hasSummaryExceptions = Boolean(
    report && (report.failedRuns > 0 || report.cancelledRuns > 0 || report.interruptedRuns > 0)
  )
  const showFooterCount = Boolean(report && visibleRecent.length < report.runs)

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen)
        if (!nextOpen) setShowAll(false)
        if (nextOpen) void read()
      }}
    >
      <PopoverTrigger asChild>
        <Button
          className="h-7 shrink-0 gap-1.5 rounded-lg px-2 text-xs font-normal text-text-secondary transition-colors duration-150 hover:bg-surface-hover hover:text-text-primary data-[state=open]:bg-surface-active data-[state=open]:text-text-primary"
          ink={false}
          size="sm"
          type="button"
          variant="ghost"
        >
          <ActivityIcon aria-hidden="true" />
          Activity
          <ChevronDownIcon
            aria-hidden="true"
            className={
              open
                ? 'size-3.5 rotate-180 transition-transform duration-150 motion-reduce:transition-none'
                : 'size-3.5 transition-transform duration-150 motion-reduce:transition-none'
            }
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="Activity"
        className="flex max-h-[min(72vh,var(--radix-popover-content-available-height))] w-[min(26rem,90vw)] flex-col gap-2.5 rounded-xl p-4 text-xs leading-relaxed tabular-nums motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-medium">Activity</h2>
          <Button
            disabled={loading}
            ink={false}
            size="xs"
            type="button"
            variant="ghost"
            onClick={() => void read()}
          >
            {loading ? <Spinner aria-hidden="true" /> : <RefreshCwIcon aria-hidden="true" />}
            Refresh
          </Button>
        </div>
        {failed ? (
          <p className="text-destructive" role="alert">
            Could not load activity.
          </p>
        ) : loading && !report ? (
          <ActivitySkeleton />
        ) : (
          report && (
            <>
              {report.runs > 0 && (
                <div className="space-y-1 rounded-lg bg-surface-well px-3 py-2">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] font-medium text-foreground tabular-nums">
                    <span>
                      {report.turns} {report.turns === 1 ? 'message' : 'messages'}
                    </span>
                    <span>
                      {report.runs} {report.runs === 1 ? 'run' : 'runs'}
                    </span>
                    {report.checkpoints > 0 && (
                      <span>
                        {report.checkpoints} {report.checkpoints === 1 ? 'summary' : 'summaries'}
                      </span>
                    )}
                  </div>
                  {hasSummaryExceptions && (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-text-tertiary tabular-nums">
                      {report.failedRuns > 0 && <span>{report.failedRuns} failed</span>}
                      {report.cancelledRuns > 0 && <span>{report.cancelledRuns} stopped</span>}
                      {report.interruptedRuns > 0 && (
                        <span>{report.interruptedRuns} interrupted</span>
                      )}
                    </div>
                  )}
                </div>
              )}
              <div
                className="min-h-0 overflow-y-auto overscroll-contain pr-1 focus-visible:outline-2 focus-visible:outline-ring"
                tabIndex={0}
              >
                {!report.recent.length && (
                  <p className="py-2 text-text-secondary">No activity yet.</p>
                )}
                {visibleRecent.length > 0 && (
                  <ol className="divide-y divide-border-hairline">
                    {visibleRecent.map((run) => (
                      <RunRow key={`${run.turnOrdinal}-${run.attempt}`} run={run} />
                    ))}
                  </ol>
                )}
                {hasMoreRecent && (
                  <Button
                    className="mt-1.5 -ml-2 text-text-secondary"
                    ink={false}
                    size="xs"
                    type="button"
                    variant="ghost"
                    onClick={() => setShowAll((expanded) => !expanded)}
                  >
                    {showAll ? 'Show less' : 'Show more'}
                  </Button>
                )}
              </div>
              {showFooterCount && (
                <>
                  <Separator className="bg-border-hairline" ink={false} variant="hairline" />
                  <p className="text-[11px] text-text-tertiary">
                    Showing {visibleRecent.length} of {report.runs}
                  </p>
                </>
              )}
            </>
          )
        )}
      </PopoverContent>
    </Popover>
  )
}

export { RunHistory }
