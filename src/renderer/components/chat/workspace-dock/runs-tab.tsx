import type { ContextProjectionStepSummary } from '@mico/coding-agent/contracts'
import {
  Button,
  EnsureTooltipProvider,
  Skeleton,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type {
  RunDiagnostics,
  SessionCacheDiagnostics,
  SessionDiagnostics
} from '@shared/ipc/schemas/diagnostics'
import { ActivityIcon, InfoIcon } from 'lucide-react'
import * as React from 'react'
import {
  formatCompactTokens,
  formatElapsed,
  getStepReportedInputTotal,
  type SelectedStepKey,
  toStepKey
} from '../conversation/context-projection-shared'

const VISIBLE_RUNS_CAP = 5
const STEP_PILL_SCROLL_THRESHOLD = 6

interface RunStatusMeta {
  readonly label: string
  readonly className: string
}

interface SessionCacheState {
  readonly sessionId: string
  readonly data: SessionCacheDiagnostics
}

interface InFlightCacheRequest {
  readonly key: string
  readonly promise: Promise<SessionCacheDiagnostics>
}

interface ShowAllState {
  readonly sessionId: string
  readonly expanded: boolean
}

interface RunsTabProps {
  sessionId: string
  report: SessionDiagnostics | null
  steps: readonly ContextProjectionStepSummary[]
  selectedStepKey: SelectedStepKey | null
  loading?: boolean
  failed?: boolean
  isResponding?: boolean
  onInspectStep: (step: ContextProjectionStepSummary) => void
  onRefresh?: () => void
}

function getExceptionStatusMeta(status: RunDiagnostics['status']): RunStatusMeta | null {
  if (status === 'failed') return { label: 'Failed', className: 'font-medium text-destructive' }
  if (status === 'interrupted') {
    return { label: 'Interrupted', className: 'font-medium text-destructive' }
  }
  if (status === 'cancelled') return { label: 'Stopped', className: 'font-medium text-warning' }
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
            className="inline-flex cursor-default items-center gap-1 rounded-xs underline decoration-border-strong decoration-dotted underline-offset-2 transition-colors hover:text-text-secondary focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none"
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

function SessionCacheCoverageStrip({
  cache
}: {
  cache: SessionCacheDiagnostics
}): React.JSX.Element | null {
  if (cache.tokenSteps <= 0) return null

  const uncachedInput = cache.inputTokens ?? 0
  const cacheReads = cache.cachedInputTokens ?? 0
  const cacheWrites = cache.cacheWriteTokens ?? 0
  const totalInputDenominator = uncachedInput + cacheReads + cacheWrites
  const hitRate =
    totalInputDenominator > 0 && cache.cachedInputTokens !== null
      ? `${Math.round((cache.cachedInputTokens / totalInputDenominator) * 100)}%`
      : null

  const aux = cache.auxiliaryTokens
  const hasAuxiliary = Boolean(
    aux &&
      (aux.subagentTokens > 0 ||
        aux.criticTokens > 0 ||
        aux.compactionTokens > 0 ||
        aux.classifierTokens > 0)
  )

  return (
    <section
      aria-label="Session cache coverage"
      className="space-y-1.5 rounded-lg bg-surface-well/45 px-3 py-2 text-[11px] tabular-nums"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">Cache coverage</span>
        <div className="flex flex-wrap items-center gap-2 text-text-secondary">
          {hitRate && <span className="font-medium text-success">{hitRate} hit rate</span>}
          <span className="text-text-tertiary">
            {cache.cachedSteps.toLocaleString()} / {cache.tokenSteps.toLocaleString()} cached steps
          </span>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-text-tertiary">
        {cache.cachedInputTokens !== null && (
          <span>
            Reads{' '}
            <span className="text-text-secondary">
              {formatCompactTokens(cache.cachedInputTokens)}
            </span>
          </span>
        )}
        {cache.cacheWriteTokens !== null && (
          <span>
            Writes{' '}
            <span className="text-text-secondary">
              {formatCompactTokens(cache.cacheWriteTokens)}
            </span>
          </span>
        )}
        {cache.inputTokens !== null && (
          <span>
            Uncached{' '}
            <span className="text-text-secondary">{formatCompactTokens(cache.inputTokens)}</span>
          </span>
        )}
      </div>

      {hasAuxiliary && aux && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 border-t border-border-hairline pt-1.5 text-text-tertiary">
          <span className="font-medium text-text-secondary">Auxiliary</span>
          {aux.subagentTokens > 0 && (
            <span>subagent {formatCompactTokens(aux.subagentTokens)}</span>
          )}
          {aux.criticTokens > 0 && <span>critic {formatCompactTokens(aux.criticTokens)}</span>}
          {aux.classifierTokens > 0 && (
            <span>classifier {formatCompactTokens(aux.classifierTokens)}</span>
          )}
          {aux.compactionTokens > 0 && (
            <span>compaction {formatCompactTokens(aux.compactionTokens)}</span>
          )}
        </div>
      )}
    </section>
  )
}

function RunTurnCard({
  run,
  steps,
  selectedStepKey,
  onInspectStep
}: {
  run: RunDiagnostics
  steps: readonly ContextProjectionStepSummary[]
  selectedStepKey: SelectedStepKey | null
  onInspectStep: (step: ContextProjectionStepSummary) => void
}): React.JSX.Element {
  const known = run.toolSuccesses + run.toolFailures
  const statusMeta = getExceptionStatusMeta(run.status)
  const hasIssues = run.toolFailures > 0 || run.permissionDenials > 0 || run.repeatedFailures > 0
  const partialNotes: string[] = []
  if (known < run.toolCalls) {
    partialNotes.push(`${known} of ${run.toolCalls} tool outcomes available.`)
  }
  if (run.sampled) {
    partialNotes.push('Some step details were omitted; counts from those details are lower bounds.')
  }
  const promptPreview = steps.find(
    (step) => step.userPromptPreview.trim().length > 0
  )?.userPromptPreview
  const orderedSteps = steps.toSorted((a, b) => a.stepIndex - b.stepIndex)
  const manySteps = orderedSteps.length > STEP_PILL_SCROLL_THRESHOLD

  return (
    <li className="space-y-1.5 px-3 py-2.5 text-text-secondary">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-foreground">
        <strong className="text-xs font-medium">Message {run.turnOrdinal}</strong>
        {run.attempt > 1 && (
          <span className="text-[11px] text-text-tertiary">Retry {run.attempt - 1}</span>
        )}
        <div className="ml-auto flex items-center gap-2 text-[11px] tabular-nums">
          {run.elapsedMs !== null && (
            <span className="text-text-tertiary">{formatElapsed(run.elapsedMs)}</span>
          )}
          {statusMeta && <span className={statusMeta.className}>{statusMeta.label}</span>}
        </div>
      </div>

      {promptPreview && (
        <p className="line-clamp-1 text-[11px] text-text-tertiary" title={promptPreview}>
          {promptPreview}
        </p>
      )}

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
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] tabular-nums">
          {run.toolFailures > 0 && (
            <span className="font-medium text-destructive">{run.toolFailures} failed</span>
          )}
          {run.permissionDenials > 0 && (
            <span className="font-medium text-warning">{run.permissionDenials} denied</span>
          )}
          {run.repeatedFailures > 0 && (
            <span className="font-medium text-warning">{run.repeatedFailures} repeated</span>
          )}
        </div>
      )}

      {orderedSteps.length > 0 && (
        <div
          aria-label={`Steps for Message ${run.turnOrdinal}`}
          className={cn(
            'flex flex-wrap gap-1 pt-0.5',
            manySteps && 'max-h-24 overflow-y-auto overscroll-contain pr-0.5'
          )}
          role="group"
        >
          {orderedSteps.map((step) => {
            const selected =
              selectedStepKey !== null &&
              selectedStepKey.runId === step.runId &&
              selectedStepKey.stepIndex === step.stepIndex
            const hasProcessing =
              step.shortenedToolResults > 0 ||
              step.archivedToolInputs > 0 ||
              step.snippedCount > 0 ||
              step.foldedCount > 0
            const reportedInput = getStepReportedInputTotal(step)
            const tokenValue =
              reportedInput !== null
                ? `${formatCompactTokens(reportedInput)} in`
                : step.estimatedInputTokens !== null
                  ? `~${formatCompactTokens(step.estimatedInputTokens)} in`
                  : null
            return (
              <button
                key={toStepKey(step)}
                aria-pressed={selected}
                className={cn(
                  'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[11px] tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none',
                  selected
                    ? 'bg-surface-active font-medium text-foreground'
                    : 'bg-surface-well/55 font-normal text-text-secondary hover:bg-surface-hover hover:text-foreground'
                )}
                type="button"
                onClick={() => onInspectStep(step)}
              >
                <span>Step {step.stepIndex}</span>
                {tokenValue && <span className="text-[11px] text-text-tertiary">{tokenValue}</span>}
                {hasProcessing && (
                  <span
                    aria-hidden="true"
                    className="size-1.5 shrink-0 rounded-full bg-(--ll-tangerine)"
                    title="Observations shortened, snipped, folded, or archived"
                  />
                )}
              </button>
            )
          })}
        </div>
      )}
    </li>
  )
}

