import type {
  ContextProjectionAuxiliaryStep,
  ContextProjectionBlock,
  ContextProjectionSnapshot,
  ContextProjectionStepSummary
} from '@mico/protocol'
import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import * as React from 'react'
import { RunsTab } from '../../workspace-dock/runs-tab'
import {
  BudgetPressureMeter,
  StepTrajectorySparkline,
  useStepNavigation
} from '../context-projection-trajectory'
import { ProjectionBlockList } from './block-list'
import {
  BASE_BLOCK_FILTERS,
  type BlockFilter,
  type BlockFilterOption,
  type InspectorSubTab,
  matchesBlockFilter,
  matchesBlockSearch
} from './helpers'
import { BlockFilterBar, LegacyInspectorView } from './inspector-subparts'
import { InspectorPipelineTab } from './pipeline-tab'
import { ProjectionDetailSkeleton, StepHeaderBar } from './step-header'
import { InspectorToolsTab } from './tools-tab'

const EMPTY_BLOCKS: readonly ContextProjectionBlock[] = Object.freeze([])
const EMPTY_EXPANDED_BLOCKS: ReadonlySet<number> = new Set<number>()
const BLOCK_FILTERS_WITH_CHANGED: readonly BlockFilterOption[] = [
  ...BASE_BLOCK_FILTERS,
  { id: 'changed', label: 'Changed' }
]

interface ContextProjectionInspectorProps {
  sessionId: string
  step: ContextProjectionStepSummary
  steps?: readonly ContextProjectionStepSummary[]
  auxiliarySteps?: readonly ContextProjectionAuxiliaryStep[]
  report?: SessionDiagnostics | null
  isResponding?: boolean
  detail: ContextProjectionSnapshot | null | undefined
  loading: boolean
  failed: boolean
  onRetry: () => void
  onRefreshOverview?: () => void
  refreshLoading?: boolean
  onCompact?: () => void
  canCompact?: boolean
  onSelectStep?: (step: ContextProjectionStepSummary) => void
}

