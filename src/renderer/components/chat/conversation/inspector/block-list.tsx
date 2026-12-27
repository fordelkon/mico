import type { ContextProjectionBlock, ContextProjectionPipelineSummary } from '@mico/protocol'
import { cn } from '@mico/ui/lib/utils'
import { ChevronDownIcon } from 'lucide-react'
import * as React from 'react'
import {
  BUCKET_SWATCH_BY_KEY,
  formatBytes,
  formatCompactTokens,
  formatPercent,
  formatTokens,
  RING_META,
  TRANSFORM_LABEL
} from '../context-projection-shared'
import { CheckpointSectionsCard, MemorySlotsCard, SystemPromptSectionsCard } from './block-cards'
import { CopyButton } from './copy-buttons'
import { ProjectionPartCard } from './part-card'

interface DiffStatusMeta {
  readonly label: string
  readonly className: string
}

function getBlockTokens(block: ContextProjectionBlock): number {
  return block.calibratedTokens ?? block.estimatedTokens
}

function isCachedPrefixBlock(block: ContextProjectionBlock): boolean {
  if (block.cacheStatus === 'cached_prefix') return true
  if (block.cacheStatus !== undefined) return false
  return block.cacheStable === true
}

function getDiffStatusMeta(status: ContextProjectionBlock['diffStatus']): DiffStatusMeta | null {
  if (status === 'added') return { label: 'Added', className: 'font-medium text-success' }
  if (status === 'modified') return { label: 'Modified', className: 'font-medium text-warning' }
  if (status === 'compressed') return { label: 'Compressed', className: 'text-text-secondary' }
  return null
}

const ProjectionBlockRow = React.memo(function ProjectionBlockRow({
  sessionId,
  block,
  totalBlockTokens,
  expanded,
  onToggle,
  inCachedPrefix,
  isDivergencePoint,
  isAnthropicBreakpoint,
  isResponsesDeltaStart
}: {
  sessionId: string
  block: ContextProjectionBlock
  totalBlockTokens: number
  expanded: boolean
  onToggle: (index: number) => void
  inCachedPrefix: boolean
  isDivergencePoint: boolean
  isAnthropicBreakpoint: boolean
  isResponsesDeltaStart: boolean
}): React.JSX.Element {
  const ringInfo = RING_META[block.ring]
  const swatchClass = BUCKET_SWATCH_BY_KEY[block.bucket]
  const blockTokens = getBlockTokens(block)
  const savedBytes = Math.max(0, block.rawBytes - block.projectedBytes)
  const savedPercent =
    savedBytes > 0 && block.rawBytes > 0 ? Math.round((savedBytes * 100) / block.rawBytes) : 0
  const diffMeta = getDiffStatusMeta(block.diffStatus)

  const handleToggle = React.useCallback((): void => {
    onToggle(block.index)
  }, [block.index, onToggle])

  const serializeBlock = React.useCallback(
    (): string =>
      block.parts
        .map((part) => {
          const header =
            part.type === 'tool-call'
              ? `[tool-call ${part.toolName ?? ''} ${part.toolCallId ?? ''}]`
              : part.type === 'tool-result'
                ? `[tool-result ${part.toolName ?? ''} ${part.toolCallId ?? ''}${part.isError ? ' ERROR' : ''}]`
                : `[${part.type}]`
          return `${header}\n${part.text}`
        })
        .join('\n\n'),
    [block.parts]
  )

  return (
    <li className={cn(inCachedPrefix && 'bg-success/[0.03]')} data-projection-block={block.index}>
      <button
        aria-expanded={expanded}
        className="group flex w-full cursor-pointer items-start gap-2.5 px-3 py-2 text-left transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none"
        type="button"
        onClick={handleToggle}
      >
        <span
          aria-hidden="true"
          className={cn('mt-0.5 w-[2.5px] shrink-0 self-stretch rounded-full', swatchClass)}
        />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-baseline justify-between gap-2">
            <div className="flex min-w-0 items-baseline gap-1.5">
              <span className="shrink-0 font-mono text-[11px] text-text-tertiary tabular-nums">
                #{block.index}
              </span>
              <span className="min-w-0 truncate text-xs font-medium text-foreground">
                {block.label}
              </span>
            </div>
            <div className="flex shrink-0 items-baseline gap-1.5 tabular-nums">
              <span className="text-xs font-medium text-foreground">
                {formatTokens(blockTokens)}
              </span>
              <span className="text-[11px] text-text-tertiary">
                {savedPercent > 0
                  ? `-${savedPercent}%`
                  : formatPercent(blockTokens, totalBlockTokens)}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-text-tertiary">
            <span>{ringInfo.label}</span>
            <span className="font-mono">{block.role}</span>
            {block.detail && <span className="truncate">{block.detail}</span>}
            {block.transforms.map((transform) => (
              <span
                key={transform}
                className={
                  transform === 'anchor_stripped' || transform === 'sawtooth_phase2'
                    ? 'font-medium text-warning'
                    : 'text-text-secondary'
                }
              >
                {TRANSFORM_LABEL[transform]}
              </span>
            ))}
            {diffMeta && <span className={diffMeta.className}>{diffMeta.label}</span>}
            {isDivergencePoint && (
              <span className="font-medium text-warning">Prefix diverges here</span>
            )}
            {isAnthropicBreakpoint && <span className="text-success">Cache breakpoint</span>}
            {isResponsesDeltaStart && <span className="text-brand">Delta start</span>}
          </div>
        </div>
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            'mt-0.5 size-3.5 shrink-0 text-text-tertiary transition-transform duration-150 motion-reduce:transition-none',
            expanded && 'rotate-180'
          )}
        />
      </button>

      {expanded && (
        <div className="space-y-2.5 px-3 pb-3 pt-1 pl-6">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-text-tertiary">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 tabular-nums">
              <span>
                Projected {formatBytes(block.projectedBytes)}
                {savedBytes > 0 ? ` (raw ${formatBytes(block.rawBytes)})` : ''}
              </span>
              <span>
                {block.parts.length} {block.parts.length === 1 ? 'part' : 'parts'}
              </span>
            </div>
            <CopyButton getText={serializeBlock} label="Copy block" />
          </div>

          {block.sections && block.sections.length > 0 && (
            <SystemPromptSectionsCard sections={block.sections} />
          )}

          {block.memorySlots && <MemorySlotsCard memorySlots={block.memorySlots} />}

          {block.checkpointSections && (
            <CheckpointSectionsCard sections={block.checkpointSections} />
          )}

          <div className="space-y-2.5">
            {block.parts.map((part, partIndex) => (
              <ProjectionPartCard
                key={`${block.index}-${partIndex}-${part.toolCallId ?? part.type}-${part.artifactHandle ?? ''}`}
                part={part}
                sessionId={sessionId}
              />
            ))}
          </div>
        </div>
      )}
    </li>
  )
})

