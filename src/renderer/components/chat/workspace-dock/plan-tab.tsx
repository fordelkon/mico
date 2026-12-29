import { Button, IconTooltipButton, Spinner } from '@mico/ui'
import { getDesktopApi } from '@renderer/api'
import { useSessionSubagentSummary } from '@renderer/stores'
import type { MicoUIMessage } from '@renderer/types/chat'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import type { SessionPlanState } from '@shared/ipc/schemas/plan-state'
import { CircleAlertIcon, ListChecksIcon, RefreshCwIcon } from 'lucide-react'
import * as React from 'react'
import { TaskProgressDetails } from '../conversation/tools/task-progress-details'
import { buildDiagnosticCheckItems, GovernanceSection } from './plan-governance-section'
import { CollapsibleHandoffNotes, PlanSkeleton, TaskGraphSection } from './plan-tab-sections'
import { extractLatestTaskProgress } from './task-progress-summary'

type PlanFetchStatus = 'idle' | 'loading' | 'loaded' | 'failed'

interface PlanFetchState {
  readonly sessionId: string
  readonly status: PlanFetchStatus
  readonly data: SessionPlanState | null
}

interface PlanRefreshTrigger {
  readonly sessionId: string
  readonly nonce: number
  readonly quiet: boolean
}

interface InFlightPlanRequest {
  readonly key: string
  readonly promise: Promise<SessionPlanState>
}

interface CopyFeedbackState {
  readonly sessionId: string
  readonly message: string
}

interface ScopedStandaloneDiagnostics {
  readonly sessionId: string
  readonly report: SessionDiagnostics | null
}

interface PlanTabProps {
  sessionId: string
  messages: readonly MicoUIMessage[]
  diagnostics?: SessionDiagnostics | null
  onRefreshDiagnostics?: () => void
  isResponding?: boolean
  onSelectFile?: (relativePath: string) => void
  onOpenAgent?: (runId: string) => void
}

