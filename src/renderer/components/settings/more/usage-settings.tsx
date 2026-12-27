import type { ContextMeasurement } from '@mico/protocol'
import {
  Badge,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconTooltipButton,
  RadioSelect
} from '@mico/ui'
import { getDesktopApi } from '@renderer/api'
import { PROJECTION_BUCKETS } from '@renderer/components/chat/conversation/context-projection-shared'
import { useSessionContextMeasurement } from '@renderer/stores'
import type { SessionCacheDiagnostics } from '@shared/ipc/schemas/diagnostics'
import type { UsagePeriod, UsageRow } from '@shared/ipc/schemas/system-settings'
import { DownloadIcon, RefreshCwIcon } from 'lucide-react'
import * as React from 'react'
import { SettingsSegmentedControl } from '../settings-controls'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsPageShell,
  SettingsRowsSkeleton,
  SettingsSectionCard
} from '../settings-shell'
import { StatList, type StatListItem, SystemFeedback } from '../system-feedback'
import { useSystemSettings } from '../use-system-settings'

const DISTRIBUTION_VISIBLE_CAP = 8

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
  const [expanded, setExpanded] = React.useState(false)
  const total = items.reduce((acc, [, value]) => acc + (value ?? 0), 0)
  const visibleItems = expanded ? items : items.slice(0, DISTRIBUTION_VISIBLE_CAP)
  const hiddenCount = items.length - visibleItems.length

  return (
    <div className="space-y-4">
      <dl className="space-y-4">
        {visibleItems.map(([name, value]) => {
          const share = formatShare(value, total)
          const widthPct =
            total > 0 && value !== null && value > 0 ? Math.max(1.5, (value / total) * 100) : 0

          return (
            <div className="space-y-1.5" key={name}>
              <div className="flex items-baseline justify-between gap-3">
                <dt className="min-w-0 flex-1 text-sm text-text-secondary wrap-anywhere">{name}</dt>
                <dd className="flex shrink-0 items-baseline gap-2.5 tabular-nums">
                  {share ? <span className="text-xs text-text-tertiary">{share}</span> : null}
                  <span className="text-xs font-medium text-text-primary">
                    {formatCount(value)}
                  </span>
                </dd>
              </div>
              <div
                aria-hidden="true"
                className="h-1.5 overflow-hidden rounded-none bg-surface-well-strong"
              >
                <div
                  className="h-full rounded-none bg-brand/85 transition-[width] duration-200 ease-ll-out motion-reduce:transition-none"
                  style={{ width: `${widthPct}%` }}
                />
              </div>
            </div>
          )
        })}
      </dl>
      {items.length > DISTRIBUTION_VISIBLE_CAP ? (
        <div className="flex justify-center">
          <Button
            ink={false}
            onClick={() => setExpanded((prev) => !prev)}
            size="xs"
            type="button"
            variant="ghost"
          >
            {expanded ? 'Show less' : `Show more (${hiddenCount})`}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function UsageReport({
  rows,
  periodStatus
}: {
  rows: UsageRow[]
  periodStatus: React.ReactNode
}): React.JSX.Element {
  const [group, setGroup] = React.useState<'model' | 'workspace'>('model')

  if (rows.length === 0) {
    return (
      <SettingsSectionCard
        action={periodStatus}
        anchorId="settings-usage-overview"
        title="Activity"
      >
        <Empty className="rounded-none border-0 bg-transparent py-8" ink={false}>
          <EmptyHeader>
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
    cacheDenominator > 0 ? `${Math.round((cacheReadCount / cacheDenominator) * 100)}%` : null

  const activityItems: StatListItem[] = [
    ['Reported tokens', formatCount(tokens)],
    ['Runs', formatCount(runs)],
    ['Model steps', formatCount(steps)]
  ]
  if (calls !== null && calls > 0) activityItems.push(['Tool calls', formatCount(calls)])
  if (cacheHitRate) activityItems.push(['Cache hit rate', cacheHitRate])
  if (failed !== null && failed > 0) activityItems.push(['Failed runs', formatCount(failed)])
  if (checkpoints > 0) activityItems.push(['Checkpoints', checkpoints.toLocaleString()])

  const activityTooltip =
    reportedSteps !== null && steps !== null
      ? `${reportedSteps.toLocaleString()} of ${steps.toLocaleString()} model steps reported token counts.`
      : undefined

  return (
    <>
      <SettingsSectionCard
        action={periodStatus}
        anchorId="settings-usage-overview"
        title="Activity"
        tooltip={activityTooltip}
      >
        <StatList items={activityItems} />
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
        title="Reported tokens"
      >
        <Distribution items={distributionItems} key={group} />
      </SettingsSectionCard>

      <SettingsSectionCard
        title="Token breakdown"
        tooltip="Counters vary by provider. A dash means no data was reported."
      >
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
}): React.JSX.Element | null {
  if (!measurement) return null

  const breakdown = measurement.breakdown
  const budget = measurement.applicationInputBudgetTokens
  const rawPct = budget && budget > 0 ? (measurement.estimatedInputTokens / budget) * 100 : 0
  const utilizationPct = Math.round(rawPct)
  const budgetStatus = rawPct > 95 ? 'danger' : rawPct > 80 ? 'warning' : 'normal'

  const budgetBarClass =
    budgetStatus === 'danger' ? 'bg-danger' : budgetStatus === 'warning' ? 'bg-warning' : 'bg-brand'

  const items: StatListItem[] = [
    ['Estimated input', `${measurement.estimatedInputTokens.toLocaleString()} tokens`],
    ['Input limit', budget ? `${budget.toLocaleString()} tokens` : '—']
  ]
  if (breakdown) {
    for (const bucket of PROJECTION_BUCKETS) {
      const value = breakdown[bucket.key]
      if (value && value > 0) {
        items.push([bucket.label, `${value.toLocaleString()} tokens`])
      }
    }
  }
  if ((measurement.shortenedToolResults ?? 0) > 0) {
    items.push(['Shortened tool results', (measurement.shortenedToolResults ?? 0).toLocaleString()])
  }
  if ((measurement.archivedToolInputs ?? 0) > 0) {
    items.push(['Archived tool inputs', (measurement.archivedToolInputs ?? 0).toLocaleString()])
  }

  return (
    <SettingsSectionCard
      title="Context inspector"
      tooltip="Estimated input for the latest request in the active conversation. Independent of the date filter."
    >
      <div className="space-y-5">
        {budget ? (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-text-secondary">Input usage</span>
              <div className="flex items-center gap-2 text-xs tabular-nums">
                <span className="text-text-tertiary">
                  {measurement.estimatedInputTokens.toLocaleString()} / {budget.toLocaleString()}{' '}
                  tokens
                </span>
                {budgetStatus === 'danger' ? (
                  <Badge ink={false} size="sm" variant="destructive">
                    {utilizationPct}%
                  </Badge>
                ) : budgetStatus === 'warning' ? (
                  <Badge ink={false} size="sm" variant="warning">
                    {utilizationPct}%
                  </Badge>
                ) : (
                  <span className="font-medium text-text-secondary">{utilizationPct}%</span>
                )}
              </div>
            </div>
            <div
              aria-label={`Context input usage: ${utilizationPct}%`}
              aria-valuemax={100}
              aria-valuemin={0}
              aria-valuenow={Math.min(100, Math.max(0, utilizationPct))}
              className="h-1.5 w-full overflow-hidden rounded-none bg-surface-well-strong"
              role="progressbar"
            >
              <div
                className={`h-full rounded-none transition-[width] duration-200 ease-ll-out motion-reduce:transition-none ${budgetBarClass}`}
                style={{ width: `${Math.min(100, Math.max(0, rawPct))}%` }}
              />
            </div>
          </div>
        ) : null}

        <StatList items={items} />

        {measurement.guidanceDiagnostics?.exceedsRecommendedBytes ? (
          <SettingsAlert variant="warning">
            Workspace guidance exceeds the recommended size. Review the project’s AGENTS.md file.
          </SettingsAlert>
        ) : null}
      </div>
    </SettingsSectionCard>
  )
}

function SessionCacheCoverage({
  activeConversationId,
  refreshKey = 0
}: {
  activeConversationId?: string | null
  refreshKey?: number
}): React.JSX.Element | null {
  const [cacheState, setCacheState] = React.useState<{
    conversationId: string
    data: SessionCacheDiagnostics
  } | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    const cacheDiagnostics = getDesktopApi()?.sessions?.cacheDiagnostics
    if (!activeConversationId || !cacheDiagnostics) {
      return
    }
    let active = true
    void cacheDiagnostics(activeConversationId)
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
  }, [activeConversationId, refreshKey])

  if (!activeConversationId) return null

  const cache = cacheState?.conversationId === activeConversationId ? cacheState.data : null
  const denom =
    (cache?.inputTokens ?? 0) + (cache?.cachedInputTokens ?? 0) + (cache?.cacheWriteTokens ?? 0)
  const hitRate =
    denom > 0 && cache?.cachedInputTokens !== null && cache?.cachedInputTokens !== undefined
      ? `${Math.round((cache.cachedInputTokens / denom) * 100)}%`
      : null

  return (
    <SettingsAdvancedDisclosure
      revealFor={['usage-diagnostics']}
      contentClassName={cache || error ? 'p-4' : undefined}
      defaultOpen={false}
      placement="standalone"
      summary={hitRate ? `${hitRate} hit rate` : undefined}
      title="Session cache coverage"
    >
      {error ? (
        <SettingsAlert>{error}</SettingsAlert>
      ) : cache ? (
        <StatList
          items={[
            ['Session cache hit rate', hitRate ?? '—'],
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
        <SettingsRowsSkeleton label="Loading session cache diagnostics" rows={3} />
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
  const storeContextMeasurement = useSessionContextMeasurement(
    contextMeasurement === undefined ? (activeConversationId ?? null) : null
  )
  const resolvedContextMeasurement = contextMeasurement ?? storeContextMeasurement
  const [period, setPeriod] = React.useState<UsagePeriod>('30')
  const [exporting, setExporting] = React.useState(false)
  const [cacheRefreshKey, bumpCacheRefresh] = React.useReducer((value: number) => value + 1, 0)
  const state = useSystemSettings('usage', period)
  const report = state.data?.kind === 'usage' ? state.data : undefined
  const isCurrent = report?.period === period
  const periodStatus =
    report && !isCurrent ? (
      <span className="text-xs text-text-secondary" role="status">
        Showing {periods.find((item) => item.value === report.period)?.label.toLowerCase()}
        {state.busy ? ' · Updating…' : ''}
      </span>
    ) : null

  const exportReport = async (): Promise<void> => {
    setExporting(true)
    try {
      await state.run({ action: 'export-usage', period }, 'Usage report exported.')
    } finally {
      setExporting(false)
    }
  }

  const handleRefresh = (): void => {
    state.reload()
    bumpCacheRefresh()
  }

  return (
    <SettingsPageShell
      actions={
        <>
          <RadioSelect
            aria-label="Usage period"
            disabled={exporting}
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
            onClick={handleRefresh}
            size="icon-sm"
            variant="outline"
          />
        </>
      }
      description="Inspect token totals, cache hit rates, and active conversation context."
      title="Usage"
    >
      <SystemFeedback state={state} />
      {report ? <UsageReport periodStatus={periodStatus} rows={report.rows} /> : null}
      {report && report.rows.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-40 flex-1 text-xs text-text-secondary">
            Includes model names, workspace folder names, and usage counts.
          </p>
          <Button
            disabled={state.busy || !isCurrent}
            ink={false}
            onClick={() => void exportReport()}
            size="sm"
            variant="outline"
          >
            <DownloadIcon />
            Export JSON
          </Button>
        </div>
      ) : null}
      {activeConversationId || resolvedContextMeasurement ? (
        <>
          <ContextInspector measurement={resolvedContextMeasurement} />
          <SessionCacheCoverage
            activeConversationId={activeConversationId}
            refreshKey={cacheRefreshKey}
          />
        </>
      ) : (
        <SettingsSectionCard title="Active conversation diagnostics">
          <p className="text-xs leading-relaxed text-text-tertiary">
            Open or start a conversation to inspect live context token breakdown and session cache
            coverage.
          </p>
        </SettingsSectionCard>
      )}
    </SettingsPageShell>
  )
}

export { UsageSettings }
