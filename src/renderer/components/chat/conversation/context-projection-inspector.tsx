import type {
  ContextMeasurement,
  ContextProjectionAuxiliaryStep,
  ContextProjectionBlock,
  ContextProjectionCompactionDecision,
  ContextProjectionDecisionStatus,
  ContextProjectionPipelineSummary,
  ContextProjectionSnapshot,
  ContextProjectionStepSummary
} from '@mico/coding-agent/contracts'
import {
  Button,
  IconTooltipButton,
  Input,
  Skeleton,
  Spinner,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import {
  ArrowUpRightIcon,
  BarChart2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  LayersIcon,
  Minimize2Icon,
  RefreshCwIcon,
  SearchIcon,
  TriangleAlertIcon,
  XIcon
} from 'lucide-react'
import * as React from 'react'
import { RunsTab } from '../workspace-dock/runs-tab'
import { CopyIconButton, ProjectionBlockList } from './context-projection-blocks'
import {
  AUXILIARY_SOURCE_LABEL,
  COMPACTION_OUTCOME_META,
  DECISION_STATUS_META,
  formatBytes,
  formatCalibrationResidual,
  formatCompactTokens,
  formatElapsed,
  formatPercent,
  formatTokens,
  formatWireProtocol,
  getUsageReportedInputTotal,
  SOURCE_LABEL,
  TRANSFORM_LABEL
} from './context-projection-shared'
import {
  BudgetPressureMeter,
  StepTrajectorySparkline,
  useStepNavigation
} from './context-projection-trajectory'
import { type ExternalStepSelection, useContextProjections } from './use-context-projections'

type BlockFilter = 'all' | 'ring1' | 'dynamic' | 'history' | 'tail' | 'processed' | 'changed'
type InspectorSubTab = 'assembly' | 'pipeline' | 'tools' | 'runs'

interface BlockFilterOption {
  readonly id: BlockFilter
  readonly label: string
}

const BASE_BLOCK_FILTERS: readonly BlockFilterOption[] = [
  { id: 'all', label: 'All' },
  { id: 'ring1', label: 'Ring-1' },
  { id: 'dynamic', label: 'Injected' },
  { id: 'history', label: 'History' },
  { id: 'tail', label: 'Tail' },
  { id: 'processed', label: 'Processed' }
]

const DECISION_STATUS_TEXT_CLASS = {
  admitted: 'text-success',
  skipped_budget: 'text-warning',
  skipped_policy: 'text-text-tertiary',
  empty: 'text-text-tertiary'
} as const satisfies Record<ContextProjectionDecisionStatus, string>

const COMPACTION_OUTCOME_TEXT_CLASS = {
  not_needed: 'text-text-tertiary',
  compacted: 'text-success',
  skipped_roi: 'text-warning',
  skipped_tail_of_run: 'text-text-tertiary',
  skipped_circuit_open: 'text-warning',
  skipped_no_source: 'text-text-tertiary',
  failed: 'text-destructive',
  cancelled: 'text-warning'
} as const satisfies Record<ContextProjectionCompactionDecision['outcome'], string>

function matchesBlockFilter(block: ContextProjectionBlock, filter: BlockFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'ring1') {
    return (
      block.ring === 'ring1_system' || block.ring === 'ring1_static' || block.ring === 'quarantine'
    )
  }
  if (filter === 'dynamic') {
    return block.ring === 'dynamic' || block.ring === 'extension' || block.ring === 'checkpoint'
  }
  if (filter === 'history') return block.ring === 'history'
  if (filter === 'tail') return block.ring === 'tail'
  if (filter === 'processed') return block.transforms.length > 0
  return block.diffStatus !== undefined && block.diffStatus !== 'unchanged'
}

function matchesBlockSearch(block: ContextProjectionBlock, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true
  if (block.label.toLowerCase().includes(normalizedQuery)) return true
  if (block.detail?.toLowerCase().includes(normalizedQuery)) return true
  if (SOURCE_LABEL[block.source].toLowerCase().includes(normalizedQuery)) return true
  if (block.source.toLowerCase().includes(normalizedQuery)) return true
  return block.parts.some(
    (part) =>
      part.toolName?.toLowerCase().includes(normalizedQuery) ||
      part.artifactHandle?.toLowerCase().includes(normalizedQuery) ||
      part.foldSpanKey?.toLowerCase().includes(normalizedQuery) ||
      part.crusherDetail?.toLowerCase().includes(normalizedQuery) ||
      part.text.toLowerCase().includes(normalizedQuery)
  )
}

function ProjectionDetailSkeleton(): React.JSX.Element {
  return (
    <div className="space-y-3 px-3 py-3" role="status">
      <span className="sr-only">Loading context projection…</span>
      <Skeleton className="h-3.5 w-48 motion-reduce:animate-none" />
      <Skeleton className="h-1.5 w-full rounded-full motion-reduce:animate-none" />
      <div className="space-y-2 pt-2">
        <Skeleton className="h-10 w-full rounded-lg motion-reduce:animate-none" />
        <Skeleton className="h-10 w-full rounded-lg motion-reduce:animate-none" />
        <Skeleton className="h-10 w-full rounded-lg motion-reduce:animate-none" />
      </div>
    </div>
  )
}

function LegacyStepFallback({ step }: { step: ContextProjectionStepSummary }): React.JSX.Element {
  return (
    <div className="space-y-3 px-3 py-3 text-xs text-text-secondary">
      <p className="font-mono text-[11px] text-text-tertiary">
        {step.modelId} ({step.providerId})
      </p>
      <div className="rounded-lg bg-surface-well/45 px-3 py-2.5 text-[11px] leading-relaxed">
        <p className="text-foreground">
          Full context projection was not recorded for this earlier step.
        </p>
        <p className="mt-1 text-text-tertiary">
          New prompts automatically capture every assembled ring, pipeline transform, admission
          decision, and declared tool schema.
        </p>
      </div>
      {(step.reportedInputTokens !== null ||
        step.reportedOutputTokens !== null ||
        step.toolCallCount > 0) && (
        <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 rounded-lg bg-surface-well/45 px-3 py-2.5 text-[11px] tabular-nums">
          {step.reportedInputTokens !== null && (
            <>
              <dt className="text-text-tertiary">Reported input</dt>
              <dd className="text-right text-foreground">
                {formatTokens(step.reportedInputTokens)} tokens
              </dd>
            </>
          )}
          {step.reportedCachedInputTokens !== null && (
            <>
              <dt className="text-text-tertiary">Cached input</dt>
              <dd className="text-right text-foreground">
                {formatTokens(step.reportedCachedInputTokens)} tokens
              </dd>
            </>
          )}
          {step.reportedOutputTokens !== null && (
            <>
              <dt className="text-text-tertiary">Reported output</dt>
              <dd className="text-right text-foreground">
                {formatTokens(step.reportedOutputTokens)} tokens
              </dd>
            </>
          )}
          {step.toolCallCount > 0 && (
            <>
              <dt className="text-text-tertiary">Tool calls emitted</dt>
              <dd className="text-right text-foreground">{step.toolCallCount}</dd>
            </>
          )}
        </dl>
      )}
    </div>
  )
}

