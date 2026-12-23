import {
  DEFAULT_APPLICATION_INPUT_BUDGET_TOKENS,
  resolveModelInputLimit,
  type ContextMeasurement,
  type ContextTokenBreakdown
} from '@mico/coding-agent/contracts'
import { Button, Paper } from '@mico/ui'
import { useProviderLibraryState } from '@renderer/components/providers/provider-library'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { ChartPieIcon, ChevronDownIcon, TriangleAlertIcon, XIcon } from 'lucide-react'
import * as React from 'react'

type BreakdownBucketDescriptor = {
  readonly key: keyof ContextTokenBreakdown
  readonly label: string
  readonly swatchClass: string
}

/**
 * Semantic Looseleaf swatch tokens for the 7-bucket `claude-devtools` context waterfall.
 * Every fill resolves through Mico semantic tokens or light/dark-calibrated `--ll-*` accents
 * so light, dark, and theme presets stay legible without hardcoded hex literals.
 */
const BREAKDOWN_BUCKETS: readonly BreakdownBucketDescriptor[] = [
  { key: 'systemAndTools', label: 'System & tools', swatchClass: 'bg-brand' },
  { key: 'workspaceGuidance', label: 'Workspace guidance', swatchClass: 'bg-success' },
  {
    key: 'skillsAndMcpCatalog',
    label: 'Skills & MCP catalog',
    swatchClass: 'bg-(--ll-teal)'
  },
  { key: 'recalledMemory', label: 'Recalled memory', swatchClass: 'bg-(--ll-grape)' },
  {
    key: 'compactionCheckpoint',
    label: 'Compaction checkpoint',
    swatchClass: 'bg-(--ll-tangerine)'
  },
  { key: 'conversationText', label: 'Conversation', swatchClass: 'bg-(--ll-sky)' },
  { key: 'toolObservations', label: 'Tool observations', swatchClass: 'bg-warning' },
  { key: 'reasoning', label: 'Reasoning', swatchClass: 'bg-text-tertiary' }
]

const number = new Intl.NumberFormat('en-US')
function share(part: number, total: number): string {
  if (!total) return '—'
  const percent = (part * 100) / total
  return percent > 0 && percent < 0.1 ? '<0.1%' : `${Number(percent.toFixed(1))}%`
}

function HistorySummary({ conversationId }: { conversationId: string }): React.JSX.Element {
  const [report, setReport] = React.useState<SessionDiagnostics | null>()
  React.useEffect(() => {
    let active = true
    void window.api.sessions.diagnostics(conversationId).then(
      (result) => {
        if (active) setReport(result)
      },
      () => {
        if (active) setReport(null)
      }
    )
    return () => {
      active = false
    }
  }, [conversationId])
  return (
    <p className="text-text-secondary">
      {report === undefined
        ? 'Reading session history…'
        : report === null
          ? 'Could not read session history. Run /context to retry.'
          : `${report.turns} ${report.turns === 1 ? 'turn' : 'turns'} · ${report.checkpoints} ${report.checkpoints === 1 ? 'checkpoint' : 'checkpoints'}`}
    </p>
  )
}