function RunsSkeleton(): React.JSX.Element {
  return (
    <div className="space-y-3 px-3 py-3" role="status">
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

function RunsTab({
  sessionId,
  report,
  steps,
  selectedStepKey,
  loading = false,
  failed = false,
  isResponding,
  onInspectStep,
  onRefresh
}: RunsTabProps): React.JSX.Element {
  const [showAllState, setShowAllState] = React.useState<ShowAllState>(() => ({
    sessionId,
    expanded: false
  }))
  const [cacheState, setCacheState] = React.useState<SessionCacheState | null>(null)
  const [cacheNonce, setCacheNonce] = React.useState(0)

  const cacheRequestIdRef = React.useRef(0)
  const inFlightCacheRef = React.useRef<InFlightCacheRequest | null>(null)
  const prevSessionIdRef = React.useRef(sessionId)
  const prevRunsCountRef = React.useRef(report?.runs ?? 0)
  const prevStepsCountRef = React.useRef(steps.length)
  const prevRespondingRef = React.useRef(isResponding)

  const reportRunsCount = report?.runs ?? 0

  // Quietly refresh cache diagnostics when runs/steps grow or a turn settles.
  React.useEffect(() => {
    const sessionChanged = prevSessionIdRef.current !== sessionId
    const runsChanged = prevRunsCountRef.current !== reportRunsCount
    const stepsChanged = prevStepsCountRef.current !== steps.length
    const finishedResponding = prevRespondingRef.current === true && isResponding === false
    prevSessionIdRef.current = sessionId
    prevRunsCountRef.current = reportRunsCount
    prevStepsCountRef.current = steps.length
    prevRespondingRef.current = isResponding

    if (sessionChanged) return
    if (runsChanged || stepsChanged || finishedResponding) {
      queueMicrotask(() => {
        setCacheNonce((prev) => prev + 1)
      })
    }
  }, [sessionId, reportRunsCount, steps.length, isResponding])

  // Quietly fetch session cache coverage; never fail loudly when unavailable or rejecting.
  React.useEffect(() => {
    let cancelled = false
    const reqId = ++cacheRequestIdRef.current
    const cacheApi = window.api?.sessions?.cacheDiagnostics
    if (!cacheApi) {
      return () => {
        cancelled = true
      }
    }

    const dedupKey = `${sessionId}:${cacheNonce}`
    let requestPromise: Promise<SessionCacheDiagnostics>
    if (inFlightCacheRef.current?.key === dedupKey) {
      requestPromise = inFlightCacheRef.current.promise
    } else {
      requestPromise = cacheApi(sessionId)
      inFlightCacheRef.current = { key: dedupKey, promise: requestPromise }
      const clearInFlight = (): void => {
        if (inFlightCacheRef.current?.promise === requestPromise) {
          inFlightCacheRef.current = null
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    void requestPromise.then(
      (data) => {
        if (cancelled || reqId !== cacheRequestIdRef.current) return
        setCacheState({ sessionId, data })
      },
      () => {
        // Cache diagnostics are supplemental telemetry; keep the runs list calm on errors.
      }
    )

    return () => {
      cancelled = true
    }
  }, [sessionId, cacheNonce])

  const stepsByRun = React.useMemo(() => {
    const grouped = new Map<string, ContextProjectionStepSummary[]>()
    for (const step of steps) {
      const key = `${step.turnOrdinal}-${step.attempt}`
      const list = grouped.get(key)
      if (list) list.push(step)
      else grouped.set(key, [step])
    }
    return grouped
  }, [steps])

  const selectedStep = React.useMemo(() => {
    if (!selectedStepKey) return null
    return (
      steps.find(
        (step) =>
          step.runId === selectedStepKey.runId && step.stepIndex === selectedStepKey.stepIndex
      ) ?? null
    )
  }, [steps, selectedStepKey])

  const showAll = showAllState.sessionId === sessionId ? showAllState.expanded : false
  const cache = cacheState?.sessionId === sessionId ? cacheState.data : null

  if (failed) {
    return (
      <div className="space-y-2 px-3 py-3 text-xs" role="alert">
        <p className="text-destructive">Could not load activity.</p>
        {onRefresh && (
          <Button ink={false} size="xs" type="button" variant="outline" onClick={onRefresh}>
            Retry
          </Button>
        )}
      </div>
    )
  }

  if (loading && !report) {
    return <RunsSkeleton />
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
  const selectedStepHiddenByCollapse = Boolean(
    !showAll &&
      selectedStep &&
      visibleRecent.length > 0 &&
      !visibleRecent.some(
        (run) =>
          run.turnOrdinal === selectedStep.turnOrdinal && run.attempt === selectedStep.attempt
      )
  )

  const hasTopSummary = Boolean(
    (report && report.runs > 0) ||
      (cache && cache.tokenSteps > 0) ||
      (selectedStepHiddenByCollapse && selectedStep)
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col text-xs leading-relaxed tabular-nums">
      {hasTopSummary && (
        <div className="shrink-0 space-y-2 border-b border-border-hairline px-3 py-2.5">
          {report && report.runs > 0 && (
            <div className="space-y-1 rounded-lg bg-surface-well/45 px-3 py-2">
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
                  {report.interruptedRuns > 0 && <span>{report.interruptedRuns} interrupted</span>}
                </div>
              )}
            </div>
          )}

          {cache && <SessionCacheCoverageStrip cache={cache} />}

          {selectedStepHiddenByCollapse && selectedStep && (
            <div className="flex items-center justify-between gap-2 rounded-md bg-surface-well/55 px-2.5 py-1.5 text-[11px] text-text-secondary">
              <span className="truncate">
                Inspecting earlier step (Step {selectedStep.stepIndex})
              </span>
              <Button
                className="h-5 px-1.5 text-[11px]"
                ink={false}
                size="xs"
                type="button"
                variant="ghost"
                onClick={() => setShowAllState({ sessionId, expanded: true })}
              >
                Reveal
              </Button>
            </div>
          )}
        </div>
      )}

      <div
        aria-label="Session activity runs"
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:outline-ring"
        role="region"
        tabIndex={0}
      >
        {!report || report.recent.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1.5 px-4 py-10 text-center">
            <ActivityIcon aria-hidden="true" className="size-5 text-text-tertiary/55" />
            <p className="text-xs font-medium text-foreground">No activity yet.</p>
          </div>
        ) : (
          <ol className="divide-y divide-border-hairline">
            {visibleRecent.map((run) => {
              const runKey = `${run.turnOrdinal}-${run.attempt}`
              return (
                <RunTurnCard
                  key={runKey}
                  run={run}
                  selectedStepKey={selectedStepKey}
                  steps={stepsByRun.get(runKey) ?? []}
                  onInspectStep={onInspectStep}
                />
              )
            })}
          </ol>
        )}
        {hasMoreRecent && (
          <div className="px-3 py-2">
            <Button
              className="-ml-2 text-text-secondary"
              ink={false}
              size="xs"
              type="button"
              variant="ghost"
              onClick={() =>
                setShowAllState((prev) => ({
                  sessionId,
                  expanded: prev.sessionId === sessionId ? !prev.expanded : true
                }))
              }
            >
              {showAll ? 'Show less' : 'Show more'}
            </Button>
          </div>
        )}
      </div>

      {showFooterCount && report && (
        <p className="shrink-0 border-t border-border-hairline px-3 py-1.5 text-[11px] text-text-tertiary">
          Showing {visibleRecent.length} of {report.runs}
        </p>
      )}
    </div>
  )
}

export type { RunsTabProps }
export { RunsTab }
