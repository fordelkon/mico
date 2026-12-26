import type {
  ContextProjectionAuxiliaryStep,
  ContextProjectionCompactionDecision,
  ContextProjectionPipelineSummary
} from '@mico/protocol'
import { cn } from '@mico/ui/lib/utils'
import type * as React from 'react'
import {
  AUXILIARY_SOURCE_LABEL,
  COMPACTION_OUTCOME_META,
  formatCompactTokens,
  formatElapsed,
  formatTokens
} from '../context-projection-shared'
import { COMPACTION_OUTCOME_TEXT_CLASS } from './helpers'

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

export { AuxiliaryStepsSection, CompactionRoiSection, RuntimeGuardsSection }