function CacheBoundaryRule({
  pipeline,
  hasAnthropicBreakpoint
}: {
  pipeline: ContextProjectionPipelineSummary
  hasAnthropicBreakpoint: boolean
}): React.JSX.Element {
  if (pipeline.firstDivergenceIndex !== null) {
    return (
      <li role="presentation">
        <div className="bg-warning-surface/55 px-3 py-1.5 text-[11px] text-warning" role="note">
          <span className="font-medium">Prefix diverged at #{pipeline.firstDivergenceIndex}</span>
          {pipeline.stepDiff?.divergenceReason && (
            <span className="ml-1.5 text-text-secondary">{pipeline.stepDiff.divergenceReason}</span>
          )}
        </div>
      </li>
    )
  }

  if (pipeline.responsesDeltaStartIndex !== undefined) {
    return (
      <li className="px-3 py-1.5" role="presentation">
        <div className="flex items-center gap-2 text-[11px] text-text-tertiary">
          <span
            aria-hidden="true"
            className="h-px flex-1 border-t border-dashed border-border-default"
          />
          <span>OpenAI Responses delta boundary (from #{pipeline.responsesDeltaStartIndex})</span>
          <span
            aria-hidden="true"
            className="h-px flex-1 border-t border-dashed border-border-default"
          />
        </div>
      </li>
    )
  }

  return (
    <li className="px-3 py-1.5" role="presentation">
      <div className="flex items-center gap-2 text-[11px] text-text-tertiary">
        <span
          aria-hidden="true"
          className="h-px flex-1 border-t border-dashed border-border-default"
        />
        <span>
          Cache boundary / new step suffix below
          {hasAnthropicBreakpoint ? ' (Anthropic breakpoint)' : ''}
        </span>
        <span
          aria-hidden="true"
          className="h-px flex-1 border-t border-dashed border-border-default"
        />
      </div>
    </li>
  )
}

const ProjectionBlockList = React.memo(function ProjectionBlockList({
  sessionId,
  allBlocks,
  filteredBlocks,
  pipeline,
  expandedBlocks,
  onToggleBlock
}: {
  sessionId: string
  allBlocks: readonly ContextProjectionBlock[]
  filteredBlocks: readonly ContextProjectionBlock[]
  pipeline: ContextProjectionPipelineSummary
  expandedBlocks: ReadonlySet<number>
  onToggleBlock: (index: number) => void
}): React.JSX.Element {
  const {
    totalBlockTokens,
    prefixBlockCount,
    warmPrefixTokens,
    firstPrefixIndex,
    lastPrefixIndex
  } = React.useMemo(() => {
    let total = 0
    let prefixCount = 0
    let warmTokens = 0
    let firstIndex = 0
    let lastIndex = 0
    for (const block of allBlocks) {
      const tokens = getBlockTokens(block)
      total += tokens
      if (isCachedPrefixBlock(block)) {
        if (prefixCount === 0) firstIndex = block.index
        lastIndex = block.index
        prefixCount += 1
        warmTokens += tokens
      }
    }
    return {
      totalBlockTokens: total,
      prefixBlockCount: prefixCount,
      warmPrefixTokens: warmTokens,
      firstPrefixIndex: firstIndex,
      lastPrefixIndex: lastIndex
    }
  }, [allBlocks])

  const anthropicBreakpoints = React.useMemo(
    () => new Set(pipeline.anthropicCacheBreakpointIndices ?? []),
    [pipeline.anthropicCacheBreakpointIndices]
  )

  const {
    firstVisiblePrefixPos,
    lastVisiblePrefixPos,
    shouldRenderBoundaryAfterPrefix,
    shouldRenderStandaloneDivergence
  } = React.useMemo(() => {
    let firstPos = -1
    let lastPos = -1
    let hasDivergenceBlock = false
    for (let idx = 0; idx < filteredBlocks.length; idx += 1) {
      const block = filteredBlocks[idx]
      if (isCachedPrefixBlock(block)) {
        if (firstPos === -1) firstPos = idx
        lastPos = idx
      }
      if (pipeline.firstDivergenceIndex !== null && block.index === pipeline.firstDivergenceIndex) {
        hasDivergenceBlock = true
      }
    }
    const hasVisibleSuffixAfterPrefix = lastPos >= 0 && lastPos < filteredBlocks.length - 1
    const boundaryAfterPrefix =
      lastPos >= 0 &&
      (pipeline.prefixCacheStableBlocks > 0 || prefixBlockCount > 0) &&
      (hasVisibleSuffixAfterPrefix || pipeline.firstDivergenceIndex !== null)
    const standaloneDivergence =
      !boundaryAfterPrefix && pipeline.firstDivergenceIndex !== null && hasDivergenceBlock

    return {
      firstVisiblePrefixPos: firstPos,
      lastVisiblePrefixPos: lastPos,
      shouldRenderBoundaryAfterPrefix: boundaryAfterPrefix,
      shouldRenderStandaloneDivergence: standaloneDivergence
    }
  }, [
    filteredBlocks,
    pipeline.firstDivergenceIndex,
    pipeline.prefixCacheStableBlocks,
    prefixBlockCount
  ])

  const hasAnthropicBreakpoint = anthropicBreakpoints.size > 0

  return (
    <ol className="divide-y divide-border-hairline">
      {shouldRenderStandaloneDivergence && (
        <CacheBoundaryRule hasAnthropicBreakpoint={hasAnthropicBreakpoint} pipeline={pipeline} />
      )}
      {filteredBlocks.map((block, pos) => {
        const inCachedPrefix = isCachedPrefixBlock(block)
        return (
          <React.Fragment key={block.index}>
            {pos === firstVisiblePrefixPos && prefixBlockCount > 0 && (
              <li className="bg-success/[0.04] px-3 py-1.5" role="presentation">
                <div className="flex items-center gap-1.5 text-[11px] text-success tabular-nums">
                  <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" />
                  <span className="font-medium">
                    Frozen KV-Cache Prefix (
                    {firstPrefixIndex === lastPrefixIndex
                      ? `#${firstPrefixIndex}`
                      : `#${firstPrefixIndex} - #${lastPrefixIndex}`}
                    , {formatCompactTokens(warmPrefixTokens)} tok warm)
                  </span>
                </div>
              </li>
            )}
            <ProjectionBlockRow
              block={block}
              expanded={expandedBlocks.has(block.index)}
              inCachedPrefix={inCachedPrefix}
              isAnthropicBreakpoint={anthropicBreakpoints.has(block.index)}
              isDivergencePoint={pipeline.firstDivergenceIndex === block.index}
              isResponsesDeltaStart={pipeline.responsesDeltaStartIndex === block.index}
              sessionId={sessionId}
              totalBlockTokens={totalBlockTokens}
              onToggle={onToggleBlock}
            />
            {shouldRenderBoundaryAfterPrefix && pos === lastVisiblePrefixPos && (
              <CacheBoundaryRule
                hasAnthropicBreakpoint={hasAnthropicBreakpoint}
                pipeline={pipeline}
              />
            )}
          </React.Fragment>
        )
      })}
    </ol>
  )
})

export { ProjectionBlockList }
