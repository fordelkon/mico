import type { ContextProjectionAuxiliaryStep, ContextProjectionSnapshot } from '@mico/protocol'
import { cn } from '@mico/ui/lib/utils'
import { ArrowUpRightIcon, TriangleAlertIcon } from 'lucide-react'
import * as React from 'react'
import {
  DECISION_STATUS_META,
  formatBytes,
  formatCalibrationResidual,
  formatTokens,
  formatWireProtocol,
  getUsageReportedInputTotal,
  TRANSFORM_LABEL
} from '../context-projection-shared'
import { DECISION_STATUS_TEXT_CLASS } from './helpers'
import {
  AuxiliaryStepsSection,
  CompactionRoiSection,
  RuntimeGuardsSection
} from './pipeline-sections'

const InspectorPipelineTab = React.memo(function InspectorPipelineTab({
  detail,
  auxiliarySteps,
  onJumpToBlock
}: {
  detail: ContextProjectionSnapshot
  auxiliarySteps?: readonly ContextProjectionAuxiliaryStep[]
  onJumpToBlock: (blockIndex: number) => void
}): React.JSX.Element {
  const { measurement, pipeline, decisions, tools, blocks, reportedUsage } = detail
  const sortedDecisions = React.useMemo(
    () =>
      decisions.toSorted(
        (left, right) =>
          DECISION_STATUS_META[left.status].order - DECISION_STATUS_META[right.status].order
      ),
    [decisions]
  )
  const processedParts = React.useMemo(
    () =>
      blocks.flatMap((block) =>
        block.parts
          .filter((part) => part.transforms.length > 0)
          .map((part, partIdx) => ({
            key: `${block.index}-${partIdx}-${part.toolCallId ?? part.type}`,
            blockIndex: block.index,
            blockLabel: block.label,
            part
          }))
      ),
    [blocks]
  )

  // Honest Anthropic breakpoint list: include system/tools[last] only when actually present.
  const anthropicBreakpointTokens = React.useMemo(() => {
    const tokens: string[] = []
    if (
      pipeline.anthropicCacheBreakpointIndices &&
      pipeline.anthropicCacheBreakpointIndices.length > 0
    ) {
      if (blocks.some((block) => block.role === 'system')) {
        tokens.push('system')
      }
      if (tools.length > 0) {
        tokens.push('tools[last]')
      }
      for (const idx of pipeline.anthropicCacheBreakpointIndices) {
        tokens.push(`#${idx}`)
      }
    }
    return tokens
  }, [blocks, pipeline.anthropicCacheBreakpointIndices, tools.length])

  const reportedInputTotal = getUsageReportedInputTotal(reportedUsage)
  const calibrationResidual =
    reportedInputTotal !== null
      ? formatCalibrationResidual(measurement.estimatedInputTokens, reportedInputTotal)
      : null

  return (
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
            {(measurement.guidanceDiagnostics.recommendedMaxBytes / 1024).toFixed(0)} KiB). Trim
            verbose directory listings and move reference notes into skills.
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
                    <span className="text-xs font-medium text-foreground">{decision.label}</span>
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
            No tool observations were capped, crushed, snipped, folded, or archived on this step.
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
                    onClick={() => onJumpToBlock(blockIndex)}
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
                          {formatBytes(part.rawBytes)} &rarr; {formatBytes(part.projectedBytes)}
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
  )
})

export { InspectorPipelineTab }
