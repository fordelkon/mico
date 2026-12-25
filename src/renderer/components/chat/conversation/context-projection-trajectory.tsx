import type {
  ContextProjectionSnapshot,
  ContextProjectionStepSummary
} from '@mico/coding-agent/contracts'
import { cn } from '@mico/ui/lib/utils'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { ChevronDownIcon, ShieldCheckIcon } from 'lucide-react'
import * as React from 'react'
import {
  formatCalibrationResidual,
  formatCompactTokens,
  formatPercent,
  formatSignedCompactTokens,
  formatTokens,
  getStepReportedInputTotal,
  getUsageReportedInputTotal,
  PROJECTION_BUCKETS,
  parseAutoCompactionPercent,
  sortStepsChronologically,
  TASK_PHASE_LABEL,
  toStepKey
} from './context-projection-shared'

const CHART_HEIGHT = 40
const PLOT_TOP = 7
const PLOT_BOTTOM = 36
const PLOT_HEIGHT = PLOT_BOTTOM - PLOT_TOP
const BAR_SLOT_WIDTH = 18
const BAR_WIDTH = 12
const MIN_CHART_WIDTH = 144

interface ThresholdTick {
  readonly pct: number
  readonly label: string
  readonly isAutoCompact?: boolean
}

interface StepNavigationResult {
  readonly orderedSteps: readonly ContextProjectionStepSummary[]
  readonly currentIndex: number
  readonly prevStep: ContextProjectionStepSummary | null
  readonly nextStep: ContextProjectionStepSummary | null
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  ) {
    return true
  }
  return target.isContentEditable || target.closest('[contenteditable="true"]') !== null
}

