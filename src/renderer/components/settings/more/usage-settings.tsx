import type { ContextMeasurement } from '@mico/coding-agent/contracts'
import {
  Badge,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  IconTooltipButton,
  RadioSelect
} from '@mico/ui'
import type { SessionCacheDiagnostics } from '@shared/ipc/schemas/diagnostics'
import type { UsagePeriod, UsageRow } from '@shared/ipc/schemas/system-settings'
import {
  ActivityIcon,
  AlertTriangleIcon,
  ChartNoAxesCombinedIcon,
  DownloadIcon,
  GaugeIcon,
  LayersIcon,
  PieChartIcon,
  RefreshCwIcon,
  SparklesIcon,
  WrenchIcon,
  ZapIcon
} from 'lucide-react'
import * as React from 'react'
import {
  MetricTile,
  SegmentedBar,
  type SegmentedBarItem,
  SettingsSegmentedControl
} from '../settings-controls'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsPageShell,
  SettingsSectionCard
} from '../settings-shell'
import { StatList, SystemFeedback } from '../system-feedback'
import { useSystemSettings } from '../use-system-settings'

const periods = [
  { label: 'Last 7 days', value: '7' },
  { label: 'Last 30 days', value: '30' },
  { label: 'Last 90 days', value: '90' },
  { label: 'All time', value: 'all' }
] as const

function sumNumeric(
  rows: readonly UsageRow[],
  key: Exclude<keyof UsageRow, 'workspace' | 'model'>
): number | null {
  let found = false
  let total = 0
  for (const row of rows) {
    const value = row[key]
    if (value !== null) {
      found = true
      total += value
    }
  }
  return found ? total : null
}

function formatCount(value: number | null): string {
  return value === null ? '—' : value.toLocaleString()
}

function formatShare(value: number | null, total: number): string | null {
  if (value === null || total <= 0) return null
  const exact = (value / total) * 100
  if (value > 0 && exact < 1) return '<1%'
  return `${Math.round(exact)}%`
}

function Distribution({
  items
}: {
  items: readonly (readonly [string, number | null])[]
}): React.JSX.Element {
  const total = items.reduce((acc, [, value]) => acc + (value ?? 0), 0)

  return (
    <dl className="space-y-4">
      {items.map(([name, value]) => {
        const share = formatShare(value, total)
        const widthPct =
          total > 0 && value !== null && value > 0 ? Math.max(1.5, (value / total) * 100) : 0

        return (
          <div className="space-y-1.5" key={name}>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="min-w-0 flex-1 text-sm text-text-secondary wrap-anywhere">{name}</dt>
              <dd className="flex shrink-0 items-baseline gap-2.5">
                {share ? (
                  <span className="text-xs text-text-tertiary tabular-nums">{share}</span>
                ) : null}
                <span className="font-mono text-xs font-medium text-text-primary tabular-nums">
                  {formatCount(value)}
                </span>
              </dd>
            </div>
            <div
              aria-hidden="true"
              className="h-2 overflow-hidden rounded-full bg-surface-well-strong"
            >
              <div
                className="h-full rounded-full bg-brand/85 transition-[width] duration-200 ease-out motion-reduce:transition-none"
                style={{ width: `${widthPct}%` }}
              />
            </div>
          </div>
        )
      })}
    </dl>
  )
}

