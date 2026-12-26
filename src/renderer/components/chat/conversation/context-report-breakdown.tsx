import type { ContextMeasurement } from '@mico/protocol'
import { Button, EnsureTooltipProvider, Tooltip, TooltipContent, TooltipTrigger } from '@mico/ui'
import { getDesktopApi } from '@renderer/api'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { ChevronDownIcon, InfoIcon, TriangleAlertIcon } from 'lucide-react'
import * as React from 'react'
import { PROJECTION_BUCKETS } from './context-projection-shared'

const VISIBLE_TOOLS_CAP = 5
const numberFormat = new Intl.NumberFormat('en-US')

type ContextReportMeasurement = Omit<ContextMeasurement, 'policyId'> & {
  readonly policyId: ContextMeasurement['policyId'] | 'persisted-projection'
}

type InfoHintProps = {
  readonly label: string
  readonly text: string
}

type HistorySummaryProps = {
  readonly conversationId: string
  readonly prefetchedReport?: SessionDiagnostics
}

type ToolDetailsProps = {
  readonly label: string
  readonly swatchClass: string
  readonly tokens: number
  readonly shareLabel: string
  readonly tools: NonNullable<ContextMeasurement['toolDefinitions']>
}

type BreakdownProps = {
  readonly measurement: ContextReportMeasurement
}

function formatShare(part: number, total: number): string {
  if (!total) return '—'
  const percent = (part * 100) / total
  return percent > 0 && percent < 0.1 ? '<0.1%' : `${Number(percent.toFixed(1))}%`
}

function InfoHint({ label, text }: InfoHintProps): React.JSX.Element {
  return (
    <EnsureTooltipProvider delayDuration={300} disableHoverableContent>
      <Tooltip disableHoverableContent>
        <TooltipTrigger asChild>
          <button
            aria-label={label}
            className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-text-tertiary transition-colors hover:text-text-secondary focus-visible:outline-2 focus-visible:outline-ring"
            type="button"
          >
            <InfoIcon aria-hidden="true" className="size-3" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={6}>
          {text}
        </TooltipContent>
      </Tooltip>
    </EnsureTooltipProvider>
  )
}

function HistorySummary({
  conversationId,
  prefetchedReport
}: HistorySummaryProps): React.JSX.Element {
  const [attempt, setAttempt] = React.useState(0)
  const [state, setState] = React.useState<{
    readonly conversationId: string
    readonly attempt: number
    readonly report: SessionDiagnostics | null
  } | null>(null)

  React.useEffect(() => {
    if (prefetchedReport) return
    let active = true
    const sessionsApi = getDesktopApi()?.sessions
    if (!sessionsApi?.diagnostics) {
      queueMicrotask(() => {
        if (active) setState({ conversationId, attempt, report: null })
      })
      return () => {
        active = false
      }
    }
    void sessionsApi.diagnostics(conversationId).then(
      (report) => {
        if (active) setState({ conversationId, attempt, report })
      },
      () => {
        if (active) setState({ conversationId, attempt, report: null })
      }
    )
    return () => {
      active = false
    }
  }, [conversationId, attempt, prefetchedReport])

  const report =
    prefetchedReport ??
    (state && state.conversationId === conversationId && state.attempt === attempt
      ? state.report
      : undefined)

  if (report === undefined) {
    return <p className="text-text-secondary">Reading session history…</p>
  }

  if (report === null) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-text-secondary">
        <p>Could not read session history.</p>
        <Button
          ink={false}
          size="xs"
          type="button"
          variant="ghost"
          onClick={() => setAttempt((count) => count + 1)}
        >
          Retry
        </Button>
      </div>
    )
  }

  return (
    <div className="flex flex-wrap items-center gap-x-3 text-text-secondary">
      <span>
        {report.turns} {report.turns === 1 ? 'message' : 'messages'}
      </span>
      {report.checkpoints > 0 && (
        <span>
          {report.checkpoints} {report.checkpoints === 1 ? 'summary' : 'summaries'}
        </span>
      )}
    </div>
  )
}