function ContextProjectionInspector({
  sessionId,
  step,
  steps,
  auxiliarySteps,
  report,
  isResponding,
  detail,
  loading,
  failed,
  onRetry,
  onRefreshOverview,
  refreshLoading = false,
  onCompact,
  canCompact = false,
  onSelectStep
}: ContextProjectionInspectorProps): React.JSX.Element {
  const stepKey = `${step.runId}:${step.stepIndex}`
  const [activeTab, setActiveTab] = React.useState<InspectorSubTab>('assembly')
  const [showTrajectory, setShowTrajectory] = React.useState(false)
  // Filter persists across step changes so engineers can scrub processed/Ring-1 blocks across steps.
  const [filter, setFilter] = React.useState<BlockFilter>('all')
  const [searchQuery, setSearchQuery] = React.useState('')
  const [expandedState, setExpandedState] = React.useState<{
    readonly stepKey: string
    readonly indices: ReadonlySet<number>
  }>(() => ({ stepKey, indices: new Set() }))
  const [pendingScrollBlock, setPendingScrollBlock] = React.useState<number | null>(null)

  const assemblyScrollRef = React.useRef<HTMLDivElement | null>(null)
  const pipelineScrollRef = React.useRef<HTMLDivElement | null>(null)
  const toolsScrollRef = React.useRef<HTMLDivElement | null>(null)

  const { orderedSteps, prevStep, nextStep } = useStepNavigation(steps, step, onSelectStep)

  // Reset tab scroll containers to top when switching steps.
  React.useEffect(() => {
    if (assemblyScrollRef.current) assemblyScrollRef.current.scrollTop = 0
    if (pipelineScrollRef.current) pipelineScrollRef.current.scrollTop = 0
    if (toolsScrollRef.current) toolsScrollRef.current.scrollTop = 0
  }, [stepKey])

  // Scroll jumped-to compression block into view once Assembly tab is active.
  React.useEffect(() => {
    if (pendingScrollBlock === null || activeTab !== 'assembly') return
    const container = assemblyScrollRef.current
    const target = container?.querySelector(`[data-projection-block="${pendingScrollBlock}"]`)
    if (target instanceof HTMLElement) {
      target.scrollIntoView({ block: 'nearest' })
    }
    queueMicrotask(() => setPendingScrollBlock(null))
  }, [pendingScrollBlock, activeTab])

  const blocks = detail?.blocks ?? EMPTY_BLOCKS
  const hasStepDiff = Boolean(detail?.pipeline.stepDiff)

  const expandedBlocks: ReadonlySet<number> =
    expandedState.stepKey === stepKey ? expandedState.indices : EMPTY_EXPANDED_BLOCKS

  const showChangedChip = React.useMemo(() => {
    if (hasStepDiff) return true
    for (const block of blocks) {
      if (block.diffStatus !== undefined && block.diffStatus !== 'unchanged') return true
    }
    return false
  }, [blocks, hasStepDiff])

  const effectiveFilter: BlockFilter = filter === 'changed' && !showChangedChip ? 'all' : filter
  const blockFilters = showChangedChip ? BLOCK_FILTERS_WITH_CHANGED : BASE_BLOCK_FILTERS

  const normalizedQuery = searchQuery.trim().toLowerCase()
  const searchMatchedBlocks = React.useMemo(
    () =>
      normalizedQuery
        ? blocks.filter((block) => matchesBlockSearch(block, normalizedQuery))
        : blocks,
    [blocks, normalizedQuery]
  )
  const filteredBlocks = React.useMemo(
    () =>
      effectiveFilter === 'all'
        ? searchMatchedBlocks
        : searchMatchedBlocks.filter((block) => matchesBlockFilter(block, effectiveFilter)),
    [effectiveFilter, searchMatchedBlocks]
  )

  const allFilteredExpanded = React.useMemo(
    () =>
      filteredBlocks.length > 0 && filteredBlocks.every((block) => expandedBlocks.has(block.index)),
    [expandedBlocks, filteredBlocks]
  )

  const toggleBlock = React.useCallback(
    (index: number): void => {
      setExpandedState((prev) => {
        const base = prev.stepKey === stepKey ? prev.indices : EMPTY_EXPANDED_BLOCKS
        const next = new Set(base)
        if (next.has(index)) next.delete(index)
        else next.add(index)
        return { stepKey, indices: next }
      })
    },
    [stepKey]
  )

  const toggleAllFiltered = React.useCallback((): void => {
    setExpandedState((prev) => {
      const base = prev.stepKey === stepKey ? prev.indices : EMPTY_EXPANDED_BLOCKS
      const next = new Set(base)
      if (allFilteredExpanded) {
        for (const block of filteredBlocks) next.delete(block.index)
      } else {
        for (const block of filteredBlocks) next.add(block.index)
      }
      return { stepKey, indices: next }
    })
  }, [allFilteredExpanded, filteredBlocks, stepKey])

  const jumpToBlock = React.useCallback(
    (blockIndex: number): void => {
      const targetBlock = blocks.find((block) => block.index === blockIndex)
      if (targetBlock && !matchesBlockFilter(targetBlock, effectiveFilter)) {
        setFilter('all')
      }
      if (normalizedQuery) {
        setSearchQuery('')
      }
      setExpandedState((prev) => {
        const base = prev.stepKey === stepKey ? prev.indices : EMPTY_EXPANDED_BLOCKS
        const next = new Set(base)
        next.add(blockIndex)
        return { stepKey, indices: next }
      })
      setActiveTab('assembly')
      setPendingScrollBlock(blockIndex)
    },
    [blocks, effectiveFilter, normalizedQuery, stepKey]
  )

  const canToggleTrajectory = Boolean(orderedSteps.length > 1 && onSelectStep)
  const trajectoryPanel =
    showTrajectory && canToggleTrajectory && onSelectStep ? (
      <StepTrajectorySparkline
        selectedStep={step}
        steps={orderedSteps}
        onSelectStep={onSelectStep}
      />
    ) : null

  const showBudgetBar = Boolean(
    detail && !loading && !failed && step.hasDetail && activeTab !== 'runs'
  )
  const stepHeader = (
    <StepHeaderBar
      attempt={step.attempt}
      bordered={!showBudgetBar}
      canCompact={canCompact}
      canToggleTrajectory={canToggleTrajectory}
      getCopyJson={detail ? () => JSON.stringify(detail, null, 2) : undefined}
      hasSteps={orderedSteps.length > 0}
      isResponding={isResponding}
      loadingTitle={step.hasDetail && !failed && (loading || !detail)}
      nextStep={nextStep}
      prevStep={prevStep}
      refreshLoading={refreshLoading}
      showTrajectory={showTrajectory}
      stepIndex={detail?.stepIndex ?? step.stepIndex}
      turnOrdinal={detail?.turnOrdinal ?? step.turnOrdinal}
      onCompact={onCompact}
      onRefresh={onRefreshOverview}
      onSelectStep={onSelectStep}
      onToggleTrajectory={() => setShowTrajectory((prev) => !prev)}
    />
  )

  if (!step.hasDetail) {
    return (
      <LegacyInspectorView
        activeTab={activeTab}
        isResponding={isResponding}
        report={report}
        sessionId={sessionId}
        step={step}
        stepHeader={stepHeader}
        steps={steps}
        trajectoryPanel={trajectoryPanel}
        onRefreshOverview={onRefreshOverview}
        onSelectStep={onSelectStep}
        onTabChange={setActiveTab}
      />
    )
  }

  if (failed) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {stepHeader}
        {trajectoryPanel}
        <div className="space-y-2 px-3 py-3 text-xs" role="alert">
          <p className="text-destructive">Could not load this step context projection.</p>
          <Button ink={false} size="xs" type="button" variant="ghost" onClick={onRetry}>
            Retry
          </Button>
        </div>
      </div>
    )
  }

  if (loading || !detail) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {stepHeader}
        {trajectoryPanel}
        <ProjectionDetailSkeleton />
      </div>
    )
  }

  const { pipeline, decisions, tools } = detail

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={cn('shrink-0', showBudgetBar && 'border-b border-border-hairline')}>
        {stepHeader}
        {showBudgetBar && <BudgetPressureMeter detail={detail} />}
      </div>
      {trajectoryPanel}

      <Tabs
        className="flex min-h-0 flex-1 flex-col gap-0"
        ink={false}
        value={activeTab}
        onValueChange={(value) => {
          if (
            value === 'assembly' ||
            value === 'pipeline' ||
            value === 'tools' ||
            value === 'runs'
          ) {
            setActiveTab(value)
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
              <span>Assembly</span>{' '}
              <span className="text-[11px] text-text-tertiary tabular-nums">{blocks.length}</span>
            </TabsTrigger>
            <TabsTrigger
              className="h-8 flex-none gap-1 rounded-none border-b-2 border-transparent px-0.5 text-xs font-normal text-text-secondary hover:text-foreground data-[orientation=horizontal]:pt-0 data-[state=active]:border-brand data-[state=active]:font-medium data-[state=active]:text-foreground compact:h-8 calm:h-8"
              ink={false}
              value="pipeline"
            >
              <span>Pipeline</span>{' '}
              <span className="text-[11px] text-text-tertiary tabular-nums">
                {decisions.length}
              </span>
            </TabsTrigger>
            <TabsTrigger
              className="h-8 flex-none gap-1 rounded-none border-b-2 border-transparent px-0.5 text-xs font-normal text-text-secondary hover:text-foreground data-[orientation=horizontal]:pt-0 data-[state=active]:border-brand data-[state=active]:font-medium data-[state=active]:text-foreground compact:h-8 calm:h-8"
              ink={false}
              value="tools"
            >
              <span>Tools</span>{' '}
              <span className="text-[11px] text-text-tertiary tabular-nums">{tools.length}</span>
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

          {activeTab === 'assembly' && filteredBlocks.length > 0 && (
            <Button
              className="h-6 shrink-0 px-1.5 text-[11px] font-normal text-text-tertiary hover:text-foreground"
              ink={false}
              size="xs"
              type="button"
              variant="ghost"
              onClick={toggleAllFiltered}
            >
              {allFilteredExpanded ? 'Collapse all' : 'Expand all'}
            </Button>
          )}
        </div>

        <TabsContent
          className="flex min-h-0 flex-1 flex-col focus-visible:outline-none"
          value="assembly"
        >
          <BlockFilterBar
            blockFilters={blockFilters}
            effectiveFilter={effectiveFilter}
            searchMatchedBlocks={searchMatchedBlocks}
            searchQuery={searchQuery}
            onFilterChange={setFilter}
            onSearchQueryChange={setSearchQuery}
          />

          <div
            ref={assemblyScrollRef}
            aria-label="Assembled context blocks"
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            role="region"
            tabIndex={0}
          >
            {filteredBlocks.length === 0 ? (
              <p className="px-3 py-8 text-center text-[11px] text-text-tertiary">
                No context blocks match this filter.
              </p>
            ) : (
              <ProjectionBlockList
                allBlocks={blocks}
                expandedBlocks={expandedBlocks}
                filteredBlocks={filteredBlocks}
                pipeline={pipeline}
                sessionId={sessionId}
                onToggleBlock={toggleBlock}
              />
            )}
          </div>
        </TabsContent>

        <TabsContent
          ref={pipelineScrollRef}
          aria-label="Pipeline telemetry"
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          role="region"
          tabIndex={0}
          value="pipeline"
        >
          <InspectorPipelineTab
            auxiliarySteps={auxiliarySteps}
            detail={detail}
            onJumpToBlock={jumpToBlock}
          />
        </TabsContent>

        <TabsContent
          ref={toolsScrollRef}
          aria-label="Declared tool schemas"
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          role="region"
          tabIndex={0}
          value="tools"
        >
          <InspectorToolsTab detail={detail} />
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
              setActiveTab('assembly')
            }}
            onRefresh={onRefreshOverview}
          />
        </TabsContent>
      </Tabs>
    </div>
  )
}

export { ContextProjectionInspector, type ContextProjectionInspectorProps }
