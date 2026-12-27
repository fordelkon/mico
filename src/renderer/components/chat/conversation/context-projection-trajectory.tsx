import type { ContextProjectionStepSummary } from '@mico/protocol'
import { isEditableElement } from '@renderer/lib'
import * as React from 'react'
import {
  formatCompactTokens,
  getStepReportedInputTotal,
  sortStepsChronologically,
  toStepKey
} from './context-projection-shared'
import { BudgetPressureMeter } from './inspector/budget-pressure-meter'

const CHART_HEIGHT = 40
const PLOT_TOP = 7
const PLOT_BOTTOM = 36
const PLOT_HEIGHT = PLOT_BOTTOM - PLOT_TOP
const BAR_SLOT_WIDTH = 18
const BAR_WIDTH = 12
const MIN_CHART_WIDTH = 144
const THRESHOLD_LABEL_GUTTER = 24

interface StepNavigationResult {
  readonly orderedSteps: readonly ContextProjectionStepSummary[]
  readonly currentIndex: number
  readonly prevStep: ContextProjectionStepSummary | null
  readonly nextStep: ContextProjectionStepSummary | null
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
      if (isEditableElement(event.target)) return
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
  const barRefs = React.useRef<Map<string, SVGGElement | null>>(new Map())
  const currentIndex = orderedSteps.findIndex(
    (item) => item.runId === selectedStep.runId && item.stepIndex === selectedStep.stepIndex
  )

  if (orderedSteps.length === 0) return null

  const focusableIndex = currentIndex >= 0 ? currentIndex : orderedSteps.length - 1
  const focusAndSelect = (targetIndex: number): void => {
    const target = orderedSteps[targetIndex]
    if (!target) return
    onSelectStep(target)
    barRefs.current.get(toStepKey(target))?.focus()
  }

  const fallbackPeak = orderedSteps.reduce((max, item) => {
    const total = getStepReportedInputTotal(item) ?? item.estimatedInputTokens ?? 0
    return Math.max(max, total)
  }, 1)

  const plotRight = Math.max(orderedSteps.length * BAR_SLOT_WIDTH + 8, MIN_CHART_WIDTH)
  const chartWidth = plotRight + THRESHOLD_LABEL_GUTTER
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
        <div className="flex flex-wrap items-center gap-2.5 text-text-tertiary">
          <span className="inline-flex items-center gap-1">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-success/75" />
            <span>Cached</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-brand/80" />
            <span>New</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-(--ll-tangerine)" />
            <span>Compressed</span>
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
            x2={plotRight}
            y1={line75Y}
            y2={line75Y}
          />
          <line
            aria-hidden="true"
            className="stroke-warning/55"
            strokeDasharray="3 3"
            strokeWidth={1}
            x1={0}
            x2={plotRight}
            y1={line85Y}
            y2={line85Y}
          />
          <line
            aria-hidden="true"
            className="stroke-border-hairline"
            strokeWidth={1}
            x1={0}
            x2={plotRight}
            y1={PLOT_BOTTOM}
            y2={PLOT_BOTTOM}
          />
          <text
            aria-hidden="true"
            className="fill-warning/80 select-none font-mono text-[8px] tabular-nums"
            textAnchor="end"
            x={chartWidth - 1}
            y={10}
          >
            85%
          </text>
          <text
            aria-hidden="true"
            className="fill-text-tertiary select-none font-mono text-[8px] tabular-nums"
            textAnchor="end"
            x={chartWidth - 1}
            y={22}
          >
            75%
          </text>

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

            const stepKey = toStepKey(item)

            return (
              <g
                ref={(node) => {
                  if (node) barRefs.current.set(stepKey, node)
                  else barRefs.current.delete(stepKey)
                }}
                key={stepKey}
                aria-label={barLabel}
                aria-selected={selected}
                className="cursor-pointer outline-none focus-visible:outline-2 focus-visible:outline-ring"
                role="option"
                tabIndex={idx === focusableIndex ? 0 : -1}
                onClick={() => onSelectStep(item)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    onSelectStep(item)
                  } else if (event.key === 'ArrowLeft' && idx > 0) {
                    event.preventDefault()
                    focusAndSelect(idx - 1)
                  } else if (event.key === 'ArrowRight' && idx < orderedSteps.length - 1) {
                    event.preventDefault()
                    focusAndSelect(idx + 1)
                  } else if (event.key === 'Home') {
                    event.preventDefault()
                    focusAndSelect(0)
                  } else if (event.key === 'End') {
                    event.preventDefault()
                    focusAndSelect(orderedSteps.length - 1)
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

export type { StepNavigationResult }
export { BudgetPressureMeter, StepTrajectorySparkline, useStepNavigation }