function useStepNavigation(
  steps: readonly ContextProjectionStepSummary[] | undefined,
  selectedStep: ContextProjectionStepSummary,
  onSelectStep: ((step: ContextProjectionStepSummary) => void) | undefined
): StepNavigationResult {
  const orderedSteps = React.useMemo(
    () => (steps && steps.length > 0 ? sortStepsChronologically(steps) : []),
    [steps]
  )
  const currentIndex = orderedSteps.findIndex(
    (item) => item.runId === selectedStep.runId && item.stepIndex === selectedStep.stepIndex
  )
  const prevStep = currentIndex > 0 ? orderedSteps[currentIndex - 1] : null
  const nextStep =
    currentIndex >= 0 && currentIndex < orderedSteps.length - 1
      ? orderedSteps[currentIndex + 1]
      : null

  React.useEffect(() => {
    if (orderedSteps.length <= 1 || !onSelectStep) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
      if (isEditableTarget(event.target)) return
      if (event.key === '[' && prevStep) {
        event.preventDefault()
        onSelectStep(prevStep)
      } else if (event.key === ']' && nextStep) {
        event.preventDefault()
        onSelectStep(nextStep)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [orderedSteps.length, prevStep, nextStep, onSelectStep])

  return { orderedSteps, currentIndex, prevStep, nextStep }
}

function StepTrajectorySparkline({
  steps,
  selectedStep,
  onSelectStep
}: {
  steps: readonly ContextProjectionStepSummary[]
  selectedStep: ContextProjectionStepSummary
  onSelectStep: (step: ContextProjectionStepSummary) => void
}): React.JSX.Element | null {
  const orderedSteps = React.useMemo(() => sortStepsChronologically(steps), [steps])
  const currentIndex = orderedSteps.findIndex(
    (item) => item.runId === selectedStep.runId && item.stepIndex === selectedStep.stepIndex
  )

  if (orderedSteps.length === 0) return null

  const fallbackPeak = orderedSteps.reduce((max, item) => {
    const total = getStepReportedInputTotal(item) ?? item.estimatedInputTokens ?? 0
    return Math.max(max, total)
  }, 1)

  const chartWidth = Math.max(orderedSteps.length * BAR_SLOT_WIDTH + 8, MIN_CHART_WIDTH)
  const line75Y = PLOT_BOTTOM - 0.75 * PLOT_HEIGHT
  const line85Y = PLOT_BOTTOM - 0.85 * PLOT_HEIGHT

  return (
    <div className="shrink-0 space-y-1.5 border-b border-border-hairline bg-surface-well/35 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums">
        <div className="flex items-center gap-2">
          <span className="font-medium text-foreground">Step trajectory</span>
          <span className="text-text-tertiary">
            {currentIndex >= 0
              ? `${currentIndex + 1} / ${orderedSteps.length}`
              : orderedSteps.length}
          </span>
        </div>
        <div className="flex items-center gap-2.5 text-text-tertiary">
          <span className="inline-flex items-center gap-1">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-success/75" />
            <span>Cached</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-brand/80" />
            <span>New</span>
          </span>
        </div>
      </div>

      <div className="overflow-x-auto pb-0.5">
        <svg
          aria-label="Step token trajectory"
          className="block h-10 max-w-full overflow-visible"
          height={CHART_HEIGHT}
          role="listbox"
          viewBox={`0 0 ${chartWidth} ${CHART_HEIGHT}`}
          width={chartWidth}
        >
          <title>Step token trajectory (use [ and ] to switch steps)</title>
          <line
            aria-hidden="true"
            className="stroke-border-default"
            strokeDasharray="3 3"
            strokeWidth={1}
            x1={0}
            x2={chartWidth}
            y1={line75Y}
            y2={line75Y}
          />
          <line
            aria-hidden="true"
            className="stroke-warning/55"
            strokeDasharray="3 3"
            strokeWidth={1}
            x1={0}
            x2={chartWidth}
            y1={line85Y}
            y2={line85Y}
          />
          <line
            aria-hidden="true"
            className="stroke-border-hairline"
            strokeWidth={1}
            x1={0}
            x2={chartWidth}
            y1={PLOT_BOTTOM}
            y2={PLOT_BOTTOM}
          />

          {orderedSteps.map((item, idx) => {
            const selected =
              item.runId === selectedStep.runId && item.stepIndex === selectedStep.stepIndex
            const reportedTotal = getStepReportedInputTotal(item)
            const totalTokens = reportedTotal ?? item.estimatedInputTokens ?? 0
            const cachedTokens = item.reportedCachedInputTokens ?? 0
            const denominator =
              item.applicationInputBudgetTokens ?? item.contextWindow ?? fallbackPeak
            const ratio = denominator > 0 ? Math.min(1, totalTokens / denominator) : 0
            const barHeight = Math.max(2, Math.round(ratio * PLOT_HEIGHT))
            const cachedRatio = totalTokens > 0 ? Math.min(1, cachedTokens / totalTokens) : 0
            const cachedHeight = Math.round(barHeight * cachedRatio)
            const uncachedHeight = Math.max(0, barHeight - cachedHeight)
            const x = 4 + idx * BAR_SLOT_WIDTH
            const barTopY = PLOT_BOTTOM - barHeight
            const cachedY = PLOT_BOTTOM - cachedHeight
            const isCompressed =
              item.shortenedToolResults > 0 ||
              item.snippedCount > 0 ||
              item.foldedCount > 0 ||
              item.archivedToolInputs > 0
            const exceeded = Boolean(
              item.budgetExceeded ||
                (item.applicationInputBudgetTokens !== null &&
                  totalTokens > item.applicationInputBudgetTokens)
            )
            const cachePct = totalTokens > 0 ? Math.round((cachedTokens * 100) / totalTokens) : 0
            const labelParts = [
              `Message ${item.turnOrdinal} / Step ${item.stepIndex}`,
              `${formatCompactTokens(totalTokens)} tokens`
            ]
            if (cachedTokens > 0) labelParts.push(`${cachePct}% cached`)
            if (isCompressed) labelParts.push('compressed')
            if (exceeded) labelParts.push('budget exceeded')
            const barLabel = labelParts.join(', ')

            return (
              <g
                key={toStepKey(item)}
                aria-label={barLabel}
                aria-selected={selected}
                className="cursor-pointer outline-none focus-visible:outline-2 focus-visible:outline-ring"
                role="option"
                tabIndex={0}
                onClick={() => onSelectStep(item)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    onSelectStep(item)
                  } else if (event.key === 'ArrowLeft' && idx > 0) {
                    event.preventDefault()
                    onSelectStep(orderedSteps[idx - 1])
                  } else if (event.key === 'ArrowRight' && idx < orderedSteps.length - 1) {
                    event.preventDefault()
                    onSelectStep(orderedSteps[idx + 1])
                  }
                }}
              >
                <title>{barLabel}</title>
                <rect
                  className={selected ? 'fill-surface-active/80 stroke-ring' : 'fill-transparent'}
                  height={CHART_HEIGHT - 2}
                  rx={3}
                  strokeWidth={selected ? 1.2 : 0}
                  width={BAR_WIDTH + 4}
                  x={x - 2}
                  y={1}
                />
                {uncachedHeight > 0 && (
                  <rect
                    className={exceeded ? 'fill-destructive/80' : 'fill-brand/75'}
                    height={uncachedHeight}
                    rx={1.5}
                    width={BAR_WIDTH}
                    x={x}
                    y={barTopY}
                  />
                )}
                {cachedHeight > 0 && (
                  <rect
                    className="fill-success/55"
                    height={cachedHeight}
                    rx={1.5}
                    width={BAR_WIDTH}
                    x={x}
                    y={cachedY}
                  />
                )}
                {isCompressed && (
                  <circle
                    className="fill-(--ll-tangerine)"
                    cx={x + BAR_WIDTH / 2}
                    cy={Math.max(3.5, barTopY - 3)}
                    r={2.1}
                  />
                )}
                {selected && (
                  <rect
                    className={exceeded ? 'fill-destructive' : 'fill-foreground'}
                    height={2}
                    rx={1}
                    width={BAR_WIDTH}
                    x={x}
                    y={PLOT_BOTTOM + 1.5}
                  />
                )}
              </g>
            )
          })}
        </svg>
      </div>
    </div>
  )
}