function CompactionRoiSection({
  decision
}: {
  decision: ContextProjectionCompactionDecision
}): React.JSX.Element {
  const meta = COMPACTION_OUTCOME_META[decision.outcome]
  return (
    <section className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-[11px] font-medium uppercase tracking-wider text-text-tertiary">
          Compaction ROI economics
        </h4>
        <span
          className={cn(
            'text-[11px] font-medium tabular-nums',
            COMPACTION_OUTCOME_TEXT_CLASS[decision.outcome]
          )}
        >
          {meta.label}
        </span>
      </div>
      <div className="space-y-1.5 rounded-lg bg-surface-well/45 px-3 py-2.5 text-[11px] tabular-nums">
        <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1">
          <dt className="text-text-tertiary">Effective vs threshold</dt>
          <dd className="text-right text-foreground">
            {formatTokens(decision.effectiveTokens)}
            {decision.thresholdTokens !== null
              ? ` / ${formatTokens(decision.thresholdTokens)} tok`
              : ' tok'}
          </dd>
          {decision.cacheWriteReadRatio !== undefined && (
            <>
              <dt className="text-text-tertiary">Cache write / read ratio</dt>
              <dd className="text-right text-foreground">
                {decision.cacheWriteReadRatio.toFixed(2)}x
              </dd>
            </>
          )}
          {(decision.rebuildCostTokens !== undefined ||
            decision.projectedSavingsTokens !== undefined) && (
            <>
              <dt className="text-text-tertiary">Rebuild cost vs projected savings</dt>
              <dd className="text-right text-foreground">
                {decision.rebuildCostTokens !== undefined
                  ? formatTokens(decision.rebuildCostTokens)
                  : '—'}{' '}
                vs{' '}
                {decision.projectedSavingsTokens !== undefined
                  ? formatTokens(decision.projectedSavingsTokens)
                  : '—'}{' '}
                tok
              </dd>
            </>
          )}
          {decision.remainingSteps !== undefined && (
            <>
              <dt className="text-text-tertiary">Estimated remaining steps</dt>
              <dd className="text-right text-foreground">{decision.remainingSteps}</dd>
            </>
          )}
        </dl>
        {decision.reason && <p className="text-text-secondary">{decision.reason}</p>}
      </div>
    </section>
  )
}

