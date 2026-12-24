import {
  type ContextMeasurement,
  type ContextTokenBreakdown,
  DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS,
  resolveModelInputLimit
} from '@mico/coding-agent/contracts'
import { Button, EnsureTooltipProvider, Tooltip, TooltipContent, TooltipTrigger } from '@mico/ui'
import { useProviderLibraryState } from '@renderer/components/providers/provider-library'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { ChevronDownIcon, InfoIcon, TriangleAlertIcon, XIcon } from 'lucide-react'
import * as React from 'react'

type BreakdownBucketDescriptor = {
  readonly key: keyof ContextTokenBreakdown
  readonly label: string
  readonly swatchClass: string
}

const VISIBLE_TOOLS_CAP = 5

/**
 * Non-status Looseleaf swatch tokens for the context breakdown waterfall.
 * Every fill resolves through Mico semantic tokens or light/dark-calibrated `--ll-*` accents
 * so light, dark, and theme presets stay legible without hardcoded hex literals.
 */
const BREAKDOWN_BUCKETS: readonly BreakdownBucketDescriptor[] = [
  { key: 'systemAndTools', label: 'System & tools', swatchClass: 'bg-brand' },
  { key: 'workspaceGuidance', label: 'Workspace instructions', swatchClass: 'bg-(--ll-grass)' },
  {
    key: 'skillsAndMcpCatalog',
    label: 'Skills & integrations',
    swatchClass: 'bg-(--ll-teal)'
  },
  { key: 'recalledMemory', label: 'Memory', swatchClass: 'bg-(--ll-grape)' },
  {
    key: 'compactionCheckpoint',
    label: 'Conversation summary',
    swatchClass: 'bg-(--ll-bubblegum)'
  },
  { key: 'conversationText', label: 'Conversation', swatchClass: 'bg-(--ll-sky)' },
  { key: 'toolObservations', label: 'Tool outputs', swatchClass: 'bg-(--ll-tangerine)' },
  { key: 'reasoning', label: 'Thinking', swatchClass: 'bg-text-tertiary' }
]

const number = new Intl.NumberFormat('en-US')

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

function InfoHint({ label, text }: { label: string; text: string }): React.JSX.Element {
  return (
    <EnsureTooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            aria-label={label}
            className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-text-tertiary transition-colors hover:text-text-secondary focus-visible:outline-2 focus-visible:outline-ring"
            type="button"
          >
            <InfoIcon aria-hidden="true" className="size-3" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="top">{text}</TooltipContent>
      </Tooltip>
    </EnsureTooltipProvider>
  )
}