function BudgetPressureMeter({ detail }: { detail: ContextProjectionSnapshot }): React.JSX.Element {
  const { value: preferences } = usePreferences('desktop')
  const autoCompactPct = parseAutoCompactionPercent(preferences?.autoCompaction)
  const [detailsOpen, setDetailsOpen] = React.useState(false)

  const { measurement, pipeline, reportedUsage } = detail
  const estimatedInput = measurement.estimatedInputTokens
  const budget = measurement.applicationInputBudgetTokens
  const contextWindow = measurement.contextWindow
  const meterScale = budget ?? contextWindow ?? estimatedInput
  const breakdown = measurement.breakdown

  const bucketRows = breakdown
    ? PROJECTION_BUCKETS.map((item) => ({
        ...item,
        tokens: breakdown[item.key] ?? 0
      })).filter((item) => item.tokens > 0)
    : []

  const bucketSum = bucketRows.reduce((sum, item) => sum + item.tokens, 0)
  const isOverflowing = Boolean(
    pipeline.budgetExceeded || (budget !== undefined && estimatedInput > budget)
  )
  const barDenominator =
    isOverflowing && bucketSum > meterScale ? bucketSum : Math.max(meterScale, 1)

  const budgetRatioPct =
    budget !== undefined && budget > 0 ? Math.round((estimatedInput * 100) / budget) : null
  const budgetPctClass =
    isOverflowing || (budgetRatioPct !== null && budgetRatioPct >= 95)
      ? 'text-destructive'
      : budgetRatioPct !== null && budgetRatioPct >= 80
        ? 'text-warning'
        : 'text-text-secondary'

  const reportedInputTotal = getUsageReportedInputTotal(reportedUsage)
  const cachedPct =
    reportedInputTotal !== null &&
    reportedInputTotal > 0 &&
    reportedUsage?.cachedInputTokens !== null &&
    reportedUsage?.cachedInputTokens !== undefined
      ? Math.round((reportedUsage.cachedInputTokens * 100) / reportedInputTotal)
      : null
  const calibrationResidual =
    reportedInputTotal !== null
      ? formatCalibrationResidual(estimatedInput, reportedInputTotal)
      : null

  const thresholdTicks = React.useMemo<readonly ThresholdTick[]>(() => {
    const baseTicks: ThresholdTick[] = [
      { pct: 70, label: '70% meter' },
      { pct: 75, label: '75% Sawtooth P1' },
      { pct: 85, label: '85% Snip / P2' },
      { pct: 90, label: '90% strong fold' }
    ]
    if (autoCompactPct === null) return baseTicks
    const matchingIndex = baseTicks.findIndex((tick) => tick.pct === autoCompactPct)
    if (matchingIndex >= 0) {
      return baseTicks.map((tick, idx) =>
        idx === matchingIndex
          ? {
              pct: tick.pct,
              label: `${tick.label}, auto-compact ${autoCompactPct}%`,
              isAutoCompact: true
            }
          : tick
      )
    }
    return [
      ...baseTicks,
      { pct: autoCompactPct, label: `Auto-compact ${autoCompactPct}%`, isAutoCompact: true }
    ].toSorted((a, b) => a.pct - b.pct)
  }, [autoCompactPct])

  const hasThinkingOverride = Boolean(
    pipeline.thinkingEffortOriginal && pipeline.thinkingEffortOriginal !== pipeline.thinkingEffort
  )

  const metaSegments: string[] = [
    `Preset: ${pipeline.promptPreset}`,
    TASK_PHASE_LABEL[pipeline.taskPhase],
    `Cache: ${pipeline.cacheRetention}`,
    hasThinkingOverride && pipeline.thinkingEffortOriginal
      ? `Thinking: ${pipeline.thinkingEffort} (from ${pipeline.thinkingEffortOriginal})`
      : `Thinking: ${pipeline.thinkingEffort}`
  ]
  if (pipeline.calibrationSamples > 0) {
    metaSegments.push(`EMA x${pipeline.calibrationFactor.toFixed(2)}`)
  }

  const stepDiff = pipeline.stepDiff
  const hasStatusLine = Boolean(
    stepDiff ||
      hasThinkingOverride ||
      pipeline.budgetExceeded ||
      pipeline.firstDivergenceIndex !== null ||
      pipeline.toolsDigestChanged ||
      pipeline.idleTtlExpired ||
      pipeline.toolsPinnedForCache ||
      pipeline.reclaimedObservationTokens > 0 ||
      (pipeline.totalRedactedSecrets && pipeline.totalRedactedSecrets > 0)
  )

  return (
    <div className="shrink-0 space-y-1 px-3 pb-2 tabular-nums">
      <div className="flex items-center gap-2">
        <div className="flex shrink-0 items-baseline gap-1">
          <span
            className="text-xs font-medium text-foreground"
            title={`${formatTokens(estimatedInput)} estimated input tokens`}
          >
            {formatCompactTokens(estimatedInput)}
          </span>
          {budget !== undefined ? (
            <>
              <span className="text-[11px] text-text-tertiary">
                / {formatCompactTokens(budget)}
              </span>
              <span className={cn('text-[11px] font-medium', budgetPctClass)}>
                {formatPercent(estimatedInput, budget)}
              </span>
            </>
          ) : (
            <span className="text-[11px] text-text-tertiary">est. tokens</span>
          )}
        </div>

        {meterScale > 0 && bucketRows.length > 0 && (
          <div
            aria-label="Step context token breakdown"
            className={cn(
              'relative flex h-1.5 min-w-10 flex-1 overflow-hidden rounded-full bg-border-subtle',
              isOverflowing && 'ring-1 ring-destructive/65'
            )}
            role="img"
          >
            {bucketRows.map((bucket) => (
              <span
                key={bucket.key}
                className={`min-w-px ${bucket.swatchClass}`}
                style={{ width: `${Math.min(100, (bucket.tokens / barDenominator) * 100)}%` }}
                title={`${bucket.label}: ${formatTokens(bucket.tokens)} tokens`}
              />
            ))}
            {budget !== undefined &&
              thresholdTicks
                .filter((tick) => tick.isAutoCompact)
                .map((tick) => (
                  <span
                    key={tick.pct}
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 w-0.5 bg-warning/90"
                    style={{ left: `${tick.pct}%` }}
                    title={tick.label}
                  />
                ))}
          </div>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {cachedPct !== null && (
            <span
              className="text-[11px] font-medium text-success"
              title={
                reportedInputTotal !== null
                  ? `${formatTokens(reportedInputTotal)} provider-reported input tokens`
                  : undefined
              }
            >
              {cachedPct}% cached
            </span>
          )}
          <button
            aria-expanded={detailsOpen}
            className="inline-flex h-5 cursor-pointer items-center gap-0.5 rounded-sm px-1 text-[11px] text-text-tertiary transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none"
            type="button"
            onClick={() => setDetailsOpen((prev) => !prev)}
          >
            <span>Details</span>
            <ChevronDownIcon
              aria-hidden="true"
              className={cn(
                'size-3 transition-transform duration-150 motion-reduce:transition-none',
                detailsOpen && 'rotate-180'
              )}
            />
          </button>
        </div>
      </div>

      {hasStatusLine && (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-text-tertiary">
          {pipeline.budgetExceeded && (
            <span className="font-medium text-destructive">Budget exceeded</span>
          )}
          {stepDiff && (
            <span className={stepDiff.tokenDelta < 0 ? 'text-success' : 'text-text-secondary'}>
              {formatSignedCompactTokens(stepDiff.tokenDelta)} vs Step {stepDiff.previousStepIndex}
            </span>
          )}
          {pipeline.firstDivergenceIndex !== null ? (
            <span className="text-warning">Diverged at #{pipeline.firstDivergenceIndex}</span>
          ) : (
            stepDiff?.divergenceReason && (
              <span className="text-warning">{stepDiff.divergenceReason}</span>
            )
          )}
          {hasThinkingOverride && pipeline.thinkingEffortOriginal && (
            <span className="text-text-secondary">
              Thinking: {pipeline.thinkingEffort} (from {pipeline.thinkingEffortOriginal})
            </span>
          )}
          {pipeline.idleTtlExpired && <span className="text-warning">Idle-TTL sweep</span>}
          {pipeline.toolsDigestChanged && (
            <span className="text-warning">Tools digest changed</span>
          )}
          {pipeline.toolsPinnedForCache && <span>Tools pinned</span>}
          {pipeline.reclaimedObservationTokens > 0 && (
            <span className="text-success">
              -{formatCompactTokens(pipeline.reclaimedObservationTokens)} reclaimed
            </span>
          )}
          {pipeline.totalRedactedSecrets && pipeline.totalRedactedSecrets > 0 ? (
            <span className="inline-flex items-center gap-1 text-warning">
              <ShieldCheckIcon aria-hidden="true" className="size-3 shrink-0" />
              <span>{pipeline.totalRedactedSecrets} secrets redacted</span>
            </span>
          ) : null}
        </div>
      )}

      {detailsOpen && (
        <div className="space-y-2 border-t border-border-hairline pt-2 text-[11px] text-text-secondary">
          {detail.userPromptPreview && (
            <p className="line-clamp-2 text-text-tertiary" title={detail.userPromptPreview}>
              {detail.userPromptPreview}
            </p>
          )}
          {bucketRows.length > 0 && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {bucketRows.map((bucket) => (
                <span key={bucket.key} className="inline-flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className={`size-2 shrink-0 rounded-full ${bucket.swatchClass}`}
                  />
                  <span>{bucket.label}</span>
                  <span className="text-text-tertiary">{formatTokens(bucket.tokens)}</span>
                </span>
              ))}
            </div>
          )}

          {(reportedInputTotal !== null || contextWindow !== undefined || detail.modelId) && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-text-tertiary">
              {detail.modelId && (
                <span className="font-mono text-foreground">{detail.modelId}</span>
              )}
              {contextWindow !== undefined && (
                <span>window {formatCompactTokens(contextWindow)}</span>
              )}
              {reportedInputTotal !== null && (
                <span title={`${formatTokens(reportedInputTotal)} provider-reported input tokens`}>
                  {formatCompactTokens(reportedInputTotal)} in
                </span>
              )}
              {reportedUsage?.outputTokens !== null &&
                reportedUsage?.outputTokens !== undefined && (
                  <span>{formatCompactTokens(reportedUsage.outputTokens)} out</span>
                )}
              {calibrationResidual && <span>{calibrationResidual}</span>}
            </div>
          )}

          {budget !== undefined && (
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-text-tertiary">
              <span>70% meter / 75% P1 / 85% snip / 90% fold</span>
              {autoCompactPct !== null && (
                <span className="text-warning">Auto-compact {autoCompactPct}%</span>
              )}
            </div>
          )}

          <p className="text-text-tertiary">{metaSegments.join(' / ')}</p>
        </div>
      )}
    </div>
  )
}

export type { StepNavigationResult }
export { BudgetPressureMeter, StepTrajectorySparkline, useStepNavigation }
