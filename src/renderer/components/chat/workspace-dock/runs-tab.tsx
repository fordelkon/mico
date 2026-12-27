import type { ContextProjectionStepSummary } from '@mico/protocol'
import { Button } from '@mico/ui'
import { getDesktopApi } from '@renderer/api'
import type { SessionCacheDiagnostics, SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { ActivityIcon } from 'lucide-react'
import * as React from 'react'
import type { SelectedStepKey } from '../conversation/context-projection-shared'
import { RunsSkeleton, RunTurnCard, SessionCacheCoverageStrip } from './runs-tab-cards'

const VISIBLE_RUNS_CAP = 5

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
    const cacheApi = getDesktopApi()?.sessions?.cacheDiagnostics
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
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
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