const PlanTab = React.memo(function PlanTab({
  sessionId,
  messages,
  diagnostics,
  onRefreshDiagnostics,
  isResponding,
  onSelectFile,
  onOpenAgent
}: PlanTabProps): React.JSX.Element {
  const [fetchState, setFetchState] = React.useState<PlanFetchState>(() => ({
    sessionId,
    status: 'idle',
    data: null
  }))
  const [refreshTrigger, setRefreshTrigger] = React.useState<PlanRefreshTrigger>(() => ({
    sessionId,
    nonce: 0,
    quiet: false
  }))
  const [copyFeedbackState, setCopyFeedbackState] = React.useState<CopyFeedbackState | null>(null)
  const [standaloneDiagnostics, setStandaloneDiagnostics] =
    React.useState<ScopedStandaloneDiagnostics>(() => ({
      sessionId,
      report: null
    }))

  const subagentSummary = useSessionSubagentSummary(sessionId || null)
  const subagentFingerprint = `${subagentSummary.totalCount}:${subagentSummary.queuedCount}:${subagentSummary.runningCount}:${subagentSummary.wrappingUpCount}:${subagentSummary.waitingApprovalCount}:${subagentSummary.waitingParentCount}:${subagentSummary.needsDecisionCount}:${subagentSummary.waitingMergeCount}:${subagentSummary.mergeConflictCount}:${subagentSummary.failedOrPartialCount}`

  const requestIdRef = React.useRef(0)
  const standaloneDiagRequestIdRef = React.useRef(0)
  const inFlightRef = React.useRef<InFlightPlanRequest | null>(null)
  const prevSessionIdRef = React.useRef(sessionId)
  const prevMessageCountRef = React.useRef(messages.length)
  const prevRespondingRef = React.useRef(isResponding)
  const prevSubagentFingerprintRef = React.useRef(subagentFingerprint)

  // Standalone fallback: when rendered without parent-supplied diagnostics, fetch directly if available.
  React.useEffect(() => {
    if (diagnostics !== undefined) return
    const diagnosticsApi = getDesktopApi()?.sessions?.diagnostics
    if (!diagnosticsApi) return

    let cancelled = false
    const reqId = ++standaloneDiagRequestIdRef.current
    void diagnosticsApi(sessionId).then(
      (report) => {
        if (cancelled || reqId !== standaloneDiagRequestIdRef.current) return
        setStandaloneDiagnostics({ sessionId, report })
      },
      () => {
        // Ignore unavailable diagnostics in standalone mode.
      }
    )

    return () => {
      cancelled = true
    }
  }, [diagnostics, refreshTrigger.nonce, sessionId])

  // Quietly refresh durable plan state when new messages arrive, a response settles, or subagents update.
  React.useEffect(() => {
    const sessionChanged = prevSessionIdRef.current !== sessionId
    const messageCountChanged = prevMessageCountRef.current !== messages.length
    const finishedResponding = prevRespondingRef.current === true && isResponding === false
    const subagentsChanged = prevSubagentFingerprintRef.current !== subagentFingerprint
    prevSessionIdRef.current = sessionId
    prevMessageCountRef.current = messages.length
    prevRespondingRef.current = isResponding
    prevSubagentFingerprintRef.current = subagentFingerprint

    if (sessionChanged) return
    if (messageCountChanged || finishedResponding || subagentsChanged) {
      queueMicrotask(() => {
        setRefreshTrigger((prev) => ({
          sessionId,
          nonce: prev.nonce + 1,
          quiet: true
        }))
      })
    }
  }, [sessionId, messages.length, isResponding, subagentFingerprint])

  // Fetch durable plan state on mount, session switch, manual refresh, or quiet updates.
  React.useEffect(() => {
    let cancelled = false
    const reqId = ++requestIdRef.current
    const planStateApi = getDesktopApi()?.sessions?.planState
    const isQuiet = refreshTrigger.sessionId === sessionId && refreshTrigger.quiet

    if (!planStateApi) {
      queueMicrotask(() => {
        if (cancelled || reqId !== requestIdRef.current) return
        setFetchState({ sessionId, status: 'loaded', data: null })
      })
      return () => {
        cancelled = true
      }
    }

    const dedupKey = `${sessionId}:${refreshTrigger.nonce}`
    let requestPromise: Promise<SessionPlanState>
    if (inFlightRef.current?.key === dedupKey) {
      requestPromise = inFlightRef.current.promise
    } else {
      requestPromise = planStateApi(sessionId)
      inFlightRef.current = { key: dedupKey, promise: requestPromise }
      const clearInFlight = (): void => {
        if (inFlightRef.current?.promise === requestPromise) {
          inFlightRef.current = null
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    if (!isQuiet) {
      queueMicrotask(() => {
        if (cancelled || reqId !== requestIdRef.current) return
        setFetchState((prev) => ({
          sessionId,
          status: 'loading',
          data: prev.sessionId === sessionId ? prev.data : null
        }))
      })
    }

    void requestPromise.then(
      (nextState) => {
        if (cancelled || reqId !== requestIdRef.current) return
        setFetchState({ sessionId, status: 'loaded', data: nextState })
      },
      () => {
        if (cancelled || reqId !== requestIdRef.current) return
        setFetchState((prev) => ({
          sessionId,
          status: 'failed',
          data: prev.sessionId === sessionId ? prev.data : null
        }))
      }
    )

    return () => {
      cancelled = true
    }
  }, [sessionId, refreshTrigger])

  const transcriptProgress = React.useMemo(() => extractLatestTaskProgress(messages), [messages])

  const currentFetchState: PlanFetchState =
    fetchState.sessionId === sessionId ? fetchState : { sessionId, status: 'idle', data: null }
  const planState = currentFetchState.data
  const hasPlanStateApi = Boolean(getDesktopApi()?.sessions?.planState)
  const loading =
    currentFetchState.status === 'loading' ||
    (currentFetchState.status === 'idle' && hasPlanStateApi)
  const failed = currentFetchState.status === 'failed'

  const resolvedProgress = planState?.taskProgress ?? transcriptProgress ?? null
  const taskGraph = planState?.taskGraph ?? null
  const hasTaskGraph = Boolean(taskGraph && taskGraph.nodes.length > 0)
  const verifiedCount = taskGraph
    ? taskGraph.nodes.filter((node) => node.status === 'verified').length
    : 0
  const totalCount = taskGraph ? taskGraph.nodes.length : 0
  const constraints = planState?.constraints ?? []
  const folds = planState?.folds ?? []
  const taint = planState?.taint ?? null
  const resolvedDiagnostics =
    diagnostics !== undefined
      ? diagnostics
      : standaloneDiagnostics.sessionId === sessionId
        ? standaloneDiagnostics.report
        : null
  const diagnosticItems = React.useMemo(
    () => buildDiagnosticCheckItems(resolvedDiagnostics),
    [resolvedDiagnostics]
  )

  const hasActiveTaint = Boolean(
    taint && (taint.privateDataRead || taint.untrustedExternalIngested)
  )
  const hasGovernance =
    constraints.length > 0 || folds.length > 0 || hasActiveTaint || diagnosticItems.length > 0
  const hasAnyContent = hasTaskGraph || resolvedProgress !== null || hasGovernance
  const showErrorState = failed && !transcriptProgress
  const copyFeedback = copyFeedbackState?.sessionId === sessionId ? copyFeedbackState.message : ''

  const handleRefresh = (): void => {
    onRefreshDiagnostics?.()
    setRefreshTrigger((prev) => ({
      sessionId,
      nonce: prev.nonce + 1,
      quiet: false
    }))
  }

  const handleCopyNextSteps = (): void => {
    if (!resolvedProgress || resolvedProgress.next.length === 0) return
    const clipboard = navigator.clipboard
    if (!clipboard?.writeText) {
      setCopyFeedbackState({ sessionId, message: 'Could not copy.' })
      return
    }
    void clipboard.writeText(resolvedProgress.next.join('\n')).then(
      () => setCopyFeedbackState({ sessionId, message: 'Copied' }),
      () => setCopyFeedbackState({ sessionId, message: 'Could not copy.' })
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col text-xs leading-relaxed">
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-hairline px-3">
        <div className="flex min-w-0 items-center gap-2 text-[11px] tabular-nums">
          {hasTaskGraph && taskGraph ? (
            <>
              <span className="truncate font-medium text-foreground">
                {verifiedCount}/{totalCount} verified
              </span>
              <span className="shrink-0 font-mono text-text-tertiary">
                rev {taskGraph.graphRevision}
              </span>
            </>
          ) : resolvedProgress ? (
            <span className="truncate font-medium text-foreground">Task progress</span>
          ) : (
            <span className="truncate text-text-tertiary">Session plan</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {isResponding && (
            <span className="inline-flex items-center gap-1 text-[11px] text-text-secondary">
              <span aria-hidden="true" className="size-1.5 rounded-full bg-brand" />
              <span>Live</span>
            </span>
          )}
          {(hasAnyContent || loading) && (
            <IconTooltipButton
              className="size-6 rounded-md text-text-secondary hover:bg-surface-hover hover:text-foreground"
              disabled={loading}
              icon={
                loading ? (
                  <Spinner aria-hidden="true" className="size-3 motion-reduce:animate-none" />
                ) : (
                  <RefreshCwIcon aria-hidden="true" className="size-3" />
                )
              }
              ink={false}
              label="Refresh"
              size="icon-xs"
              tooltip="Refresh plan"
              tooltipSide="bottom"
              type="button"
              onClick={handleRefresh}
            />
          )}
        </div>
      </div>

      <div
        aria-label="Session plan and governance"
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        role="region"
        tabIndex={0}
      >
        {showErrorState ? (
          <div className="space-y-2 rounded-lg bg-danger-surface/60 px-3 py-3" role="alert">
            <p className="text-xs font-medium text-destructive">Could not load session plan.</p>
            <Button ink={false} size="xs" type="button" variant="outline" onClick={handleRefresh}>
              Retry
            </Button>
          </div>
        ) : loading && !hasAnyContent ? (
          <PlanSkeleton />
        ) : !hasAnyContent ? (
          <div className="flex flex-col items-center justify-center gap-3 px-4 py-12 text-center">
            <ListChecksIcon aria-hidden="true" className="size-5 text-text-tertiary/55" />
            <div className="space-y-1">
              <p className="text-xs font-medium text-foreground">No active plan yet</p>
              <p className="max-w-60 text-[11px] leading-relaxed text-text-tertiary">
                Ask for a multi-step plan or handoff to track verified tasks, active blockers,
                constraints, and run checks here.
              </p>
            </div>
            {hasPlanStateApi ? (
              <Button
                disabled={loading}
                ink={false}
                size="xs"
                type="button"
                variant="outline"
                onClick={handleRefresh}
              >
                Check for updates
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="space-y-5">
            {hasTaskGraph && resolvedProgress && resolvedProgress.blockers.length > 0 && (
              <section
                aria-label="Active blockers"
                className="space-y-1.5 rounded-lg border border-danger-border/40 bg-danger-surface px-3 py-2.5 text-xs"
                role="note"
              >
                <p className="flex items-center gap-1.5 font-medium text-destructive">
                  <CircleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="tabular-nums">
                    {resolvedProgress.blockers.length === 1
                      ? '1 blocker'
                      : `${resolvedProgress.blockers.length} blockers`}
                  </span>
                </p>
                <ul aria-label="Blockers" className="list-disc space-y-1 pl-4 text-destructive/95">
                  {resolvedProgress.blockers.map((note, index) => (
                    <li className="whitespace-pre-wrap wrap-anywhere" key={index}>
                      {note}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {hasTaskGraph && taskGraph && (
              <TaskGraphSection
                goal={resolvedProgress?.goal}
                nodes={taskGraph.nodes}
                sessionId={sessionId}
                onOpenAgent={onOpenAgent}
                onSelectFile={onSelectFile}
              />
            )}

            {resolvedProgress && hasTaskGraph ? (
              resolvedProgress.completed.length > 0 || resolvedProgress.next.length > 0 ? (
                <CollapsibleHandoffNotes
                  copyFeedback={copyFeedback}
                  progress={resolvedProgress}
                  onCopyNextSteps={handleCopyNextSteps}
                />
              ) : null
            ) : resolvedProgress ? (
              <section aria-label="Task progress" className="space-y-2">
                <h3 className="text-[11px] font-medium uppercase tracking-wider text-text-tertiary">
                  Task progress
                </h3>
                <div className="rounded-lg bg-surface-well/45 p-3">
                  <TaskProgressDetails progress={resolvedProgress} />
                </div>
                {resolvedProgress.next.length > 0 && (
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-[11px] text-text-secondary" role="status">
                      {copyFeedback}
                    </span>
                    <Button
                      className="shrink-0 text-xs"
                      ink={false}
                      size="xs"
                      type="button"
                      variant="outline"
                      onClick={handleCopyNextSteps}
                    >
                      Copy next steps
                    </Button>
                  </div>
                )}
              </section>
            ) : null}

            {hasGovernance && (
              <GovernanceSection
                constraints={constraints}
                diagnosticItems={diagnosticItems}
                folds={folds}
                taint={taint}
              />
            )}
          </div>
        )}
      </div>
    </div>
  )
})

export type { PlanTabProps }
export { extractLatestTaskProgress, PlanTab }