function ToolDetails({
  tools,
  total
}: {
  tools: NonNullable<ContextMeasurement['toolDefinitions']>
  total: number
}): React.JSX.Element {
  const toolTokens = tools.reduce((sum, tool) => sum + tool.tokens, 0)
  return (
    <details className="group/tools min-w-0">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-sm focus-visible:outline-2 focus-visible:outline-ring">
        <span aria-hidden="true" className="size-2.5 shrink-0 rounded-[3px] bg-brand" />
        System &amp; tools
        <ChevronDownIcon
          aria-hidden="true"
          className="size-3.5 -rotate-90 text-text-tertiary group-open/tools:rotate-0"
        />
      </summary>
      <dl className="mt-1 grid max-h-40 grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 overflow-y-auto overscroll-contain pl-5 pr-2 text-[11px] text-text-secondary">
        <dt>System prompt</dt>
        <dd className="text-right">{number.format(total - toolTokens)}</dd>
        {tools
          .toSorted((a, b) => b.tokens - a.tokens)
          .map((tool) => (
            <React.Fragment key={tool.name}>
              <dt className="truncate font-mono" title={tool.name}>
                {tool.name}
              </dt>
              <dd className="text-right">{number.format(tool.tokens)}</dd>
            </React.Fragment>
          ))}
      </dl>
    </details>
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
  return (
    <>
      {total > 0 && (
        <div
          role="img"
          aria-label="Context token breakdown"
          className="flex h-2 overflow-hidden rounded-full bg-surface-well-strong"
        >
          {parts.map(({ key, label, tokens, swatchClass }) => (
            <span
              key={key}
              data-bucket={key}
              title={`${label} · ${number.format(tokens)} tokens`}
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
          <li key={key} className="grid grid-cols-[minmax(0,1fr)_auto_4rem] items-start">
            {key === 'systemAndTools' && measurement.toolDefinitions?.length ? (
              <ToolDetails tools={measurement.toolDefinitions} total={tokens} />
            ) : (
              <span className="flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className={`size-2.5 shrink-0 rounded-[3px] ${swatchClass}`}
                />
                {label}
              </span>
            )}
            <span>{number.format(tokens)}</span>
            <span className="text-right text-text-tertiary">{share(tokens, total)}</span>
          </li>
        ))}
      </ul>
      <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 border-t border-border-hairline pt-2 text-text-secondary">
        {reserved > 0 && (
          <>
            <dt className="flex items-center gap-2">
              <span className="size-2.5 rounded-[3px] bg-text-tertiary/50" aria-hidden="true" />
              Reserved for output
            </dt>
            <dd className="text-right">
              {number.format(reserved)}
              <span className="inline-block w-16 text-text-tertiary">{share(reserved, total)}</span>
            </dd>
          </>
        )}
        {free !== undefined && (
          <>
            <dt className="flex items-center gap-2">
              <span
                className="size-2.5 rounded-[3px] bg-surface-well-strong ring-1 ring-inset ring-border-hairline"
                aria-hidden="true"
              />
              Free input space
            </dt>
            <dd className="text-right">
              {number.format(free)}
              <span className="inline-block w-16 text-text-tertiary">{share(free, total)}</span>
            </dd>
          </>
        )}
        {cacheHitRate !== undefined && (
          <>
            <dt>Prompt cache hit · last reported</dt>
            <dd className="text-right">{Math.round(cacheHitRate * 100)}%</dd>
          </>
        )}
      </dl>
      {shortenedToolResults && (
        <p>
          {shortenedToolResults} tool {shortenedToolResults === 1 ? 'result' : 'results'} shortened.
          Originals remain in the conversation.
        </p>
      )}
      {archivedToolInputs && (
        <p>
          {archivedToolInputs} tool {archivedToolInputs === 1 ? 'input' : 'inputs'} archived for
          this request.
        </p>
      )}
      {measurement.schemaTruncated && <p>The estimate covers only part of the tool definitions.</p>}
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
  return (
    <section
      aria-label="Context usage"
      className="mx-auto w-full max-w-(--chat-column-max-width,48rem) shrink-0 space-y-3 pb-3 text-xs leading-relaxed tabular-nums text-text-primary"
    >
      <div className="flex justify-end">
        <code className="rounded-xl border border-border-hairline bg-surface-well px-3 py-1.5 text-brand">
          /context
        </code>
      </div>
      <Paper
        className="mx-auto w-full max-w-lg rounded-xl border border-border-subtle bg-surface-primary/85 px-4 py-3 before:hidden"
        stock="slip"
        shadow="none"
        ink={false}
      >
        <div className="flex items-center gap-2">
          <Button
            ink={false}
            type="button"
            aria-expanded={expanded}
            className="h-auto min-w-0 flex-1 flex-wrap justify-start gap-2 p-0 text-[13px] hover:bg-transparent"
            variant="ghost"
            onClick={() => setExpanded(!expanded)}
          >
            <ChartPieIcon aria-hidden="true" className="size-4 text-brand" />
            {windowSize ? 'Context window' : 'Context usage'}
            {input !== undefined && (
              <span className="ml-auto text-xs font-normal text-text-secondary">
                ~{number.format(input)}
                {total ? ` / ${number.format(total)} (${share(input, total)})` : ' tokens'}
              </span>
            )}
            <ChevronDownIcon
              aria-hidden="true"
              className={expanded ? 'size-3.5' : 'size-3.5 -rotate-90'}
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
          <div className="mt-2 space-y-2.5">
            <div className="flex flex-wrap justify-between gap-x-3 text-text-secondary">
              <p className="min-w-0 truncate">
                {measurement ? 'Last request' : 'Selected model'}
                {model ? ` · ${model.name}` : ''}
              </p>
              {budget && <p>Input budget · {number.format(budget)} tokens</p>}
            </div>
            {measurement ? (
              <Breakdown measurement={measurement} />
            ) : (
              <>
                {conversationId && !isResponding && (
                  <HistorySummary conversationId={conversationId} />
                )}
                {windowSize && <p>Context window · {number.format(windowSize)} tokens</p>}
                <p className="text-text-secondary">
                  {isResponding
                    ? 'Waiting for the first input estimate…'
                    : !model && !conversationId
                      ? 'Select a model to see its input budget. Send a message to see the breakdown.'
                      : 'No request estimate is available. Run /context again after sending a message.'}
                </p>
              </>
            )}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-text-tertiary">
              {maxTokens && <span>Max output · {number.format(maxTokens)}</span>}
              {threshold && (
                <span>
                  Auto-compaction ·{' '}
                  {threshold === 'off'
                    ? 'Off'
                    : threshold === 'default'
                      ? 'Default'
                      : `${threshold}%`}
                </span>
              )}
              {measurement && <span>Estimated tokens · excludes hidden state</span>}
            </div>
            {conversationId && (
              <p className="text-text-secondary">
                Use <code className="text-brand">/compact</code> to summarize earlier turns
                {isResponding ? ' after this reply' : ''}.
              </p>
            )}
          </div>
        )}
      </Paper>
    </section>
  )
}

export { ContextReport }