function UsageReport({ rows }: { rows: UsageRow[] }): React.JSX.Element {
  const [group, setGroup] = React.useState<'model' | 'workspace'>('model')

  if (rows.length === 0) {
    return (
      <SettingsSectionCard icon={<ActivityIcon />} title="Activity">
        <Empty className="rounded-none border-0 bg-transparent py-8" ink={false}>
          <EmptyHeader>
            <EmptyMedia
              className="size-10 rounded-xl bg-surface-well text-text-tertiary"
              ink={false}
              variant="icon"
            >
              <ChartNoAxesCombinedIcon />
            </EmptyMedia>
            <EmptyTitle>No runs in this period</EmptyTitle>
            <EmptyDescription>
              Start a conversation or choose a longer period to review usage activity.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </SettingsSectionCard>
    )
  }

  const totals = new Map<string, number | null>()
  for (const row of rows) {
    const name = row[group]
    if (row.tokens !== null) totals.set(name, (totals.get(name) ?? 0) + row.tokens)
    else if (!totals.has(name)) totals.set(name, null)
  }
  const distributionItems = [...totals].sort((left, right) => (right[1] ?? -1) - (left[1] ?? -1))

  const tokens = sumNumeric(rows, 'tokens')
  const runs = sumNumeric(rows, 'runs')
  const calls = sumNumeric(rows, 'calls')
  const steps = sumNumeric(rows, 'steps')
  const reportedSteps = sumNumeric(rows, 'reportedSteps')
  const failed = sumNumeric(rows, 'failed')
  const checkpoints = sumNumeric(rows, 'checkpoints') ?? 0

  const input = sumNumeric(rows, 'input')
  const output = sumNumeric(rows, 'output')
  const cacheRead = sumNumeric(rows, 'cacheRead')
  const cacheWrite = sumNumeric(rows, 'cacheWrite')

  const inputCount = input ?? 0
  const cacheReadCount = cacheRead ?? 0
  const cacheWriteCount = cacheWrite ?? 0
  const cacheDenominator = inputCount + cacheReadCount + cacheWriteCount
  const cacheHitRate =
    cacheDenominator > 0 ? `${Math.round((cacheReadCount / cacheDenominator) * 100)}%` : '—'

  const tokenBreakdownSegments: SegmentedBarItem[] = [
    { id: 'input', label: 'Uncached input', value: input ?? 0, colorVar: 'var(--brand)' },
    { id: 'output', label: 'Output', value: output ?? 0, colorVar: 'var(--ll-sky)' },
    { id: 'cacheRead', label: 'Cache reads', value: cacheRead ?? 0, colorVar: 'var(--ll-grass)' },
    {
      id: 'cacheWrite',
      label: 'Cache writes',
      value: cacheWrite ?? 0,
      colorVar: 'var(--ll-tangerine)'
    }
  ]
  const tokenBreakdownTotal = tokenBreakdownSegments.reduce((acc, item) => acc + item.value, 0)

  return (
    <>
      <SettingsSectionCard
        description={`${formatCount(reportedSteps)} of ${formatCount(steps)} model steps reported usage across saved conversations.`}
        icon={<ActivityIcon />}
        title="Activity"
      >
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <MetricTile
            icon={<SparklesIcon />}
            label="Reported tokens"
            tone="brand"
            value={formatCount(tokens)}
          />
          <MetricTile icon={<ActivityIcon />} label="Runs" value={formatCount(runs)} />
          <MetricTile icon={<WrenchIcon />} label="Tool calls" value={formatCount(calls)} />
          <MetricTile
            caption="Reads / all prompt input"
            icon={<ZapIcon />}
            label="Cache hit rate"
            tone="success"
            value={cacheHitRate}
          />
          <MetricTile icon={<LayersIcon />} label="Model steps" value={formatCount(steps)} />
          <MetricTile
            caption={`${checkpoints.toLocaleString()} ${checkpoints === 1 ? 'checkpoint' : 'checkpoints'}`}
            icon={<AlertTriangleIcon />}
            label="Failed runs"
            tone={(failed ?? 0) > 0 ? 'danger' : 'default'}
            value={formatCount(failed)}
          />
        </div>
      </SettingsSectionCard>

      <SettingsSectionCard
        action={
          <SettingsSegmentedControl
            aria-label="Group usage by"
            onValueChange={setGroup}
            options={[
              { label: 'By model', value: 'model' },
              { label: 'By workspace', value: 'workspace' }
            ]}
            value={group}
          />
        }
        icon={<SparklesIcon />}
        title="Reported tokens"
      >
        <Distribution items={distributionItems} />
      </SettingsSectionCard>

      <SettingsSectionCard
        contentClassName="space-y-5"
        description="Counters vary by provider. A dash means no data was reported."
        icon={<PieChartIcon />}
        title="Token breakdown"
      >
        {tokenBreakdownTotal > 0 ? (
          <SegmentedBar
            aria-label="Token breakdown"
            items={tokenBreakdownSegments}
            total={tokenBreakdownTotal}
          />
        ) : null}
        <StatList
          items={[
            ['Uncached input', formatCount(input)],
            ['Output', formatCount(output)],
            ['Cache reads', formatCount(cacheRead)],
            ['Cache writes', formatCount(cacheWrite)]
          ]}
        />
      </SettingsSectionCard>
    </>
  )
}

