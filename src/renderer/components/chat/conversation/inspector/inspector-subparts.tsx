import type { ContextProjectionBlock, ContextProjectionStepSummary } from '@mico/protocol'
import { Input, Tabs, TabsContent, TabsList, TabsTrigger } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import { SearchIcon, XIcon } from 'lucide-react'
import * as React from 'react'
import { RunsTab } from '../../workspace-dock/runs-tab'
import type { BlockFilter, BlockFilterOption, InspectorSubTab } from './helpers'
import { LegacyStepFallback } from './step-header'

interface LegacyInspectorViewProps {
  readonly sessionId: string
  readonly step: ContextProjectionStepSummary
  readonly steps?: readonly ContextProjectionStepSummary[]
  readonly report?: SessionDiagnostics | null
  readonly isResponding?: boolean
  readonly activeTab: InspectorSubTab
  readonly stepHeader: React.JSX.Element
  readonly trajectoryPanel: React.JSX.Element | null
  readonly onTabChange: (tab: InspectorSubTab) => void
  readonly onSelectStep?: (step: ContextProjectionStepSummary) => void
  readonly onRefreshOverview?: () => void
}

function LegacyInspectorView({
  sessionId,
  step,
  steps,
  report,
  isResponding,
  activeTab,
  stepHeader,
  trajectoryPanel,
  onTabChange,
  onSelectStep,
  onRefreshOverview
}: LegacyInspectorViewProps): React.JSX.Element {
  const legacyTab = activeTab === 'runs' ? 'runs' : 'assembly'
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {stepHeader}
      {trajectoryPanel}
      <Tabs
        className="flex min-h-0 flex-1 flex-col gap-0"
        ink={false}
        value={legacyTab}
        onValueChange={(value) => {
          if (value === 'assembly' || value === 'runs') {
            onTabChange(value)
          }
        }}
      >
        <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border-hairline px-3">
          <TabsList
            className="h-8 items-stretch gap-3 bg-transparent p-0 compact:aria-[orientation=horizontal]:h-8 calm:aria-[orientation=horizontal]:h-8"
            ink={false}
            variant="line"
          >
            <TabsTrigger
              className="h-8 flex-none gap-1 rounded-none border-b-2 border-transparent px-0.5 text-xs font-normal text-text-secondary hover:text-foreground data-[orientation=horizontal]:pt-0 data-[state=active]:border-brand data-[state=active]:font-medium data-[state=active]:text-foreground compact:h-8 calm:h-8"
              ink={false}
              value="assembly"
            >
              <span>Assembly</span>
            </TabsTrigger>
            <TabsTrigger
              className="h-8 flex-none gap-1 rounded-none border-b-2 border-transparent px-0.5 text-xs font-normal text-text-secondary hover:text-foreground data-[orientation=horizontal]:pt-0 data-[state=active]:border-brand data-[state=active]:font-medium data-[state=active]:text-foreground compact:h-8 calm:h-8"
              ink={false}
              value="runs"
            >
              <span>Runs</span>
              {report && report.runs > 0 && (
                <>
                  {' '}
                  <span className="text-[11px] text-text-tertiary tabular-nums">{report.runs}</span>
                </>
              )}
            </TabsTrigger>
          </TabsList>
        </div>
        <TabsContent
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-none"
          value="assembly"
        >
          <LegacyStepFallback step={step} />
        </TabsContent>
        <TabsContent
          className="flex min-h-0 flex-1 flex-col focus-visible:outline-none"
          value="runs"
        >
          <RunsTab
            isResponding={isResponding}
            report={report ?? null}
            selectedStepKey={{ runId: step.runId, stepIndex: step.stepIndex }}
            sessionId={sessionId}
            steps={steps ?? []}
            onInspectStep={(picked) => {
              onSelectStep?.(picked)
              onTabChange('assembly')
            }}
            onRefresh={onRefreshOverview}
          />
        </TabsContent>
      </Tabs>
    </div>
  )
}

interface BlockFilterBarProps {
  readonly searchQuery: string
  readonly onSearchQueryChange: (query: string) => void
  readonly blockFilters: readonly BlockFilterOption[]
  readonly effectiveFilter: BlockFilter
  readonly searchMatchedBlocks: readonly ContextProjectionBlock[]
  readonly onFilterChange: (filter: BlockFilter) => void
}

const BlockFilterBar = React.memo(function BlockFilterBar({
  searchQuery,
  onSearchQueryChange,
  blockFilters,
  effectiveFilter,
  searchMatchedBlocks,
  onFilterChange
}: BlockFilterBarProps): React.JSX.Element {
  const filterCounts = React.useMemo<Record<BlockFilter, number>>(() => {
    let ring1 = 0
    let dynamic = 0
    let history = 0
    let tail = 0
    let processed = 0
    let changed = 0
    for (const block of searchMatchedBlocks) {
      if (
        block.ring === 'ring1_system' ||
        block.ring === 'ring1_static' ||
        block.ring === 'quarantine'
      ) {
        ring1 += 1
      } else if (
        block.ring === 'dynamic' ||
        block.ring === 'extension' ||
        block.ring === 'checkpoint'
      ) {
        dynamic += 1
      } else if (block.ring === 'history') {
        history += 1
      } else if (block.ring === 'tail') {
        tail += 1
      }
      if (block.transforms.length > 0) processed += 1
      if (block.diffStatus !== undefined && block.diffStatus !== 'unchanged') changed += 1
    }
    return {
      all: searchMatchedBlocks.length,
      ring1,
      dynamic,
      history,
      tail,
      processed,
      changed
    }
  }, [searchMatchedBlocks])

  return (
    <div className="shrink-0 space-y-1 border-b border-border-hairline px-3 py-1.5">
      <div className="relative flex items-center">
        <SearchIcon
          aria-hidden="true"
          className="pointer-events-none absolute left-2 size-3.5 text-text-tertiary"
        />
        <Input
          aria-label="Search context blocks"
          className="h-6.5 pr-7 pl-7 text-xs md:text-xs"
          ink={false}
          placeholder="Search blocks, paths, handles..."
          type="search"
          value={searchQuery}
          onChange={(event) => onSearchQueryChange(event.target.value)}
        />
        {searchQuery && (
          <button
            aria-label="Clear search"
            className="absolute right-1 inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-text-tertiary hover:bg-surface-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            type="button"
            onClick={() => onSearchQueryChange('')}
          >
            <XIcon aria-hidden="true" className="size-3" />
          </button>
        )}
      </div>

      <div
        aria-label="Filter context blocks"
        className="no-scrollbar flex items-center gap-1 overflow-x-auto"
        role="group"
      >
        {blockFilters.map((item) => {
          const active = effectiveFilter === item.id
          const count = filterCounts[item.id]
          return (
            <button
              key={item.id}
              aria-pressed={active}
              className={cn(
                'inline-flex h-5.5 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none',
                active
                  ? 'bg-surface-active font-medium text-foreground'
                  : 'font-normal text-text-tertiary hover:bg-surface-hover hover:text-text-secondary'
              )}
              type="button"
              onClick={() => onFilterChange(item.id)}
            >
              <span>{item.label}</span> <span className="text-text-tertiary">{count}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
})

export { BlockFilterBar, LegacyInspectorView }
