import {
  type ContextMeasurement,
  type ContextProjectionStepSummary,
  DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS,
  resolveModelInputLimit
} from '@mico/protocol'
import { Button, IconTooltipButton, Paper } from '@mico/ui'
import { getDesktopApi } from '@renderer/api'
import { useProviderLibraryState } from '@renderer/components/providers/provider-library'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { useSessionContextMeasurement } from '@renderer/stores'
import type { SessionContextProjections } from '@shared/ipc/schemas/context-projection'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { ChartPieIcon, ChevronDownIcon, LayersIcon, XIcon } from 'lucide-react'
import * as React from 'react'
import {
  ContextReportBreakdown,
  type ContextReportMeasurement,
  HistorySummary,
  InfoHint
} from './context-report-breakdown'

const number = new Intl.NumberFormat('en-US')

type PersistedProjectionState = {
  readonly conversationId: string
  readonly measurement: ContextReportMeasurement | null
  readonly diagnostics?: SessionDiagnostics
}

type InFlightProjectionRequest = {
  readonly conversationId: string
  readonly promise: Promise<SessionContextProjections>
}

type PersistedMeasurementResult = {
  readonly loading: boolean
  readonly measurement: ContextReportMeasurement | null
  readonly diagnostics?: SessionDiagnostics
}

type ContextReportProps = {
  readonly conversationId?: string
  readonly selectedModelEntryId?: string | null
  readonly measurement?: ContextMeasurement
  readonly isResponding?: boolean
  readonly onClose: () => void
  readonly onOpenInspector?: () => void
}

function share(part: number, total: number): string {
  if (!total) return '—'
  const percent = (part * 100) / total
  return percent > 0 && percent < 0.1 ? '<0.1%' : `${Number(percent.toFixed(1))}%`
}

function formatAutoSummarize(threshold: string | number): string {
  if (threshold === 'off') return 'Off'
  if (threshold === 'default') return 'Default'
  return `${threshold}%`
}

function computeStepCacheHitRate(step: ContextProjectionStepSummary): number | undefined {
  if (step.reportedInputTokens === null || step.reportedCachedInputTokens === null) {
    return undefined
  }
  const denominator =
    step.reportedInputTokens + step.reportedCachedInputTokens + (step.reportedCacheWriteTokens ?? 0)
  if (denominator <= 0) return undefined
  return Math.min(1, Math.max(0, step.reportedCachedInputTokens / denominator))
}

function synthesizeMeasurementFromStep(
  step: ContextProjectionStepSummary | undefined
): ContextReportMeasurement | null {
  if (!step || step.estimatedInputTokens === null) {
    return null
  }
  return {
    policyId: 'persisted-projection',
    estimatedInputTokens: step.estimatedInputTokens,
    applicationInputBudgetTokens: step.applicationInputBudgetTokens ?? undefined,
    contextWindow: step.contextWindow ?? undefined,
    maxTokens: step.maxTokens ?? undefined,
    breakdown: step.breakdown ?? undefined,
    shortenedToolResults: step.shortenedToolResults > 0 ? step.shortenedToolResults : undefined,
    archivedToolInputs: step.archivedToolInputs > 0 ? step.archivedToolInputs : undefined,
    cacheHitRate: computeStepCacheHitRate(step)
  }
}