function ContextInspector({
  measurement
}: {
  measurement?: ContextMeasurement
}): React.JSX.Element {
  const breakdown = measurement?.breakdown
  const budget = measurement?.applicationInputBudgetTokens
  const rawPct =
    measurement && budget && budget > 0 ? (measurement.estimatedInputTokens / budget) * 100 : 0
  const utilizationPct = Math.round(rawPct)
  const budgetStatus = rawPct > 95 ? 'danger' : rawPct > 80 ? 'warning' : 'normal'

  const budgetBarClass =
    budgetStatus === 'danger' ? 'bg-danger' : budgetStatus === 'warning' ? 'bg-warning' : 'bg-brand'

  const budgetBadgeClass =
    budgetStatus === 'danger'
      ? 'border-danger/40 bg-danger-surface text-danger font-mono tabular-nums'
      : 'font-mono tabular-nums'

  const budgetBadgeVariant =
    budgetStatus === 'danger' ? 'outline' : budgetStatus === 'warning' ? 'warning' : 'secondary'

  const breakdownSegments: SegmentedBarItem[] = breakdown
    ? [
        {
          id: 'systemAndTools',
          label: 'System & tools',
          value: breakdown.systemAndTools,
          colorVar: 'var(--ll-sky)'
        },
        {
          id: 'workspaceGuidance',
          label: 'Workspace guidance',
          value: breakdown.workspaceGuidance,
          colorVar: 'var(--ll-teal)'
        },
        {
          id: 'skillsAndMcpCatalog',
          label: 'Skills & MCP',
          value: breakdown.skillsAndMcpCatalog,
          colorVar: 'var(--ll-grape)'
        },
        {
          id: 'recalledMemory',
          label: 'Recalled memory',
          value: breakdown.recalledMemory,
          colorVar: 'var(--ll-grass)'
        },
        {
          id: 'compactionCheckpoint',
          label: 'Compaction checkpoint',
          value: breakdown.compactionCheckpoint ?? 0,
          colorVar: 'var(--ll-lemon)'
        },
        {
          id: 'conversationText',
          label: 'Conversation',
          value: breakdown.conversationText,
          colorVar: 'var(--brand)'
        },
        {
          id: 'toolObservations',
          label: 'Tool observations',
          value: breakdown.toolObservations,
          colorVar: 'var(--ll-tangerine)'
        },
        {
          id: 'reasoning',
          label: 'Reasoning',
          value: breakdown.reasoning,
          colorVar: 'var(--ll-bubblegum)'
        }
      ]
    : []

  return (
    <SettingsSectionCard
      description="Estimated input for the latest request in the active conversation. This estimate is independent of the date filter."
      icon={<GaugeIcon />}
      title="Context inspector"
    >
      {measurement ? (
        <div className="space-y-5">
          {budget ? (
            <div className="space-y-2 rounded-xl border border-border-hairline bg-surface-well p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-text-secondary">Budget utilization</span>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs text-text-tertiary tabular-nums">
                    {measurement.estimatedInputTokens.toLocaleString()} / {budget.toLocaleString()}{' '}
                    tokens
                  </span>
                  <Badge
                    className={budgetBadgeClass}
                    ink={false}
                    size="sm"
                    variant={budgetBadgeVariant}
                  >
                    {utilizationPct}%
                  </Badge>
                </div>
              </div>
              <div
                aria-label={`Context budget utilization: ${utilizationPct}%`}
                aria-valuemax={100}
                aria-valuemin={0}
                aria-valuenow={Math.min(100, Math.max(0, utilizationPct))}
                className="h-2 w-full overflow-hidden rounded-full bg-surface-well-strong"
                role="progressbar"
              >
                <div
                  className={`h-full rounded-full transition-[width] duration-200 ease-out motion-reduce:transition-none ${budgetBarClass}`}
                  style={{ width: `${Math.min(100, Math.max(0, rawPct))}%` }}
                />
              </div>
            </div>
          ) : null}

          {breakdown ? (
            <SegmentedBar
              aria-label="Context token breakdown"
              items={breakdownSegments}
              total={measurement.estimatedInputTokens}
            />
          ) : null}

          <StatList
            items={[
              ['Estimated input', `${measurement.estimatedInputTokens.toLocaleString()} tokens`],
              ['Application budget', budget ? `${budget.toLocaleString()} tokens` : '—'],
              ['Shortened tool results', (measurement.shortenedToolResults ?? 0).toLocaleString()],
              ['Archived tool inputs', (measurement.archivedToolInputs ?? 0).toLocaleString()]
            ]}
          />

          {measurement.guidanceDiagnostics?.exceedsRecommendedBytes ? (
            <SettingsAlert variant="warning">
              Workspace guidance exceeds the recommended size. Review the project’s AGENTS.md file.
            </SettingsAlert>
          ) : null}
        </div>
      ) : (
        <Empty className="rounded-none border-0 bg-transparent py-8" ink={false}>
          <EmptyHeader>
            <EmptyMedia
              className="size-10 rounded-xl bg-surface-well text-text-tertiary"
              ink={false}
              variant="icon"
            >
              <GaugeIcon />
            </EmptyMedia>
            <EmptyTitle>No active request measured yet</EmptyTitle>
            <EmptyDescription>
              Send a message in any conversation to inspect its token breakdown here.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </SettingsSectionCard>
  )
}

function SessionCacheCoverage({
  activeConversationId
}: {
  activeConversationId?: string | null
}): React.JSX.Element | null {
  const [cacheState, setCacheState] = React.useState<{
    conversationId: string
    data: SessionCacheDiagnostics
  } | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!activeConversationId || !window.api?.sessions?.cacheDiagnostics) {
      return
    }
    let active = true
    void window.api.sessions
      .cacheDiagnostics(activeConversationId)
      .then((result) => {
        if (active) {
          setCacheState({ conversationId: activeConversationId, data: result })
          setError(null)
        }
      })
      .catch(() => {
        if (active) setError('Could not load session cache coverage.')
      })
    return () => {
      active = false
    }
  }, [activeConversationId])

  if (!activeConversationId) return null

  const cache = cacheState?.conversationId === activeConversationId ? cacheState.data : null
  const denom =
    (cache?.inputTokens ?? 0) + (cache?.cachedInputTokens ?? 0) + (cache?.cacheWriteTokens ?? 0)
  const hitRate =
    denom > 0 && cache?.cachedInputTokens !== null && cache?.cachedInputTokens !== undefined
      ? `${Math.round((cache.cachedInputTokens / denom) * 100)}%`
      : '—'

  return (
    <SettingsAdvancedDisclosure
      defaultOpen={false}
      placement="standalone"
      summary={cache ? `${hitRate} hit rate` : 'Active session'}
      title="Session cache coverage"
      contentClassName="divide-y-0 p-4"
    >
      {error ? (
        <SettingsAlert>{error}</SettingsAlert>
      ) : cache ? (
        <StatList
          items={[
            ['Session cache hit rate', hitRate],
            [
              'Cached model steps',
              `${cache.cachedSteps.toLocaleString()} / ${cache.tokenSteps.toLocaleString()}`
            ],
            ['Cache reads', formatCount(cache.cachedInputTokens)],
            ['Cache writes', formatCount(cache.cacheWriteTokens)],
            ['Uncached input', formatCount(cache.inputTokens)]
          ]}
        />
      ) : (
        <p className="text-xs text-text-tertiary">Loading session cache diagnostics…</p>
      )}
    </SettingsAdvancedDisclosure>
  )
}

