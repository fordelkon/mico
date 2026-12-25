import type { TaskGraphNode, TaskGraphNodeStatus, TaskProgress } from '@mico/coding-agent/contracts'
import { Button, IconTooltipButton, Skeleton, Spinner } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type { MicoUIMessage } from '@renderer/types/chat'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import type {
  SessionPlanConstraint,
  SessionPlanFold,
  SessionPlanState,
  SessionPlanTaint
} from '@shared/ipc/schemas/plan-state'
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleDotIcon,
  CircleIcon,
  FileCode2Icon,
  FoldVerticalIcon,
  ListChecksIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  XCircleIcon
} from 'lucide-react'
import * as React from 'react'
import { readTaskProgress, TaskProgressDetails } from '../conversation/tools/task-progress-details'

type PlanFetchStatus = 'idle' | 'loading' | 'loaded' | 'failed'
type DiagnosticTone = 'destructive' | 'warning'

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

interface TaskNodeStatusMeta {
  readonly label: string
  readonly textClass: string
}

interface DiagnosticCheckItem {
  readonly key: string
  readonly label: string
  readonly tone: DiagnosticTone
}

interface PlanTabProps {
  sessionId: string
  messages: readonly MicoUIMessage[]
  diagnostics?: SessionDiagnostics | null
  isResponding?: boolean
  onSelectFile?: (relativePath: string) => void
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

function extractLatestTaskProgress(messages: readonly MicoUIMessage[]): TaskProgress | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const part = messages[i].parts.findLast(
      (candidate) =>
        candidate.type === 'dynamic-tool' &&
        candidate.state === 'output-available' &&
        (candidate.toolName === 'RecordTaskProgress' || candidate.toolName === 'ReadTaskProgress')
    )
    if (part?.type === 'dynamic-tool') return readTaskProgress(part)
  }
  return undefined
}

