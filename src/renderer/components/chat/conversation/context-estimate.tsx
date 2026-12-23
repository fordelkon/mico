import type { ContextMeasurement, ContextTokenBreakdown } from '@mico/coding-agent/contracts'
import {
  Badge,
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Separator,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '@mico/ui'
import { ChevronUpIcon, Minimize2Icon, TriangleAlertIcon } from 'lucide-react'
import * as React from 'react'

import { useReadingPreferences } from '../../settings/appearances/reading-preferences'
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
  { key: 'conversationText', label: 'Conversation', swatchClass: 'bg-(--ll-sky)' },
  { key: 'toolObservations', label: 'Tool observations', swatchClass: 'bg-warning' },
  { key: 'reasoning', label: 'Reasoning', swatchClass: 'bg-text-tertiary' }
]

function formatSharePercent(part: number, total: number): string {
  if (total <= 0 || part <= 0) return '0%'
  const percent = (part / total) * 100
  return percent < 1 ? '<1%' : `${Math.round(percent)}%`
}

function ChatContextEstimate({
  measurement,
  canCompact,
  onCompact
}: {
  measurement: ContextMeasurement
  canCompact: boolean
  onCompact: () => void
}): React.JSX.Element {
  const { showTokens } = useReadingPreferences()
  const [open, setOpen] = React.useState(false)
  const {
    estimatedInputTokens: input,
    applicationInputBudgetTokens: budget,
    shortenedToolResults: shortened,
    archivedToolInputs: archived,
    breakdown,
    cacheHitRate,
    guidanceDiagnostics
  } = measurement
  const percent = budget ? (input / budget) * 100 : 0
  const share = percent > 0 && percent < 1 ? '<1' : Math.round(percent)
  const utilization = percent >= 90 ? 'critical' : percent >= 75 ? 'high' : 'normal'
  const toneTextClass =
    utilization === 'critical'
      ? 'text-destructive'
      : utilization === 'high'
        ? 'text-warning'
        : 'text-text-tertiary hover:text-text-secondary'
  const toneFillClass =
    utilization === 'critical'
      ? 'bg-destructive'
      : utilization === 'high'
        ? 'bg-warning'
        : 'bg-brand/80'
  const badgeVariant =
    utilization === 'critical' ? 'destructive' : utilization === 'high' ? 'warning' : 'outline'
  const fillPercent = percent > 0 ? Math.min(100, Math.max(4, percent)) : 0

  const breakdownEntries = breakdown
    ? BREAKDOWN_BUCKETS.map((bucket) => ({ ...bucket, tokens: breakdown[bucket.key] })).filter(
        (bucket) => bucket.tokens > 0
      )
    : []
  const breakdownTotal = breakdownEntries.reduce((sum, bucket) => sum + bucket.tokens, 0)

  const details = (
    <>
      {shortened && (
        <span>
          {shortened} tool {shortened === 1 ? 'result' : 'results'} shortened for this request. The
          original results remain in the conversation.
        </span>
      )}
      {archived && (
        <span>
          {archived} tool {archived === 1 ? 'input' : 'inputs'} archived for this request to save
          context space.
        </span>
      )}
      <span>
        Token counts exclude hidden state. The provider's actual limit may differ from the estimated
        input budget.
      </span>
    </>
  )
  return (
    <div className="mx-auto w-full max-w-[calc(var(--chat-column-max-width,48rem)+2rem)] px-4 text-xs text-text-secondary sm:max-w-[calc(var(--chat-column-max-width,48rem)+3rem)] sm:px-6">
      <Popover open={open} onOpenChange={setOpen}>
        <TooltipProvider>
          <Tooltip>
            <PopoverTrigger asChild>
              <TooltipTrigger asChild>
                <Button
                  className={`-ml-2 h-6 max-w-full gap-1.5 rounded-full border border-transparent px-2 text-[11px] font-normal tabular-nums transition-[transform,scale,background-color,border-color,color] duration-150 ease-out hover:border-border-subtle hover:bg-surface-secondary/75 active:scale-[0.98] aria-expanded:border-border-subtle aria-expanded:bg-surface-secondary/85 motion-reduce:transition-none motion-reduce:active:scale-100 ${toneTextClass}`}
                  data-utilization={utilization}
                  ink={false}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  {budget && (
                    <span
                      aria-hidden="true"
                      className="h-1 w-10 shrink-0 overflow-hidden rounded-full bg-border-default/55"
                    >
                      <span
                        className={`block h-full rounded-full transition-[width] duration-250 ease-out motion-reduce:transition-none ${toneFillClass}`}
                        style={{ width: `${fillPercent}%` }}
                      />
                    </span>
                  )}
                  {showTokens ? `Approximate input: ${input.toLocaleString()} tokens` : 'Context'}
                  <ChevronUpIcon
                    aria-hidden="true"
                    className={
                      open
                        ? 'size-3 shrink-0 rotate-180 opacity-85 transition-transform duration-150 ease-out motion-reduce:transition-none'
                        : 'size-3 shrink-0 opacity-75 transition-transform duration-150 ease-out group-hover/button:opacity-100 motion-reduce:transition-none'
                    }
                  />
                </Button>
              </TooltipTrigger>
            </PopoverTrigger>
            {!open && (
              <TooltipContent
                align="start"
                className="flex-col items-start leading-relaxed"
                sideOffset={6}
              >
                {budget && (
                  <span className="font-medium">
                    {share}% of the {budget.toLocaleString()}-token application budget used
                  </span>
                )}
                {details}
              </TooltipContent>
            )}
          </Tooltip>
        </TooltipProvider>
        <PopoverContent
          align="start"
          aria-label="Conversation context"
          className="max-h-(--radix-popover-content-available-height) w-[min(22rem,90vw)] gap-3 overflow-y-auto rounded-xl p-4 text-xs leading-relaxed motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none"
          side="top"
        >
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3 text-[13px] font-semibold tracking-[-0.01em] text-text-primary">
              <span>Conversation context</span>
              {budget && (
                <Badge
                  className={`tabular-nums ${utilization === 'normal' ? 'text-text-secondary' : ''}`}
                  ink={false}
                  size="sm"
                  variant={badgeVariant}
                >
                  {share}% used
                </Badge>
              )}
            </div>
            {budget && (
              <div
                aria-hidden="true"
                className="h-1.5 w-full shrink-0 overflow-hidden rounded-full bg-border-default/55"
              >
                <div
                  className={`h-full rounded-full transition-[width] duration-250 ease-out motion-reduce:transition-none ${toneFillClass}`}
                  style={{ width: `${fillPercent}%` }}
                />
              </div>
            )}
          </div>
          <dl className="grid grid-cols-[1fr_auto] gap-x-2 gap-y-1 tabular-nums">
            <dt className="text-text-secondary">Last request</dt>
            <dd className={`text-right font-medium ${toneTextClass}`}>
              ~{input.toLocaleString()} tokens
            </dd>
            {budget && (
              <>
                <dt className="text-text-secondary">Application budget</dt>
                <dd className="text-right text-foreground">{budget.toLocaleString()} tokens</dd>
              </>
            )}
            {cacheHitRate !== undefined && (
              <>
                <dt className="text-text-secondary">Prompt cache hit</dt>
                <dd className="text-right font-medium text-foreground">
                  {Math.round(cacheHitRate * 100)}%
                </dd>
              </>
            )}
          </dl>
          {breakdownTotal > 0 && (
            <div className="flex flex-col gap-2">
              <div
                aria-label="Context token breakdown"
                className="flex h-2 w-full gap-px overflow-hidden rounded-full bg-border-subtle/75"
                role="img"
              >
                {breakdownEntries.map((bucket) => {
                  const widthPercent = (bucket.tokens / breakdownTotal) * 100
                  const shareLabel = formatSharePercent(bucket.tokens, breakdownTotal)
                  return (
                    <span
                      key={bucket.key}
                      className={`h-full min-w-0.5 transition-[width] duration-300 motion-reduce:transition-none ${bucket.swatchClass}`}
                      data-bucket={bucket.key}
                      style={{ width: `${widthPercent}%` }}
                      title={`${bucket.label}: ${bucket.tokens.toLocaleString()} tokens (${shareLabel})`}
                    />
                  )
                })}
              </div>
              <ul className="flex flex-col gap-1 tabular-nums">
                {breakdownEntries.map((bucket) => {
                  const shareLabel = formatSharePercent(bucket.tokens, breakdownTotal)
                  return (
                    <li
                      key={bucket.key}
                      className="flex items-center justify-between gap-2 text-[11px]"
                    >
                      <span className="flex min-w-0 items-center gap-1.5 text-text-secondary">
                        <span
                          aria-hidden="true"
                          className={`size-2 shrink-0 rounded-full ${bucket.swatchClass}`}
                        />
                        <span className="truncate">{bucket.label}</span>
                      </span>
                      <span className="shrink-0 text-right text-foreground">
                        {bucket.tokens.toLocaleString()}{' '}
                        <span className="text-text-tertiary">({shareLabel})</span>
                      </span>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
          {guidanceDiagnostics?.exceedsRecommendedBytes && (
            <div
              className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-surface px-2.5 py-2 text-[11px] leading-snug text-warning"
              role="note"
            >
              <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              <span>
                <span className="font-medium">AGENTS.md</span> is{' '}
                <span className="tabular-nums">
                  {(guidanceDiagnostics.rootBytes / 1024).toFixed(1)} KiB
                </span>{' '}
                (recommended &lt;= {(guidanceDiagnostics.recommendedMaxBytes / 1024).toFixed(0)}{' '}
                KiB). Trim verbose directory listings or move reference notes into skills to keep
                prompt context lean.
              </span>
            </div>
          )}
          <div className="flex flex-col gap-1 text-text-secondary">{details}</div>
          <Separator className="bg-border-subtle/70" ink={false} variant="hairline" />
          <p className="text-text-secondary">
            Compact context sends earlier turns to the compaction model in Chat settings. The
            original conversation and your draft stay here.
            {!canCompact && ' Wait for the current operation to finish.'}
          </p>
          <Button
            className="self-end rounded-lg text-xs transition-[transform,scale,background-color,border-color,color] duration-150 ease-out active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100"
            disabled={!canCompact}
            ink={false}
            size="sm"
            type="button"
            variant="outline"
            onClick={() => {
              setOpen(false)
              onCompact()
            }}
          >
            <Minimize2Icon aria-hidden="true" />
            Compact context
          </Button>
        </PopoverContent>
      </Popover>
    </div>
  )
}

export { ChatContextEstimate }