function UsageSettings({
  contextMeasurement,
  activeConversationId
}: {
  contextMeasurement?: ContextMeasurement
  activeConversationId?: string | null
}): React.JSX.Element {
  const [period, setPeriod] = React.useState<UsagePeriod>('30')
  const state = useSystemSettings('usage', period)
  const current =
    state.data?.kind === 'usage' && state.data.period === period ? state.data : undefined

  return (
    <SettingsPageShell
      actions={
        <>
          <RadioSelect
            aria-label="Usage period"
            disabled={state.busy}
            ink={false}
            onValueChange={setPeriod}
            options={periods}
            value={period}
          />
          <IconTooltipButton
            disabled={state.busy}
            icon={<RefreshCwIcon />}
            ink={false}
            label="Refresh usage"
            onClick={state.reload}
            size="icon-sm"
            variant="outline"
          />
        </>
      }
      description="Review runs that started in the selected period across saved conversations."
      icon={<ChartNoAxesCombinedIcon />}
      title="Usage"
    >
      <SystemFeedback state={state} />
      {current ? <UsageReport rows={current.rows} /> : null}
      {current && current.rows.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-40 flex-1 text-xs text-text-secondary">
            Includes model names, workspace folder names and usage counts.
          </p>
          <Button
            disabled={state.busy}
            ink={false}
            onClick={() =>
              void state.run({ action: 'export-usage', period }, 'Usage report exported.')
            }
            size="sm"
            variant="outline"
          >
            <DownloadIcon />
            Export JSON
          </Button>
        </div>
      ) : null}
      <ContextInspector measurement={contextMeasurement} />
      <SessionCacheCoverage activeConversationId={activeConversationId} />
    </SettingsPageShell>
  )
}

export { UsageSettings }