function buildDiagnosticCheckItems(
  diagnostics: SessionDiagnostics | null | undefined
): readonly DiagnosticCheckItem[] {
  if (!diagnostics) return []
  const items: DiagnosticCheckItem[] = []
  const permissionDenials = diagnostics.recent.reduce((sum, run) => sum + run.permissionDenials, 0)
  const repeatedFailures = diagnostics.recent.reduce((sum, run) => sum + run.repeatedFailures, 0)

  if (diagnostics.failedRuns > 0) {
    items.push({
      key: 'failed-runs',
      label: `${diagnostics.failedRuns} failed ${diagnostics.failedRuns === 1 ? 'run' : 'runs'}`,
      tone: 'destructive'
    })
  }
  if (diagnostics.toolFailures > 0) {
    items.push({
      key: 'tool-failures',
      label: `${diagnostics.toolFailures} tool ${diagnostics.toolFailures === 1 ? 'failure' : 'failures'}`,
      tone: 'destructive'
    })
  }
  if (permissionDenials > 0) {
    items.push({
      key: 'permission-denials',
      label: `${permissionDenials} permission ${permissionDenials === 1 ? 'denial' : 'denials'}`,
      tone: 'warning'
    })
  }
  if (repeatedFailures > 0) {
    items.push({
      key: 'repeated-failures',
      label: `${repeatedFailures} repeated ${repeatedFailures === 1 ? 'failure' : 'failures'}`,
      tone: 'warning'
    })
  }
  if (diagnostics.cancelledRuns > 0) {
    items.push({
      key: 'cancelled-runs',
      label: `${diagnostics.cancelledRuns} stopped ${diagnostics.cancelledRuns === 1 ? 'run' : 'runs'}`,
      tone: 'warning'
    })
  }
  if (diagnostics.interruptedRuns > 0) {
    items.push({
      key: 'interrupted-runs',
      label: `${diagnostics.interruptedRuns} interrupted ${diagnostics.interruptedRuns === 1 ? 'run' : 'runs'}`,
      tone: 'destructive'
    })
  }

  return items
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
  onSelectFile
}: {
  node: TaskGraphNode
  onSelectFile?: (relativePath: string) => void
}): React.JSX.Element {
  const statusMeta: TaskNodeStatusMeta = TASK_NODE_STATUS_META[node.status]
  const isSuperseded = node.status === 'superseded'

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
            <span className="font-mono">{node.nodeId}</span>
            {node.attemptCount > 0 && (
              <span className="tabular-nums">
                {node.attemptCount} {node.attemptCount === 1 ? 'attempt' : 'attempts'}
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
  onSelectFile
}: {
  nodes: readonly TaskGraphNode[]
  goal?: string
  onSelectFile?: (relativePath: string) => void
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
          <TaskGraphNodeItem key={node.nodeId} node={node} onSelectFile={onSelectFile} />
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

function GovernanceSection({
  diagnosticItems,
  taint,
  constraints,
  folds
}: {
  diagnosticItems: readonly DiagnosticCheckItem[]
  taint: SessionPlanTaint | null
  constraints: readonly SessionPlanConstraint[]
  folds: readonly SessionPlanFold[]
}): React.JSX.Element {
  const hasTaint = Boolean(taint && (taint.privateDataRead || taint.untrustedExternalIngested))
  const isElevatedTaint = Boolean(taint && taint.privateDataRead && taint.untrustedExternalIngested)

  return (
    <section aria-label="Session governance and checks" className="space-y-3">
      <h3 className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-text-tertiary">
        {isElevatedTaint ? (
          <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
        ) : (
          <ShieldCheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
        )}
        <span>Governance &amp; checks</span>
      </h3>

      {diagnosticItems.length > 0 && (
        <div className="space-y-1.5 rounded-lg bg-surface-well/45 px-3 py-2.5">
          <p className="text-[11px] font-medium text-text-secondary">Run checks</p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] tabular-nums">
            {diagnosticItems.map((item) => (
              <span
                key={item.key}
                className={cn(
                  'font-medium',
                  item.tone === 'destructive' ? 'text-destructive' : 'text-warning'
                )}
              >
                {item.label}
              </span>
            ))}
          </div>
        </div>
      )}

      {hasTaint && taint && (
        <div className="space-y-1.5 rounded-lg bg-surface-well/45 px-3 py-2.5">
          <p className="text-[11px] font-medium text-text-secondary">Taint guard</p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
            {taint.privateDataRead && (
              <span className="font-medium text-warning">Private data read</span>
            )}
            {taint.untrustedExternalIngested && (
              <span className="font-medium text-warning">Untrusted external input</span>
            )}
            {isElevatedTaint && (
              <span className="font-medium text-destructive">Elevated exfiltration guard</span>
            )}
          </div>
        </div>
      )}

      {constraints.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-[11px] font-medium text-text-secondary">
            Quarantined constraints ({constraints.length})
          </p>
          <ul className="divide-y divide-border-hairline rounded-lg bg-surface-well/45 px-3 py-1">
            {constraints.map((constraint) => (
              <li key={constraint.id} className="space-y-1 py-2 first:pt-1 last:pb-1">
                <span className="font-mono text-[11px] text-text-tertiary">{constraint.kind}</span>
                <p className="whitespace-pre-wrap text-xs text-foreground wrap-anywhere">
                  {constraint.content}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}

      {folds.length > 0 && (
        <div className="space-y-1.5">
          <p className="flex items-center gap-1.5 text-[11px] font-medium text-text-secondary">
            <FoldVerticalIcon aria-hidden="true" className="size-3 shrink-0 text-text-tertiary" />
            <span>Context folds ({folds.length})</span>
          </p>
          <ul className="divide-y divide-border-hairline rounded-lg bg-surface-well/45 px-3 py-1">
            {folds.map((fold) => (
              <li key={fold.id} className="space-y-1 py-2 first:pt-1 last:pb-1">
                <p className="text-xs text-foreground wrap-anywhere">{fold.summary}</p>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-text-tertiary tabular-nums">
                  <span className="font-mono">
                    #{fold.startSequence}–#{fold.endSequence}
                  </span>
                  <span>~{fold.estimatedSavedTokens.toLocaleString()} tok saved</span>
                  {fold.retainedHandlesCount > 0 && (
                    <span>
                      {fold.retainedHandlesCount} retained{' '}
                      {fold.retainedHandlesCount === 1 ? 'handle' : 'handles'}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

function PlanTab({
  sessionId,
  messages,
  diagnostics,
  isResponding,
  onSelectFile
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

  const requestIdRef = React.useRef(0)
  const standaloneDiagRequestIdRef = React.useRef(0)
  const inFlightRef = React.useRef<InFlightPlanRequest | null>(null)
  const prevSessionIdRef = React.useRef(sessionId)
  const prevMessageCountRef = React.useRef(messages.length)
  const prevRespondingRef = React.useRef(isResponding)

  // Standalone fallback: when rendered without parent-supplied diagnostics, fetch directly if available.
  React.useEffect(() => {
    if (diagnostics !== undefined) return
    const diagnosticsApi = window.api?.sessions?.diagnostics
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

  // Quietly refresh durable plan state when new messages arrive or a response settles.
  React.useEffect(() => {
    const sessionChanged = prevSessionIdRef.current !== sessionId
    const messageCountChanged = prevMessageCountRef.current !== messages.length
    const finishedResponding = prevRespondingRef.current === true && isResponding === false
    prevSessionIdRef.current = sessionId
    prevMessageCountRef.current = messages.length
    prevRespondingRef.current = isResponding

    if (sessionChanged) return
    if (messageCountChanged || finishedResponding) {
      queueMicrotask(() => {
        setRefreshTrigger((prev) => ({
          sessionId,
          nonce: prev.nonce + 1,
          quiet: true
        }))
      })
    }
  }, [sessionId, messages.length, isResponding])

  // Fetch durable plan state on mount, session switch, manual refresh, or quiet updates.
  React.useEffect(() => {
    let cancelled = false
    const reqId = ++requestIdRef.current
    const planStateApi = window.api?.sessions?.planState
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
  const hasPlanStateApi = Boolean(window.api?.sessions?.planState)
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
        </div>
      </div>

      <div
        aria-label="Session plan and governance"
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3 focus-visible:outline-2 focus-visible:outline-ring"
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
}

export type { PlanTabProps }
export { extractLatestTaskProgress, PlanTab }