function usePersistedContextMeasurement(
  conversationId: string | undefined,
  enabled: boolean
): PersistedMeasurementResult {
  const [state, setState] = React.useState<PersistedProjectionState | null>(null)
  const inFlightRef = React.useRef<InFlightProjectionRequest | null>(null)
  const hasContextProjections = Boolean(
    enabled && conversationId && getDesktopApi()?.sessions?.contextProjections
  )

  React.useEffect(() => {
    const sessionsApi = getDesktopApi()?.sessions
    if (!enabled || !conversationId || !sessionsApi?.contextProjections) return

    let active = true
    let requestPromise: Promise<SessionContextProjections>
    if (inFlightRef.current?.conversationId === conversationId) {
      requestPromise = inFlightRef.current.promise
    } else {
      requestPromise = sessionsApi.contextProjections(conversationId)
      inFlightRef.current = { conversationId, promise: requestPromise }
      void requestPromise.finally(() => {
        if (inFlightRef.current?.promise === requestPromise) {
          inFlightRef.current = null
        }
      })
    }

    void requestPromise.then(
      (result) => {
        if (!active) return
        setState({
          conversationId,
          measurement: synthesizeMeasurementFromStep(result.steps[0]),
          diagnostics: result.diagnostics
        })
      },
      () => {
        if (!active) return
        setState({
          conversationId,
          measurement: null,
          diagnostics: undefined
        })
      }
    )

    return () => {
      active = false
    }
  }, [enabled, conversationId, hasContextProjections])

  if (!hasContextProjections || !conversationId) {
    return { loading: false, measurement: null, diagnostics: undefined }
  }

  if (!state || state.conversationId !== conversationId) {
    return { loading: true, measurement: null, diagnostics: undefined }
  }

  return {
    loading: false,
    measurement: state.measurement,
    diagnostics: state.diagnostics
  }
}

