import type { ContextProjectionStepSummary } from '@mico/protocol'
import { EnsureTooltipProvider, Skeleton, Tooltip, TooltipContent, TooltipTrigger } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type { RunDiagnostics, SessionCacheDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { InfoIcon } from 'lucide-react'
import type * as React from 'react'
import {
  formatCompactTokens,
  formatElapsed,
  getStepReportedInputTotal,
  type SelectedStepKey,
  toStepKey
} from '../conversation/context-projection-shared'

const STEP_PILL_SCROLL_THRESHOLD = 6

interface RunStatusMeta {
  readonly label: string
  readonly className: string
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

export { RunsSkeleton, RunTurnCard, SessionCacheCoverageStrip }