function HistorySummary({ conversationId }: { conversationId: string }): React.JSX.Element {
  const [attempt, setAttempt] = React.useState(0)
  const [state, setState] = React.useState<{
    conversationId: string
    attempt: number
    report: SessionDiagnostics | null
  } | null>(null)

  React.useEffect(() => {
    let active = true
    void window.api.sessions.diagnostics(conversationId).then(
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
  }, [conversationId, attempt])

  const report =
    state && state.conversationId === conversationId && state.attempt === attempt
      ? state.report
      : undefined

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
}: {
  label: string
  swatchClass: string
  tokens: number
  shareLabel: string
  tools: NonNullable<ContextMeasurement['toolDefinitions']>
}): React.JSX.Element {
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
          <span aria-hidden="true" className={`size-2.5 shrink-0 rounded-none ${swatchClass}`} />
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
        <span className="text-right">{number.format(tokens)}</span>
        <span className="text-right text-text-tertiary">{shareLabel}</span>
      </button>
      {open && (
        <div className="mt-1 pl-4.5">
          <dl className="grid grid-cols-[minmax(0,1fr)_auto_3.5rem] gap-x-3 gap-y-0.5 text-[11px] text-text-secondary">
            <dt className="truncate">System prompt</dt>
            <dd className="text-right">{number.format(tokens - toolTokens)}</dd>
            <dd aria-hidden="true" />
            {visibleTools.map((tool) => (
              <React.Fragment key={tool.name}>
                <dt className="truncate font-mono" title={tool.name}>
                  {tool.name}
                </dt>
                <dd className="text-right">{number.format(tool.tokens)}</dd>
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

function Breakdown({ measurement }: { measurement: ContextMeasurement }): React.JSX.Element {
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
    ? BREAKDOWN_BUCKETS.map(({ key, label, swatchClass }) => ({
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
          className="flex h-2 overflow-hidden rounded-none bg-surface-well-strong"
        >
          {parts.map(({ key, label, tokens, swatchClass }) => (
            <span
              key={key}
              data-bucket={key}
              title={`${label}: ${number.format(tokens)} tokens`}
              className={`min-w-px ${swatchClass}`}
              style={{ width: `${(tokens / total) * 100}%` }}
            />
          ))}
          {reserved > 0 && (
            <span
              className="ml-auto bg-text-tertiary/50"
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
                shareLabel={share(tokens, total)}
                tools={measurement.toolDefinitions}
              />
            ) : (
              <>
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden="true"
                    className={`size-2.5 shrink-0 rounded-none ${swatchClass}`}
                  />
                  <span className="truncate">{label}</span>
                </span>
                <span className="text-right">{number.format(tokens)}</span>
                <span className="text-right text-text-tertiary">{share(tokens, total)}</span>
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
                  className="size-2.5 shrink-0 rounded-none bg-text-tertiary/50"
                  aria-hidden="true"
                />
                Reserved for output
              </dt>
              <dd className="text-right">{number.format(reserved)}</dd>
              <dd className="text-right text-text-tertiary">{share(reserved, total)}</dd>
            </>
          )}
          {free !== undefined && (
            <>
              <dt className="flex items-center gap-2">
                <span
                  className="size-2.5 shrink-0 rounded-none bg-surface-well-strong ring-1 ring-inset ring-border-hairline"
                  aria-hidden="true"
                />
                Free input space
              </dt>
              <dd className="text-right">{number.format(free)}</dd>
              <dd className="text-right text-text-tertiary">{share(free, total)}</dd>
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

function ContextReport({
  conversationId,
  selectedModelEntryId,
  measurement,
  isResponding,
  onClose
}: {
  conversationId?: string
  selectedModelEntryId?: string | null
  measurement?: ContextMeasurement
  isResponding?: boolean
  onClose: () => void
}): React.JSX.Element {
  const [expanded, setExpanded] = React.useState(true)
  const { library } = useProviderLibraryState()
  const { value: preferences } = usePreferences('desktop')
  const modelId = measurement?.modelEntryId ?? selectedModelEntryId ?? library.selectedModelId
  const model = library.models.find((entry) => entry.id === modelId)
  const windowSize = measurement ? measurement.contextWindow : model?.parameters?.contextWindow
  const maxTokens = measurement ? measurement.maxTokens : model?.parameters?.maxTokens
  const budget = measurement
    ? measurement.applicationInputBudgetTokens
    : model
      ? (resolveModelInputLimit(windowSize, maxTokens) ?? DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS)
      : undefined
  const total = windowSize ?? budget
  const input = measurement?.estimatedInputTokens
  const threshold = preferences?.autoCompaction
  const estimateNote = measurement?.schemaTruncated
    ? 'Estimated tokens; excludes hidden state. Covers only part of the tool definitions.'
    : 'Estimated tokens; excludes hidden state.'

  return (
    <section
      aria-label="Context usage"
      className="mx-auto w-full max-w-(--chat-column-max-width,48rem) shrink-0 pb-3 text-xs leading-relaxed tabular-nums text-text-primary"
    >
      <div className="w-full rounded-xl border border-border-subtle bg-surface-primary/85 px-4 py-3">
        <div className="flex items-center gap-2">
          <Button
            ink={false}
            type="button"
            aria-expanded={expanded}
            className="h-auto min-w-0 flex-1 flex-wrap justify-start gap-2 p-0 text-[13px] hover:bg-transparent"
            variant="ghost"
            onClick={() => setExpanded(!expanded)}
          >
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
          <Button
            ink={false}
            aria-label="Close context"
            className="size-6 text-text-tertiary"
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
          >
            <XIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
        {expanded && (
          <div className="mt-2.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-text-secondary">
              <span className="inline-flex items-center gap-1">
                {measurement ? 'Last request' : 'Selected model'}
                {measurement && <InfoHint label="About token estimates" text={estimateNote} />}
              </span>
              {model && <span className="min-w-0 truncate text-text-primary">{model.name}</span>}
            </div>
            {measurement ? (
              <>
                <Breakdown measurement={measurement} />
                {threshold && (
                  <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 border-t border-border-hairline pt-2 text-[11px] text-text-tertiary">
                    <dt>Auto-summarize</dt>
                    <dd className="text-right text-text-secondary">
                      {formatAutoSummarize(threshold)}
                    </dd>
                  </dl>
                )}
              </>
            ) : (
              <>
                {conversationId && !isResponding && (
                  <HistorySummary conversationId={conversationId} />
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
      </div>
    </section>
  )
}

export { ContextReport }