function ToolDetails({
  label,
  swatchClass,
  tokens,
  shareLabel,
  tools
}: ToolDetailsProps): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const [showAll, setShowAll] = React.useState(false)
  const toolTokens = tools.reduce((sum, tool) => sum + tool.tokens, 0)
  const sortedTools = React.useMemo(() => tools.toSorted((a, b) => b.tokens - a.tokens), [tools])
  const hasMore = sortedTools.length > VISIBLE_TOOLS_CAP
  const visibleTools = showAll ? sortedTools : sortedTools.slice(0, VISIBLE_TOOLS_CAP)

  return (
    <div className="col-span-3 min-w-0">
      <button
        aria-expanded={open}
        className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto_3.5rem] items-center gap-x-3 rounded-md py-0.5 text-left transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-ring"
        type="button"
        onClick={() => setOpen((current) => !current)}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span aria-hidden="true" className={`size-2.5 shrink-0 rounded-[3px] ${swatchClass}`} />
          <span className="truncate">{label}</span>
          <ChevronDownIcon
            aria-hidden="true"
            className={
              open
                ? 'size-3.5 shrink-0 rotate-180 text-text-tertiary transition-transform duration-150 motion-reduce:transition-none'
                : 'size-3.5 shrink-0 text-text-tertiary transition-transform duration-150 motion-reduce:transition-none'
            }
          />
        </span>
        <span className="text-right">{numberFormat.format(tokens)}</span>
        <span className="text-right text-text-tertiary">{shareLabel}</span>
      </button>
      {open && (
        <div className="mt-1 pl-4.5">
          <dl className="grid grid-cols-[minmax(0,1fr)_auto_3.5rem] gap-x-3 gap-y-0.5 text-[11px] text-text-secondary">
            <dt className="truncate">System prompt</dt>
            <dd className="text-right">{numberFormat.format(tokens - toolTokens)}</dd>
            <dd aria-hidden="true" />
            {visibleTools.map((tool) => (
              <React.Fragment key={tool.name}>
                <dt className="truncate font-mono" title={tool.name}>
                  {tool.name}
                </dt>
                <dd className="text-right">{numberFormat.format(tool.tokens)}</dd>
                <dd aria-hidden="true" />
              </React.Fragment>
            ))}
          </dl>
          {hasMore && (
            <Button
              className="mt-1 -ml-2 text-[11px] text-text-secondary"
              ink={false}
              size="xs"
              type="button"
              variant="ghost"
              onClick={() => setShowAll((current) => !current)}
            >
              {showAll ? 'Show less' : 'Show more'}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

function ContextReportBreakdown({ measurement }: BreakdownProps): React.JSX.Element {
  const {
    breakdown,
    estimatedInputTokens: input,
    applicationInputBudgetTokens: budget,
    contextWindow,
    shortenedToolResults,
    archivedToolInputs,
    cacheHitRate,
    guidanceDiagnostics
  } = measurement
  const total = contextWindow ?? budget ?? input
  const parts = breakdown
    ? PROJECTION_BUCKETS.map(({ key, label, swatchClass }) => ({
        key,
        label,
        swatchClass,
        tokens: breakdown[key] ?? 0
      })).filter(({ tokens }) => tokens > 0)
    : [{ key: 'input', label: 'Estimated input', swatchClass: 'bg-brand', tokens: input }]
  const free = budget === undefined ? undefined : Math.max(0, budget - input)
  const reserved = contextWindow && budget ? Math.max(0, contextWindow - budget) : 0
  const hasSummaryRows = reserved > 0 || free !== undefined || cacheHitRate !== undefined

  return (
    <>
      {total > 0 && (
        <div
          role="img"
          aria-label="Context token breakdown"
          className="flex h-2.5 overflow-hidden rounded-full bg-border-subtle/75"
        >
          {parts.map(({ key, label, tokens, swatchClass }) => (
            <span
              key={key}
              data-bucket={key}
              title={`${label}: ${numberFormat.format(tokens)} tokens`}
              className={`min-w-[3px] ${swatchClass}`}
              style={{ width: `${(tokens / total) * 100}%` }}
            />
          ))}
          {reserved > 0 && (
            <span
              title={`Reserved for output: ${numberFormat.format(reserved)} tokens`}
              className="ml-auto bg-text-tertiary/45"
              style={{ width: `${(reserved / total) * 100}%` }}
            />
          )}
        </div>
      )}
      <ul className="space-y-1">
        {parts.map(({ key, label, swatchClass, tokens }) => (
          <li key={key} className="grid grid-cols-[minmax(0,1fr)_auto_3.5rem] items-center gap-x-3">
            {key === 'systemAndTools' && measurement.toolDefinitions?.length ? (
              <ToolDetails
                label={label}
                swatchClass={swatchClass}
                tokens={tokens}
                shareLabel={formatShare(tokens, total)}
                tools={measurement.toolDefinitions}
              />
            ) : (
              <>
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden="true"
                    className={`size-2.5 shrink-0 rounded-[3px] ${swatchClass}`}
                  />
                  <span className="truncate">{label}</span>
                </span>
                <span className="text-right">{numberFormat.format(tokens)}</span>
                <span className="text-right text-text-tertiary">{formatShare(tokens, total)}</span>
              </>
            )}
          </li>
        ))}
      </ul>
      {hasSummaryRows && (
        <dl className="grid grid-cols-[minmax(0,1fr)_auto_3.5rem] items-center gap-x-3 gap-y-1 border-t border-border-hairline pt-2 text-text-secondary">
          {reserved > 0 && (
            <>
              <dt className="flex items-center gap-2">
                <span
                  className="size-2.5 shrink-0 rounded-[3px] bg-text-tertiary/45"
                  aria-hidden="true"
                />
                Reserved for output
              </dt>
              <dd className="text-right">{numberFormat.format(reserved)}</dd>
              <dd className="text-right text-text-tertiary">{formatShare(reserved, total)}</dd>
            </>
          )}
          {free !== undefined && (
            <>
              <dt className="flex items-center gap-2">
                <span
                  className="size-2.5 shrink-0 rounded-[3px] bg-border-subtle/75 ring-1 ring-inset ring-border-hairline"
                  aria-hidden="true"
                />
                Free input space
              </dt>
              <dd className="text-right">{numberFormat.format(free)}</dd>
              <dd className="text-right text-text-tertiary">{formatShare(free, total)}</dd>
            </>
          )}
          {cacheHitRate !== undefined && (
            <>
              <dt className="flex items-center gap-1">
                Cached input
                <InfoHint label="About cached input" text="From the last reported request." />
              </dt>
              <dd aria-hidden="true" />
              <dd className="text-right">{Math.round(cacheHitRate * 100)}%</dd>
            </>
          )}
        </dl>
      )}
      {shortenedToolResults ? (
        <p className="text-text-secondary">
          {shortenedToolResults} tool {shortenedToolResults === 1 ? 'result' : 'results'} shortened.
        </p>
      ) : null}
      {archivedToolInputs ? (
        <p className="text-text-secondary">
          {archivedToolInputs} tool {archivedToolInputs === 1 ? 'input' : 'inputs'} archived for
          this request.
        </p>
      ) : null}
      {guidanceDiagnostics?.exceedsRecommendedBytes && (
        <div role="note" className="flex items-start gap-2 text-warning">
          <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span>
            AGENTS.md is {(guidanceDiagnostics.rootBytes / 1024).toFixed(1)} KiB (recommended &lt;={' '}
            {(guidanceDiagnostics.recommendedMaxBytes / 1024).toFixed(0)} KiB). Trim verbose
            directory listings and move reference notes into skills.
          </span>
        </div>
      )}
    </>
  )
}

export { ContextReportBreakdown, type ContextReportMeasurement, HistorySummary, InfoHint }