function RuntimeGuardsSection({
  pipeline
}: {
  pipeline: ContextProjectionPipelineSummary
}): React.JSX.Element | null {
  const hasThinkingOverride = Boolean(
    pipeline.thinkingEffortOriginal && pipeline.thinkingEffortOriginal !== pipeline.thinkingEffort
  )
  const hasExtensions = Boolean(pipeline.activeExtensions && pipeline.activeExtensions.length > 0)
  const hasPlanFence = Boolean(pipeline.planFence)
  const hasSessionTaint = Boolean(pipeline.sessionTaint)
  const hasYoungDaly = Boolean(pipeline.youngDaly)
  const hasIdleTimer = pipeline.idleElapsedMs !== undefined || pipeline.cacheTtlMs !== undefined
  const hasFoldableSpans = Boolean(pipeline.foldableSpans && pipeline.foldableSpans.length > 0)

  if (
    !hasThinkingOverride &&
    !hasExtensions &&
    !hasPlanFence &&
    !hasSessionTaint &&
    !hasYoungDaly &&
    !hasIdleTimer &&
    !hasFoldableSpans
  ) {
    return null
  }

  const taint = pipeline.sessionTaint
  const isLethalTrifecta = Boolean(taint?.privateDataRead && taint?.untrustedExternalIngested)

  return (
    <section className="space-y-1.5">
      <h4 className="text-[11px] font-medium uppercase tracking-wider text-text-tertiary">
        Runtime guards &amp; extensions
      </h4>
      <div className="space-y-2 rounded-lg bg-surface-well/45 px-3 py-2.5 text-[11px] tabular-nums">
        <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5">
          {hasThinkingOverride && pipeline.thinkingEffortOriginal && (
            <>
              <dt className="text-text-tertiary">Reasoning sandwich</dt>
              <dd className="text-right text-foreground">
                {pipeline.thinkingEffortOriginal} &rarr; {pipeline.thinkingEffort}
                {pipeline.thinkingEffortOverrideReason
                  ? ` (${pipeline.thinkingEffortOverrideReason})`
                  : ''}
              </dd>
            </>
          )}
          {hasExtensions && pipeline.activeExtensions && (
            <>
              <dt className="text-text-tertiary">Active extensions</dt>
              <dd className="text-right text-foreground">{pipeline.activeExtensions.join(', ')}</dd>
            </>
          )}
          {hasIdleTimer && (
            <>
              <dt className="text-text-tertiary">Cache idle timer</dt>
              <dd className="text-right text-foreground">
                {pipeline.idleElapsedMs !== undefined ? formatElapsed(pipeline.idleElapsedMs) : '—'}
                {pipeline.cacheTtlMs !== undefined
                  ? ` / ${formatElapsed(pipeline.cacheTtlMs)} TTL`
                  : ''}
              </dd>
            </>
          )}
          {pipeline.youngDaly && (
            <>
              <dt className="text-text-tertiary">Verification cadence</dt>
              <dd className="text-right text-foreground">
                {pipeline.youngDaly.stepsSinceLastVerify}
                {pipeline.youngDaly.recommendedInterval !== null
                  ? ` / ${pipeline.youngDaly.recommendedInterval.toFixed(1)} steps`
                  : ' steps'}
                {pipeline.youngDaly.unverifiedModifiedFiles > 0
                  ? `, ${pipeline.youngDaly.unverifiedModifiedFiles} unverified modified`
                  : ''}
              </dd>
            </>
          )}
        </dl>

        {taint && (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 border-t border-border-hairline pt-2">
            <span className="text-text-tertiary">Session taint:</span>
            {taint.privateDataRead && (
              <span className="font-medium text-warning">Private data read</span>
            )}
            {taint.untrustedExternalIngested && (
              <span className="font-medium text-warning">Untrusted external ingested</span>
            )}
            {isLethalTrifecta && (
              <span className="font-medium text-destructive">Lethal Trifecta guarded</span>
            )}
            {!taint.privateDataRead && !taint.untrustedExternalIngested && (
              <span className="text-text-secondary">Clean</span>
            )}
          </div>
        )}

        {pipeline.planFence && (
          <div className="space-y-1 border-t border-border-hairline pt-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">Plan fence</span>
              <span className="text-text-tertiary">
                {pipeline.planFence.nextCount} next, {pipeline.planFence.blockerCount}{' '}
                {pipeline.planFence.blockerCount === 1 ? 'blocker' : 'blockers'}
              </span>
            </div>
            {pipeline.planFence.goal && (
              <p className="text-text-secondary">{pipeline.planFence.goal}</p>
            )}
            {pipeline.planFence.staleFiles.length > 0 && (
              <p className="text-warning">
                Stale files: {pipeline.planFence.staleFiles.join(', ')}
              </p>
            )}
            {pipeline.planFence.staleMemories.length > 0 && (
              <p className="text-warning">
                Stale memories: {pipeline.planFence.staleMemories.join(', ')}
              </p>
            )}
          </div>
        )}

        {pipeline.foldableSpans && pipeline.foldableSpans.length > 0 && (
          <div className="space-y-1 border-t border-border-hairline pt-2">
            <span className="font-medium text-foreground">
              Eligible foldable spans ({pipeline.foldableSpans.length})
            </span>
            <ul className="space-y-1">
              {pipeline.foldableSpans.map((span) => (
                <li key={span.spanKey} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-text-secondary">{span.label}</span>
                  <span className="shrink-0 text-text-tertiary">
                    {span.toolCount} {span.toolCount === 1 ? 'tool' : 'tools'},{' '}
                    {formatTokens(span.estimatedTokens)} tok
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  )
}

function AuxiliaryStepsSection({
  auxiliarySteps
}: {
  auxiliarySteps: readonly ContextProjectionAuxiliaryStep[]
}): React.JSX.Element | null {
  if (auxiliarySteps.length === 0) return null
  return (
    <section className="space-y-1.5">
      <h4 className="text-[11px] font-medium uppercase tracking-wider text-text-tertiary">
        Auxiliary model calls ({auxiliarySteps.length})
      </h4>
      <ul className="divide-y divide-border-hairline rounded-lg bg-surface-well/45 px-3 py-1">
        {auxiliarySteps.map((aux) => {
          const inputTotal =
            aux.inputTokens !== null ||
            aux.cachedInputTokens !== null ||
            aux.cacheWriteTokens !== null
              ? (aux.inputTokens ?? 0) + (aux.cachedInputTokens ?? 0) + (aux.cacheWriteTokens ?? 0)
              : null
          return (
            <li
              key={aux.id}
              className="flex flex-wrap items-center justify-between gap-2 py-2 text-[11px] first:pt-1 last:pb-1 tabular-nums"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="font-medium text-text-secondary">
                  {AUXILIARY_SOURCE_LABEL[aux.sourceKind]}
                </span>
                {aux.role && <span className="font-medium text-foreground">{aux.role}</span>}
                {aux.modelId && (
                  <span className="truncate font-mono text-text-tertiary">{aux.modelId}</span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-2 text-text-secondary">
                {inputTotal !== null && <span>{formatCompactTokens(inputTotal)} in</span>}
                {aux.cachedInputTokens !== null && aux.cachedInputTokens > 0 && (
                  <span className="text-success">
                    {formatCompactTokens(aux.cachedInputTokens)} cached
                  </span>
                )}
                {aux.outputTokens !== null && (
                  <span className="text-text-tertiary">
                    {formatCompactTokens(aux.outputTokens)} out
                  </span>
                )}
                {aux.durationMs !== null && (
                  <span className="text-text-tertiary">{formatElapsed(aux.durationMs)}</span>
                )}
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

interface StepHeaderBarProps {
  turnOrdinal: number
  stepIndex: number
  attempt: number
  loadingTitle?: boolean
  hasSteps: boolean
  bordered?: boolean
  canToggleTrajectory: boolean
  showTrajectory: boolean
  onToggleTrajectory: () => void
  prevStep: ContextProjectionStepSummary | null
  nextStep: ContextProjectionStepSummary | null
  onSelectStep?: (step: ContextProjectionStepSummary) => void
  isResponding?: boolean
  onCompact?: () => void
  canCompact?: boolean
  onRefresh?: () => void
  refreshLoading?: boolean
  getCopyJson?: () => string
}

function StepHeaderBar({
  turnOrdinal,
  stepIndex,
  attempt,
  loadingTitle = false,
  hasSteps,
  bordered = true,
  canToggleTrajectory,
  showTrajectory,
  onToggleTrajectory,
  prevStep,
  nextStep,
  onSelectStep,
  isResponding,
  onCompact,
  canCompact = false,
  onRefresh,
  refreshLoading = false,
  getCopyJson
}: StepHeaderBarProps): React.JSX.Element {
  return (
    <div
      className={cn(
        'flex h-8 shrink-0 items-center justify-between gap-2 px-3',
        bordered && 'border-b border-border-hairline'
      )}
    >
      <div className="flex min-w-0 items-center gap-0.5">
        {hasSteps && onSelectStep && (
          <IconTooltipButton
            className="size-6 rounded-md text-text-secondary hover:bg-surface-hover hover:text-foreground"
            disabled={!prevStep}
            icon={<ChevronLeftIcon aria-hidden="true" className="size-3" />}
            ink={false}
            label="Previous step"
            size="icon-xs"
            tooltip="Previous step ([)"
            tooltipSide="bottom"
            type="button"
            onClick={() => {
              if (prevStep) onSelectStep(prevStep)
            }}
          />
        )}

        <div className="flex min-w-0 items-baseline gap-1.5 px-1">
          {loadingTitle ? (
            <Skeleton aria-hidden="true" className="h-3.5 w-28 motion-reduce:animate-none" />
          ) : (
            <>
              <h3 className="truncate text-xs font-medium text-foreground tabular-nums">
                Message {turnOrdinal} / Step {stepIndex}
              </h3>
              {attempt > 1 && (
                <span className="shrink-0 text-[11px] font-normal text-text-tertiary">
                  Retry {attempt - 1}
                </span>
              )}
            </>
          )}
        </div>

        {hasSteps && onSelectStep && (
          <IconTooltipButton
            className="size-6 rounded-md text-text-secondary hover:bg-surface-hover hover:text-foreground"
            disabled={!nextStep}
            icon={<ChevronRightIcon aria-hidden="true" className="size-3" />}
            ink={false}
            label="Next step"
            size="icon-xs"
            tooltip="Next step (])"
            tooltipSide="bottom"
            type="button"
            onClick={() => {
              if (nextStep) onSelectStep(nextStep)
            }}
          />
        )}

        {canToggleTrajectory && (
          <IconTooltipButton
            aria-expanded={showTrajectory}
            className={cn(
              'size-6 rounded-md transition-colors motion-reduce:transition-none',
              showTrajectory
                ? 'bg-surface-active text-foreground'
                : 'text-text-secondary hover:bg-surface-hover hover:text-foreground'
            )}
            icon={<BarChart2Icon aria-hidden="true" className="size-3" />}
            ink={false}
            label="Toggle step trajectory"
            size="icon-xs"
            tooltip="Toggle step trajectory"
            tooltipSide="bottom"
            type="button"
            onClick={onToggleTrajectory}
          />
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {isResponding && (
          <span className="inline-flex items-center gap-1 px-1 text-[11px] text-text-secondary">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-brand" />
            <span>Live</span>
          </span>
        )}
        {onCompact && (
          <Button
            className="h-6 gap-1 px-2 text-[11px] text-text-secondary hover:text-foreground"
            disabled={!canCompact}
            ink={false}
            size="xs"
            type="button"
            variant="ghost"
            onClick={onCompact}
          >
            <Minimize2Icon aria-hidden="true" className="size-3" />
            <span>Compact now</span>
          </Button>
        )}
        {onRefresh && (
          <IconTooltipButton
            className="size-6 rounded-md text-text-secondary hover:bg-surface-hover hover:text-foreground"
            disabled={refreshLoading}
            icon={
              refreshLoading ? (
                <Spinner aria-hidden="true" className="size-3 motion-reduce:animate-none" />
              ) : (
                <RefreshCwIcon aria-hidden="true" className="size-3" />
              )
            }
            ink={false}
            label="Refresh context"
            size="icon-xs"
            tooltip="Refresh context"
            tooltipSide="bottom"
            type="button"
            onClick={onRefresh}
          />
        )}
        {getCopyJson && <CopyIconButton getText={getCopyJson} label="Copy step JSON" />}
      </div>
    </div>
  )
}

interface ContextProjectionInspectorProps {
  sessionId: string
  step: ContextProjectionStepSummary
  steps?: readonly ContextProjectionStepSummary[]
  auxiliarySteps?: readonly ContextProjectionAuxiliaryStep[]
  report?: SessionDiagnostics | null
  isResponding?: boolean
  detail: ContextProjectionSnapshot | null | undefined
  loading: boolean
  failed: boolean
  onRetry: () => void
  onRefreshOverview?: () => void
  refreshLoading?: boolean
  onCompact?: () => void
  canCompact?: boolean
  onSelectStep?: (step: ContextProjectionStepSummary) => void
}

function ContextProjectionInspector({
  sessionId,
  step,
  steps,
  auxiliarySteps,
  report,
  isResponding,
  detail,
  loading,
  failed,
  onRetry,
  onRefreshOverview,
  refreshLoading = false,
  onCompact,
  canCompact = false,
  onSelectStep
}: ContextProjectionInspectorProps): React.JSX.Element {
  const stepKey = `${step.runId}:${step.stepIndex}`
  const [activeTab, setActiveTab] = React.useState<InspectorSubTab>('assembly')
  const [showTrajectory, setShowTrajectory] = React.useState(false)
  // Filter persists across step changes so engineers can scrub processed/Ring-1 blocks across steps.
  const [filter, setFilter] = React.useState<BlockFilter>('all')
  const [searchQuery, setSearchQuery] = React.useState('')
  const [expandedState, setExpandedState] = React.useState<{
    readonly stepKey: string
    readonly indices: ReadonlySet<number>
  }>(() => ({ stepKey, indices: new Set() }))
  const [pendingScrollBlock, setPendingScrollBlock] = React.useState<number | null>(null)

  const assemblyScrollRef = React.useRef<HTMLDivElement | null>(null)
  const pipelineScrollRef = React.useRef<HTMLDivElement | null>(null)
  const toolsScrollRef = React.useRef<HTMLDivElement | null>(null)

  const { orderedSteps, prevStep, nextStep } = useStepNavigation(steps, step, onSelectStep)

  // Reset tab scroll containers to top when switching steps.
  React.useEffect(() => {
    if (assemblyScrollRef.current) assemblyScrollRef.current.scrollTop = 0
    if (pipelineScrollRef.current) pipelineScrollRef.current.scrollTop = 0
    if (toolsScrollRef.current) toolsScrollRef.current.scrollTop = 0
  }, [stepKey])

  // Scroll jumped-to compression block into view once Assembly tab is active.
  React.useEffect(() => {
    if (pendingScrollBlock === null || activeTab !== 'assembly') return
    const container = assemblyScrollRef.current
    const target = container?.querySelector(`[data-projection-block="${pendingScrollBlock}"]`)
    if (target instanceof HTMLElement) {
      target.scrollIntoView({ block: 'nearest' })
    }
    queueMicrotask(() => setPendingScrollBlock(null))
  }, [pendingScrollBlock, activeTab])

  const expandedBlocks: ReadonlySet<number> =
    expandedState.stepKey === stepKey ? expandedState.indices : new Set<number>()

  const canToggleTrajectory = Boolean(orderedSteps.length > 1 && onSelectStep)
  const trajectoryPanel =
    showTrajectory && canToggleTrajectory && onSelectStep ? (
      <StepTrajectorySparkline
        selectedStep={step}
        steps={orderedSteps}
        onSelectStep={onSelectStep}
      />
    ) : null

  const showBudgetBar = Boolean(
    detail && !loading && !failed && step.hasDetail && activeTab !== 'runs'
  )
  const stepHeader = (
    <StepHeaderBar
      attempt={step.attempt}
      bordered={!showBudgetBar}
      canCompact={canCompact}
      canToggleTrajectory={canToggleTrajectory}
      getCopyJson={detail ? () => JSON.stringify(detail, null, 2) : undefined}
      hasSteps={orderedSteps.length > 0}
      isResponding={isResponding}
      loadingTitle={step.hasDetail && !failed && (loading || !detail)}
      nextStep={nextStep}
      prevStep={prevStep}
      refreshLoading={refreshLoading}
      showTrajectory={showTrajectory}
      stepIndex={detail?.stepIndex ?? step.stepIndex}
      turnOrdinal={detail?.turnOrdinal ?? step.turnOrdinal}
      onCompact={onCompact}
      onRefresh={onRefreshOverview}
      onSelectStep={onSelectStep}
      onToggleTrajectory={() => setShowTrajectory((prev) => !prev)}
    />
  )

  if (!step.hasDetail) {
    const legacyTab = activeTab === 'runs' ? 'runs' : 'assembly'
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {stepHeader}
        {trajectoryPanel}
        <Tabs
          className="flex min-h-0 flex-1 flex-col gap-0"
          ink={false}
          value={legacyTab}
          onValueChange={(value) => {
            if (value === 'assembly' || value === 'runs') {
              setActiveTab(value)
            }
          }}
        >
          <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border-hairline px-3">
            <TabsList
              className="h-9 items-stretch gap-3 bg-transparent p-0 compact:aria-[orientation=horizontal]:h-9 calm:aria-[orientation=horizontal]:h-9"
              ink={false}
              variant="line"
            >
              <TabsTrigger
                className="h-9 flex-none gap-1 rounded-none border-b-2 border-transparent px-0.5 text-xs font-normal text-text-secondary hover:text-foreground data-[orientation=horizontal]:pt-0 data-[state=active]:border-brand data-[state=active]:font-medium data-[state=active]:text-foreground compact:h-9 calm:h-9"
                ink={false}
                value="assembly"
              >
                <span>Assembly</span>
              </TabsTrigger>
              <TabsTrigger
                className="h-9 flex-none gap-1 rounded-none border-b-2 border-transparent px-0.5 text-xs font-normal text-text-secondary hover:text-foreground data-[orientation=horizontal]:pt-0 data-[state=active]:border-brand data-[state=active]:font-medium data-[state=active]:text-foreground compact:h-9 calm:h-9"
                ink={false}
                value="runs"
              >
                <span>Runs</span>
                {report && report.runs > 0 && (
                  <>
                    {' '}
                    <span className="text-[11px] text-text-tertiary tabular-nums">
                      {report.runs}
                    </span>
                  </>
                )}
              </TabsTrigger>
            </TabsList>
          </div>
          <TabsContent
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-none"
            value="assembly"
          >
            <LegacyStepFallback step={step} />
          </TabsContent>
          <TabsContent
            className="flex min-h-0 flex-1 flex-col focus-visible:outline-none"
            value="runs"
          >
            <RunsTab
              isResponding={isResponding}
              report={report ?? null}
              selectedStepKey={{ runId: step.runId, stepIndex: step.stepIndex }}
              sessionId={sessionId}
              steps={steps ?? []}
              onInspectStep={(picked) => {
                onSelectStep?.(picked)
                setActiveTab('assembly')
              }}
              onRefresh={onRefreshOverview}
            />
          </TabsContent>
        </Tabs>
      </div>
    )
  }

  if (failed) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {stepHeader}
        {trajectoryPanel}
        <div className="space-y-2 px-3 py-3 text-xs" role="alert">
          <p className="text-destructive">Could not load this step context projection.</p>
          <Button ink={false} size="xs" type="button" variant="ghost" onClick={onRetry}>
            Retry
          </Button>
        </div>
      </div>
    )
  }

  if (loading || !detail) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {stepHeader}
        {trajectoryPanel}
        <ProjectionDetailSkeleton />
      </div>
    )
  }

  const { measurement, pipeline, decisions, tools, blocks, reportedUsage } = detail
  const changedCount = blocks.filter(
    (block) => block.diffStatus !== undefined && block.diffStatus !== 'unchanged'
  ).length
  const showChangedChip = Boolean(pipeline.stepDiff) || changedCount > 0
  const effectiveFilter: BlockFilter = filter === 'changed' && !showChangedChip ? 'all' : filter

  const blockFilters: readonly BlockFilterOption[] = showChangedChip
    ? [...BASE_BLOCK_FILTERS, { id: 'changed', label: 'Changed' }]
    : BASE_BLOCK_FILTERS

  const normalizedQuery = searchQuery.trim().toLowerCase()
  const searchMatchedBlocks = normalizedQuery
    ? blocks.filter((block) => matchesBlockSearch(block, normalizedQuery))
    : blocks
  const filteredBlocks = searchMatchedBlocks.filter((block) =>
    matchesBlockFilter(block, effectiveFilter)
  )

  const processedParts = blocks.flatMap((block) =>
    block.parts
      .filter((part) => part.transforms.length > 0)
      .map((part, partIdx) => ({
        key: `${block.index}-${partIdx}-${part.toolCallId ?? part.type}`,
        blockIndex: block.index,
        blockLabel: block.label,
        part
      }))
  )

  const sortedDecisions = decisions.toSorted(
    (left, right) =>
      DECISION_STATUS_META[left.status].order - DECISION_STATUS_META[right.status].order
  )
  const sortedTools = tools.toSorted((a, b) => b.tokens - a.tokens)
  const totalToolTokens = sortedTools.reduce((sum, tool) => sum + tool.tokens, 0)

  const allFilteredExpanded =
    filteredBlocks.length > 0 && filteredBlocks.every((block) => expandedBlocks.has(block.index))

  const toggleBlock = (index: number): void => {
    setExpandedState((prev) => {
      const base = prev.stepKey === stepKey ? prev.indices : new Set<number>()
      const next = new Set(base)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return { stepKey, indices: next }
    })
  }

  const toggleAllFiltered = (): void => {
    setExpandedState((prev) => {
      const base = prev.stepKey === stepKey ? prev.indices : new Set<number>()
      const next = new Set(base)
      if (allFilteredExpanded) {
        for (const block of filteredBlocks) next.delete(block.index)
      } else {
        for (const block of filteredBlocks) next.add(block.index)
      }
      return { stepKey, indices: next }
    })
  }

  const jumpToBlock = (blockIndex: number): void => {
    const targetBlock = blocks.find((block) => block.index === blockIndex)
    if (targetBlock && !matchesBlockFilter(targetBlock, effectiveFilter)) {
      setFilter('all')
    }
    if (normalizedQuery) {
      setSearchQuery('')
    }
    setExpandedState((prev) => {
      const base = prev.stepKey === stepKey ? prev.indices : new Set<number>()
      const next = new Set(base)
      next.add(blockIndex)
      return { stepKey, indices: next }
    })
    setActiveTab('assembly')
    setPendingScrollBlock(blockIndex)
  }

  // Honest Anthropic breakpoint list: include system/tools[last] only when actually present.
  const anthropicBreakpointTokens: string[] = []
  if (
    pipeline.anthropicCacheBreakpointIndices &&
    pipeline.anthropicCacheBreakpointIndices.length > 0
  ) {
    if (blocks.some((block) => block.role === 'system')) {
      anthropicBreakpointTokens.push('system')
    }
    if (tools.length > 0) {
      anthropicBreakpointTokens.push('tools[last]')
    }
    for (const idx of pipeline.anthropicCacheBreakpointIndices) {
      anthropicBreakpointTokens.push(`#${idx}`)
    }
  }

  const reportedInputTotal = getUsageReportedInputTotal(reportedUsage)
  const calibrationResidual =
    reportedInputTotal !== null
      ? formatCalibrationResidual(measurement.estimatedInputTokens, reportedInputTotal)
      : null

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={cn('shrink-0', showBudgetBar && 'border-b border-border-hairline')}>
        {stepHeader}
        {showBudgetBar && <BudgetPressureMeter detail={detail} />}
      </div>
      {trajectoryPanel}

      <Tabs
        className="flex min-h-0 flex-1 flex-col gap-0"
        ink={false}
        value={activeTab}
        onValueChange={(value) => {
          if (
            value === 'assembly' ||
            value === 'pipeline' ||
            value === 'tools' ||
            value === 'runs'
          ) {
            setActiveTab(value)
          }
        }}
      >
        <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border-hairline px-3">
          <TabsList
            className="h-8 items-stretch gap-3 bg-transparent p-0 compact:aria-[orientation=horizontal]:h-8 calm:aria-[orientation=horizontal]:h-8"
            ink={false}
            variant="line"
          >
            <TabsTrigger
              className="h-8 flex-none gap-1 rounded-none border-b-2 border-transparent px-0.5 text-xs font-normal text-text-secondary hover:text-foreground data-[orientation=horizontal]:pt-0 data-[state=active]:border-brand data-[state=active]:font-medium data-[state=active]:text-foreground compact:h-8 calm:h-8"
              ink={false}
              value="assembly"
            >
              <span>Assembly</span>{' '}
              <span className="text-[11px] text-text-tertiary tabular-nums">{blocks.length}</span>
            </TabsTrigger>
            <TabsTrigger
              className="h-8 flex-none gap-1 rounded-none border-b-2 border-transparent px-0.5 text-xs font-normal text-text-secondary hover:text-foreground data-[orientation=horizontal]:pt-0 data-[state=active]:border-brand data-[state=active]:font-medium data-[state=active]:text-foreground compact:h-8 calm:h-8"
              ink={false}
              value="pipeline"
            >
              <span>Pipeline</span>{' '}
              <span className="text-[11px] text-text-tertiary tabular-nums">
                {decisions.length}
              </span>
            </TabsTrigger>
            <TabsTrigger
              className="h-8 flex-none gap-1 rounded-none border-b-2 border-transparent px-0.5 text-xs font-normal text-text-secondary hover:text-foreground data-[orientation=horizontal]:pt-0 data-[state=active]:border-brand data-[state=active]:font-medium data-[state=active]:text-foreground compact:h-8 calm:h-8"
              ink={false}
              value="tools"
            >
              <span>Tools</span>{' '}
              <span className="text-[11px] text-text-tertiary tabular-nums">{tools.length}</span>
            </TabsTrigger>
            <TabsTrigger
              className="h-8 flex-none gap-1 rounded-none border-b-2 border-transparent px-0.5 text-xs font-normal text-text-secondary hover:text-foreground data-[orientation=horizontal]:pt-0 data-[state=active]:border-brand data-[state=active]:font-medium data-[state=active]:text-foreground compact:h-8 calm:h-8"
              ink={false}
              value="runs"
            >
              <span>Runs</span>
              {report && report.runs > 0 && (
                <>
                  {' '}
                  <span className="text-[11px] text-text-tertiary tabular-nums">{report.runs}</span>
                </>
              )}
            </TabsTrigger>
          </TabsList>

          {activeTab === 'assembly' && filteredBlocks.length > 0 && (
            <Button
              className="h-6 shrink-0 px-1.5 text-[11px] font-normal text-text-tertiary hover:text-foreground"
              ink={false}
              size="xs"
              type="button"
              variant="ghost"
              onClick={toggleAllFiltered}
            >
              {allFilteredExpanded ? 'Collapse all' : 'Expand all'}
            </Button>
          )}
        </div>

        <TabsContent
          className="flex min-h-0 flex-1 flex-col focus-visible:outline-none"
          value="assembly"
        >
          <div className="shrink-0 space-y-1 border-b border-border-hairline px-3 py-1.5">
            <div className="relative flex items-center">
              <SearchIcon
                aria-hidden="true"
                className="pointer-events-none absolute left-2 size-3.5 text-text-tertiary"
              />
              <Input
                aria-label="Search context blocks"
                className="h-6.5 pr-7 pl-7 text-xs md:text-xs"
                ink={false}
                placeholder="Search blocks, paths, handles..."
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
              />
              {searchQuery && (
                <button
                  aria-label="Clear search"
                  className="absolute right-1 inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-text-tertiary hover:bg-surface-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                  type="button"
                  onClick={() => setSearchQuery('')}
                >
                  <XIcon aria-hidden="true" className="size-3" />
                </button>
              )}
            </div>

            <div
              aria-label="Filter context blocks"
              className="no-scrollbar flex items-center gap-1 overflow-x-auto"
              role="group"
            >
              {blockFilters.map((item) => {
                const active = effectiveFilter === item.id
                const count = searchMatchedBlocks.filter((block) =>
                  matchesBlockFilter(block, item.id)
                ).length
                return (
                  <button
                    key={item.id}
                    aria-pressed={active}
                    className={cn(
                      'inline-flex h-5.5 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none',
                      active
                        ? 'bg-surface-active font-medium text-foreground'
                        : 'font-normal text-text-tertiary hover:bg-surface-hover hover:text-text-secondary'
                    )}
                    type="button"
                    onClick={() => setFilter(item.id)}
                  >
                    <span>{item.label}</span> <span className="text-text-tertiary">{count}</span>
                  </button>
                )
              })}
            </div>
          </div>

          <div
            ref={assemblyScrollRef}
            aria-label="Assembled context blocks"
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:outline-ring"
            role="region"
            tabIndex={0}
          >
            {filteredBlocks.length === 0 ? (
              <p className="px-3 py-8 text-center text-[11px] text-text-tertiary">
                No context blocks match this filter.
              </p>
            ) : (
              <ProjectionBlockList
                allBlocks={blocks}
                expandedBlocks={expandedBlocks}
                filteredBlocks={filteredBlocks}
                pipeline={pipeline}
                sessionId={sessionId}
                onToggleBlock={toggleBlock}
              />
            )}
          </div>
        </TabsContent>

        <TabsContent
          ref={pipelineScrollRef}
          aria-label="Pipeline telemetry"
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:outline-ring"
          role="region"
          tabIndex={0}
          value="pipeline"
        >
          <div className="space-y-4 px-3 py-3">
            {measurement.guidanceDiagnostics?.exceedsRecommendedBytes && (
              <div
                className="flex items-start gap-2 rounded-lg bg-warning-surface/60 px-3 py-2 text-[11px] text-warning"
                role="note"
              >
                <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                <span>
                  AGENTS.md is {(measurement.guidanceDiagnostics.rootBytes / 1024).toFixed(1)} KiB
                  (recommended &lt;={' '}
                  {(measurement.guidanceDiagnostics.recommendedMaxBytes / 1024).toFixed(0)} KiB).
                  Trim verbose directory listings and move reference notes into skills.
                </span>
              </div>
            )}

            {pipeline.compactionDecision && (
              <CompactionRoiSection decision={pipeline.compactionDecision} />
            )}

            <RuntimeGuardsSection pipeline={pipeline} />

            <section className="space-y-1.5">
              <h4 className="text-[11px] font-medium uppercase tracking-wider text-text-tertiary">
                Dynamic assembly decisions
              </h4>
              <ul className="divide-y divide-border-hairline rounded-lg bg-surface-well/45 px-3 py-1">
                {sortedDecisions.map((decision) => {
                  const statusMeta = DECISION_STATUS_META[decision.status]
                  return (
                    <li
                      key={decision.source}
                      className="flex flex-wrap items-start justify-between gap-2 py-2 first:pt-1 last:pb-1"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                          <span className="text-xs font-medium text-foreground">
                            {decision.label}
                          </span>
                          <span
                            className={cn(
                              'text-[11px] font-medium',
                              DECISION_STATUS_TEXT_CLASS[decision.status]
                            )}
                          >
                            {statusMeta.label}
                          </span>
                        </div>
                        {decision.reason && (
                          <p className="text-[11px] text-text-tertiary">{decision.reason}</p>
                        )}
                      </div>
                      <span className="shrink-0 text-[11px] text-text-secondary tabular-nums">
                        {decision.tokens > 0 ? `${formatTokens(decision.tokens)} tok` : '0 tok'}
                      </span>
                    </li>
                  )
                })}
              </ul>
            </section>

            <section className="space-y-1.5">
              <h4 className="text-[11px] font-medium uppercase tracking-wider text-text-tertiary">
                Observation processing &amp; compression ({processedParts.length})
              </h4>
              {processedParts.length === 0 ? (
                <p className="rounded-lg bg-surface-well/45 px-3 py-2.5 text-[11px] text-text-tertiary">
                  No tool observations were capped, crushed, snipped, folded, or archived on this
                  step.
                </p>
              ) : (
                <ul className="divide-y divide-border-hairline rounded-lg bg-surface-well/45 px-2 py-1">
                  {processedParts.map(({ key, blockIndex, blockLabel, part }) => {
                    const savedBytes = Math.max(0, part.rawBytes - part.projectedBytes)
                    const savedPct =
                      savedBytes > 0 && part.rawBytes > 0
                        ? Math.round((savedBytes * 100) / part.rawBytes)
                        : 0
                    return (
                      <li key={key} className="py-1 first:pt-0.5 last:pb-0.5">
                        <button
                          className="w-full cursor-pointer space-y-1 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none"
                          type="button"
                          onClick={() => jumpToBlock(blockIndex)}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                              <span className="font-mono text-[11px] text-text-tertiary">
                                #{blockIndex}
                              </span>
                              <span className="text-xs font-medium text-foreground">
                                {part.toolName ?? blockLabel}
                              </span>
                              {part.transforms.map((transform) => (
                                <span key={transform} className="text-[11px] text-text-secondary">
                                  {TRANSFORM_LABEL[transform]}
                                </span>
                              ))}
                            </div>
                            <span className="inline-flex items-center gap-1 text-[11px] text-text-secondary tabular-nums">
                              <span>
                                {formatBytes(part.rawBytes)} &rarr;{' '}
                                {formatBytes(part.projectedBytes)}
                                {savedPct > 0 ? ` (-${savedPct}%)` : ''}
                              </span>
                              <ArrowUpRightIcon
                                aria-hidden="true"
                                className="size-3 text-text-tertiary"
                              />
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 text-[11px] text-text-tertiary tabular-nums">
                            {part.originalTokens !== undefined && (
                              <span>
                                {formatTokens(part.originalTokens)} &rarr;{' '}
                                {formatTokens(part.calibratedTokens ?? part.estimatedTokens)} tokens
                              </span>
                            )}
                            {part.crusherDetail && <span>{part.crusherDetail}</span>}
                            {part.artifactHandle && (
                              <span className="font-mono">
                                ReadToolResult handle={part.artifactHandle}
                              </span>
                            )}
                            {part.foldSpanKey && (
                              <span className="font-mono">span={part.foldSpanKey}</span>
                            )}
                          </div>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>

            <section className="space-y-1.5">
              <h4 className="text-[11px] font-medium uppercase tracking-wider text-text-tertiary">
                Wire framing &amp; cache pairing
              </h4>
              <div className="space-y-2 rounded-lg bg-surface-well/45 px-3 py-2.5 text-[11px] tabular-nums">
                <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5">
                  <dt className="text-text-tertiary">Provider protocol</dt>
                  <dd className="text-right text-foreground">
                    {formatWireProtocol(pipeline.wireProtocol)}
                  </dd>
                  <dt className="text-text-tertiary">Cache retention</dt>
                  <dd className="text-right text-foreground">{pipeline.cacheRetention}</dd>
                  <dt className="text-text-tertiary">Tool choice</dt>
                  <dd className="text-right text-foreground">
                    {pipeline.toolChoice}
                    {pipeline.toolsPinnedForCache ? ' (pinned at token 0)' : ''}
                  </dd>
                  <dt className="text-text-tertiary">Prefix stability</dt>
                  <dd className="text-right text-foreground">
                    {pipeline.firstDivergenceIndex !== null
                      ? `Diverged at #${pipeline.firstDivergenceIndex}`
                      : pipeline.prefixCacheStableBlocks > 0
                        ? `${pipeline.prefixCacheStableBlocks} blocks matched previous step`
                        : 'Cold step (no prior step)'}
                  </dd>
                  {anthropicBreakpointTokens.length > 0 && (
                    <>
                      <dt className="text-text-tertiary">Anthropic cache_control blocks</dt>
                      <dd className="text-right font-mono text-foreground">
                        {anthropicBreakpointTokens.join(', ')}
                      </dd>
                    </>
                  )}
                  {pipeline.wireProtocol === 'openai-responses' && (
                    <>
                      <dt className="text-text-tertiary">Responses continuation anchor</dt>
                      <dd className="text-right font-mono text-foreground">
                        {pipeline.responsesPreviousResponseId
                          ? `${pipeline.responsesPreviousResponseId.slice(0, 18)} (delta from #${pipeline.responsesDeltaStartIndex ?? 0})`
                          : 'Full history (no active anchor)'}
                      </dd>
                    </>
                  )}
                  <dt className="text-text-tertiary">EMA token calibration</dt>
                  <dd className="text-right text-foreground">
                    x{pipeline.calibrationFactor.toFixed(2)} ({pipeline.calibrationSamples}{' '}
                    {pipeline.calibrationSamples === 1 ? 'sample' : 'samples'})
                    {calibrationResidual ? `, ${calibrationResidual}` : ''}
                  </dd>
                </dl>

                {pipeline.wireNotes && pipeline.wireNotes.length > 0 && (
                  <ul className="space-y-1 border-t border-border-hairline pt-2 text-text-secondary">
                    {pipeline.wireNotes.map((note, idx) => (
                      <li key={`${idx}-${note}`} className="leading-snug">
                        {note}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>

            {auxiliarySteps && auxiliarySteps.length > 0 && (
              <AuxiliaryStepsSection auxiliarySteps={auxiliarySteps} />
            )}
          </div>
        </TabsContent>

        <TabsContent
          ref={toolsScrollRef}
          aria-label="Declared tool schemas"
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:outline-ring"
          role="region"
          tabIndex={0}
          value="tools"
        >
          <div className="space-y-3 px-3 py-3">
            {pipeline.toolsPinnedForCache && (
              <p className="rounded-lg bg-surface-well/45 px-3 py-2 text-[11px] text-text-secondary">
                Tools stayed pinned at Token 0 with{' '}
                <code className="font-mono">toolChoice=none</code> to preserve the provider KV cache
                on this tool-disallowed step.
              </p>
            )}
            {!pipeline.toolsAllowed &&
              !pipeline.toolsPinnedForCache &&
              sortedTools.length === 0 &&
              pipeline.wireProtocol === 'ollama' && (
                <p className="rounded-lg bg-surface-well/45 px-3 py-2 text-[11px] text-text-secondary">
                  Tool schemas were omitted on this Ollama request because tool use was disabled on
                  this step.
                </p>
              )}
            {measurement.schemaTruncated && (
              <p className="rounded-lg bg-surface-well/45 px-3 py-2 text-[11px] text-warning">
                Tool schema token estimation hit the node cap; displayed counts are lower bounds.
              </p>
            )}
            {sortedTools.length === 0 ? (
              <p className="py-8 text-center text-[11px] text-text-tertiary">
                No tools were attached to this model request.
              </p>
            ) : (
              <ul className="divide-y divide-border-hairline rounded-lg bg-surface-well/45 px-3 py-1">
                {sortedTools.map((tool) => {
                  const sharePct =
                    totalToolTokens > 0 ? Math.min(100, (tool.tokens / totalToolTokens) * 100) : 0
                  return (
                    <li key={tool.name} className="space-y-1.5 py-2 first:pt-1 last:pb-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono text-xs font-medium text-foreground">
                          {tool.name}
                        </span>
                        <span className="shrink-0 text-[11px] text-text-secondary tabular-nums">
                          {formatTokens(tool.tokens)} tok (
                          {formatPercent(tool.tokens, totalToolTokens)})
                        </span>
                      </div>
                      <div
                        aria-hidden="true"
                        className="h-1 w-full overflow-hidden rounded-full bg-surface-well-strong"
                      >
                        <div
                          className="h-full rounded-full bg-brand/70"
                          style={{ width: `${sharePct}%` }}
                        />
                      </div>
                      {tool.descriptionPreview && (
                        <p className="line-clamp-2 text-[11px] text-text-tertiary">
                          {tool.descriptionPreview}
                        </p>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </TabsContent>

        <TabsContent
          className="flex min-h-0 flex-1 flex-col focus-visible:outline-none"
          value="runs"
        >
          <RunsTab
            isResponding={isResponding}
            report={report ?? null}
            selectedStepKey={{ runId: step.runId, stepIndex: step.stepIndex }}
            sessionId={sessionId}
            steps={steps ?? []}
            onInspectStep={(picked) => {
              onSelectStep?.(picked)
              setActiveTab('assembly')
            }}
            onRefresh={onRefreshOverview}
          />
        </TabsContent>
      </Tabs>
    </div>
  )
}

interface ContextProjectionWorkbenchProps {
  sessionId: string
  contextMeasurement?: ContextMeasurement
  isResponding?: boolean
  externalSelection?: ExternalStepSelection | null
  embedded?: boolean
  onCompact?: () => void
  canCompact?: boolean
  onDiagnosticsChange?: (report: SessionDiagnostics | undefined) => void
  onClose?: () => void
}

function ContextProjectionWorkbench({
  sessionId,
  contextMeasurement,
  isResponding,
  externalSelection,
  embedded = false,
  onCompact,
  canCompact = false,
  onDiagnosticsChange,
  onClose
}: ContextProjectionWorkbenchProps): React.JSX.Element {
  const {
    report,
    steps,
    auxiliarySteps,
    loading,
    failed,
    selectedStep,
    detail,
    detailLoading,
    detailFailed,
    selectStep,
    refresh,
    retryDetail
  } = useContextProjections({
    sessionId,
    active: true,
    contextMeasurement,
    isResponding,
    externalSelection
  })

  React.useEffect(() => {
    onDiagnosticsChange?.(report)
  }, [onDiagnosticsChange, report])

  const handleRefreshOverview = React.useCallback((): void => {
    refresh({ forceDetailRefresh: true })
  }, [refresh])

  const fallbackActionBar = (
    <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-hairline px-3">
      <span className="truncate text-xs text-text-tertiary">
        {report && report.runs > 0 ? 'Session activity' : 'No steps yet'}
      </span>
      <div className="flex shrink-0 items-center gap-1">
        {isResponding && (
          <span className="inline-flex items-center gap-1 px-1 text-[11px] text-text-secondary">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-brand" />
            <span>Live</span>
          </span>
        )}
        {onCompact && (
          <Button
            className="h-6 gap-1 px-2 text-[11px] text-text-secondary hover:text-foreground"
            disabled={!canCompact}
            ink={false}
            size="xs"
            type="button"
            variant="ghost"
            onClick={onCompact}
          >
            <Minimize2Icon aria-hidden="true" className="size-3" />
            <span>Compact now</span>
          </Button>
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
          label="Refresh context"
          size="icon-xs"
          tooltip="Refresh context"
          tooltipSide="bottom"
          type="button"
          onClick={handleRefreshOverview}
        />
      </div>
    </div>
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col text-xs leading-relaxed tabular-nums">
      {embedded ? (
        <h2 className="sr-only">Context projection</h2>
      ) : (
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-hairline px-3">
          <div className="flex min-w-0 items-center gap-2">
            <LayersIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-secondary" />
            <h2 className="truncate text-sm font-medium text-foreground">Context projection</h2>
          </div>
          {onClose && (
            <IconTooltipButton
              className="size-6 rounded-md text-text-tertiary hover:bg-surface-hover hover:text-foreground"
              icon={<XIcon aria-hidden="true" className="size-3" />}
              ink={false}
              label="Close context workbench"
              size="icon-xs"
              tooltip="Close context workbench"
              tooltipSide="bottom"
              type="button"
              onClick={onClose}
            />
          )}
        </div>
      )}

      {!sessionId ? (
        <p className="px-3 py-8 text-center text-xs text-text-tertiary">
          Send a message to inspect context projections.
        </p>
      ) : failed ? (
        <>
          {fallbackActionBar}
          <div className="space-y-2 px-3 py-3" role="alert">
            <p className="text-destructive">Could not load context projections.</p>
            <Button
              ink={false}
              size="xs"
              type="button"
              variant="ghost"
              onClick={handleRefreshOverview}
            >
              Retry
            </Button>
          </div>
        </>
      ) : loading && steps.length === 0 && !report ? (
        <>
          {fallbackActionBar}
          <ProjectionDetailSkeleton />
        </>
      ) : selectedStep ? (
        <ContextProjectionInspector
          auxiliarySteps={auxiliarySteps}
          canCompact={canCompact}
          detail={detail}
          failed={detailFailed}
          isResponding={isResponding}
          loading={detailLoading}
          refreshLoading={loading}
          report={report ?? null}
          sessionId={sessionId}
          step={selectedStep}
          steps={steps}
          onCompact={onCompact}
          onRefreshOverview={handleRefreshOverview}
          onRetry={retryDetail}
          onSelectStep={selectStep}
        />
      ) : report && report.runs > 0 ? (
        <>
          {fallbackActionBar}
          <RunsTab
            isResponding={isResponding}
            report={report}
            selectedStepKey={null}
            sessionId={sessionId}
            steps={steps}
            onInspectStep={selectStep}
            onRefresh={handleRefreshOverview}
          />
        </>
      ) : report ? (
        <>
          {fallbackActionBar}
          <div className="flex min-h-0 flex-1 flex-col">
            <RunsTab
              isResponding={isResponding}
              report={report}
              selectedStepKey={null}
              sessionId={sessionId}
              steps={steps}
              onInspectStep={selectStep}
              onRefresh={handleRefreshOverview}
            />
            <p className="shrink-0 border-t border-border-hairline px-3 py-2 text-[11px] text-text-tertiary">
              Send a message to record live context projections alongside the conversation.
            </p>
          </div>
        </>
      ) : (
        <>
          {fallbackActionBar}
          <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-4 py-12 text-center">
            <LayersIcon aria-hidden="true" className="size-5 text-text-tertiary/55" />
            <p className="text-xs font-medium text-foreground">
              No context projection steps recorded yet.
            </p>
            <p className="max-w-64 text-[11px] leading-relaxed text-text-tertiary">
              Send a message to inspect assembled rings, KV-cache boundaries, compression savings,
              and declared tool schemas live.
            </p>
          </div>
        </>
      )}
    </div>
  )
}

export type { ContextProjectionInspectorProps, ContextProjectionWorkbenchProps }
export { ContextProjectionInspector, ContextProjectionWorkbench }