const ContextReport = React.memo(function ContextReport({
  conversationId,
  selectedModelEntryId,
  measurement,
  isResponding,
  onClose,
  onOpenInspector
}: ContextReportProps): React.JSX.Element {
  const [expanded, setExpanded] = React.useState(true)
  const { library } = useProviderLibraryState()
  const { value: preferences } = usePreferences('desktop')
  const storeMeasurement = useSessionContextMeasurement(conversationId)
  const liveMeasurement = storeMeasurement ?? measurement
  const persisted = usePersistedContextMeasurement(
    conversationId,
    liveMeasurement === undefined && !isResponding
  )
  const effectiveMeasurement: ContextReportMeasurement | undefined =
    liveMeasurement ?? persisted.measurement ?? undefined
  const isPersistedMeasurement = liveMeasurement === undefined && effectiveMeasurement !== undefined
  const modelId =
    effectiveMeasurement?.modelEntryId ?? selectedModelEntryId ?? library.selectedModelId
  const model = library.models.find((entry) => entry.id === modelId)
  const windowSize = effectiveMeasurement
    ? effectiveMeasurement.contextWindow
    : model?.parameters?.contextWindow
  const maxTokens = effectiveMeasurement
    ? effectiveMeasurement.maxTokens
    : model?.parameters?.maxTokens
  const budget = effectiveMeasurement
    ? effectiveMeasurement.applicationInputBudgetTokens
    : model
      ? (resolveModelInputLimit(windowSize, maxTokens) ?? DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS)
      : undefined
  const total = windowSize ?? budget
  const input = effectiveMeasurement?.estimatedInputTokens
  const fallbackTotal = windowSize ?? budget ?? 0
  const fallbackReserved = windowSize && budget ? Math.max(0, windowSize - budget) : 0
  const threshold = preferences?.autoCompaction
  const estimateNote = effectiveMeasurement?.schemaTruncated
    ? 'Estimated tokens; excludes hidden state. Covers only part of the tool definitions.'
    : 'Estimated tokens; excludes hidden state.'

  return (
    <section
      aria-label="Context usage"
      className="mx-auto w-full max-w-(--chat-column-max-width,48rem) shrink-0 pb-3 text-xs leading-relaxed tabular-nums text-text-primary"
    >
      <Paper
        className="w-full rounded-xl px-4 py-3"
        ink={false}
        radius={12}
        shadow="hair"
        stock="slip"
      >
        <div className="flex items-center gap-2">
          <Button
            ink={false}
            type="button"
            aria-expanded={expanded}
            className="h-auto min-w-0 flex-1 flex-wrap justify-start gap-2 p-0 text-[13px] hover:bg-transparent active:scale-100"
            variant="ghost"
            onClick={() => setExpanded(!expanded)}
          >
            <ChartPieIcon aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
            <span>Context usage</span>
            {input !== undefined && (
              <span className="ml-auto text-xs font-normal text-text-secondary">
                ~{number.format(input)}
                {total ? ` / ${number.format(total)} (${share(input, total)})` : ' tokens'}
              </span>
            )}
            <ChevronDownIcon
              aria-hidden="true"
              className={
                expanded
                  ? 'size-3.5 shrink-0 rotate-180 text-text-tertiary transition-transform duration-150 motion-reduce:transition-none'
                  : 'size-3.5 shrink-0 text-text-tertiary transition-transform duration-150 motion-reduce:transition-none'
              }
            />
          </Button>
          {onOpenInspector && (
            <Button
              className="h-6 gap-1 px-2 text-[11px] font-normal text-text-secondary"
              ink={false}
              size="xs"
              type="button"
              variant="ghost"
              onClick={onOpenInspector}
            >
              <LayersIcon aria-hidden="true" className="size-3" />
              Inspect context
            </Button>
          )}
          <IconTooltipButton
            className="size-6 rounded-md text-text-tertiary hover:bg-surface-hover hover:text-text-primary"
            icon={<XIcon aria-hidden="true" className="size-3" />}
            ink={false}
            label="Close context"
            size="icon-xs"
            tooltip="Close context"
            type="button"
            onClick={onClose}
          />
        </div>
        {expanded && (
          <div className="mt-2.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-text-secondary">
              <span className="inline-flex items-center gap-1">
                {liveMeasurement
                  ? 'Last request'
                  : isPersistedMeasurement
                    ? 'Saved snapshot'
                    : 'Selected model'}
                {effectiveMeasurement && (
                  <InfoHint label="About token estimates" text={estimateNote} />
                )}
              </span>
              {model && <span className="min-w-0 truncate text-text-primary">{model.name}</span>}
            </div>
            {effectiveMeasurement ? (
              <>
                {isPersistedMeasurement && conversationId && !isResponding && (
                  <HistorySummary
                    conversationId={conversationId}
                    prefetchedReport={persisted.diagnostics}
                  />
                )}
                <ContextReportBreakdown measurement={effectiveMeasurement} />
                {threshold && (
                  <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 border-t border-border-hairline pt-2 text-[11px] text-text-tertiary">
                    <dt>Auto-summarize</dt>
                    <dd className="text-right text-text-secondary">
                      {formatAutoSummarize(threshold)}
                    </dd>
                  </dl>
                )}
              </>
            ) : persisted.loading ? (
              <p className="text-text-secondary">Reading session history…</p>
            ) : (
              <>
                {conversationId && !isResponding && (
                  <HistorySummary
                    conversationId={conversationId}
                    prefetchedReport={persisted.diagnostics}
                  />
                )}
                {fallbackTotal > 0 && (
                  <div
                    role="img"
                    aria-label="Context capacity overview"
                    className="flex h-2 overflow-hidden rounded-full bg-border-subtle/75"
                  >
                    {fallbackReserved > 0 && (
                      <span
                        title={`Reserved for output: ${number.format(fallbackReserved)} tokens`}
                        className="ml-auto bg-text-tertiary/45"
                        style={{ width: `${(fallbackReserved / fallbackTotal) * 100}%` }}
                      />
                    )}
                  </div>
                )}
                {(budget || windowSize || maxTokens || threshold) && (
                  <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 border-t border-border-hairline pt-2 text-text-secondary">
                    {budget && (
                      <>
                        <dt>Input budget</dt>
                        <dd className="text-right">{number.format(budget)} tokens</dd>
                      </>
                    )}
                    {windowSize && (
                      <>
                        <dt>Context window</dt>
                        <dd className="text-right">{number.format(windowSize)} tokens</dd>
                      </>
                    )}
                    {maxTokens && (
                      <>
                        <dt>Max output</dt>
                        <dd className="text-right">{number.format(maxTokens)} tokens</dd>
                      </>
                    )}
                    {threshold && (
                      <>
                        <dt>Auto-summarize</dt>
                        <dd className="text-right">{formatAutoSummarize(threshold)}</dd>
                      </>
                    )}
                  </dl>
                )}
                <p className="text-text-secondary">
                  {isResponding
                    ? 'Waiting for the first input estimate…'
                    : !model && !conversationId
                      ? 'Select a model to see its input budget. Send a message to see the breakdown.'
                      : 'No request estimate is available yet. Send a message to see the breakdown.'}
                </p>
              </>
            )}
          </div>
        )}
      </Paper>
    </section>
  )
})

export { ContextReport }
