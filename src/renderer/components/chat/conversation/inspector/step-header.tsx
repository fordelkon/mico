import type { ContextProjectionStepSummary } from '@mico/protocol'
import { Button, IconTooltipButton, Skeleton, Spinner } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import {
  BarChart2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  Minimize2Icon,
  RefreshCwIcon
} from 'lucide-react'
import type * as React from 'react'
import { formatTokens } from '../context-projection-shared'
import { CopyIconButton } from './copy-buttons'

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

export { LegacyStepFallback, ProjectionDetailSkeleton, StepHeaderBar }
