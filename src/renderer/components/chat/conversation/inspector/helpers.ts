import type {
  ContextProjectionBlock,
  ContextProjectionCompactionDecision,
  ContextProjectionDecisionStatus
} from '@mico/protocol'
import { SOURCE_LABEL } from '../context-projection-shared'

type BlockFilter = 'all' | 'ring1' | 'dynamic' | 'history' | 'tail' | 'processed' | 'changed'
type InspectorSubTab = 'assembly' | 'pipeline' | 'tools' | 'runs'

interface BlockFilterOption {
  readonly id: BlockFilter
  readonly label: string
}

const BASE_BLOCK_FILTERS: readonly BlockFilterOption[] = [
  { id: 'all', label: 'All' },
  { id: 'ring1', label: 'Ring-1' },
  { id: 'dynamic', label: 'Injected' },
  { id: 'history', label: 'History' },
  { id: 'tail', label: 'Tail' },
  { id: 'processed', label: 'Processed' }
]

const DECISION_STATUS_TEXT_CLASS = {
  admitted: 'text-success',
  skipped_budget: 'text-warning',
  skipped_policy: 'text-text-tertiary',
  empty: 'text-text-tertiary'
} as const satisfies Record<ContextProjectionDecisionStatus, string>

const COMPACTION_OUTCOME_TEXT_CLASS = {
  not_needed: 'text-text-tertiary',
  compacted: 'text-success',
  skipped_roi: 'text-warning',
  skipped_tail_of_run: 'text-text-tertiary',
  skipped_circuit_open: 'text-warning',
  skipped_no_source: 'text-text-tertiary',
  failed: 'text-destructive',
  cancelled: 'text-warning'
} as const satisfies Record<ContextProjectionCompactionDecision['outcome'], string>

function matchesBlockFilter(block: ContextProjectionBlock, filter: BlockFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'ring1') {
    return (
      block.ring === 'ring1_system' || block.ring === 'ring1_static' || block.ring === 'quarantine'
    )
  }
  if (filter === 'dynamic') {
    return block.ring === 'dynamic' || block.ring === 'extension' || block.ring === 'checkpoint'
  }
  if (filter === 'history') return block.ring === 'history'
  if (filter === 'tail') return block.ring === 'tail'
  if (filter === 'processed') return block.transforms.length > 0
  return block.diffStatus !== undefined && block.diffStatus !== 'unchanged'
}

function matchesBlockSearch(block: ContextProjectionBlock, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true
  if (block.label.toLowerCase().includes(normalizedQuery)) return true
  if (block.detail?.toLowerCase().includes(normalizedQuery)) return true
  if (SOURCE_LABEL[block.source].toLowerCase().includes(normalizedQuery)) return true
  if (block.source.toLowerCase().includes(normalizedQuery)) return true
  return block.parts.some(
    (part) =>
      part.toolName?.toLowerCase().includes(normalizedQuery) ||
      part.artifactHandle?.toLowerCase().includes(normalizedQuery) ||
      part.foldSpanKey?.toLowerCase().includes(normalizedQuery) ||
      part.crusherDetail?.toLowerCase().includes(normalizedQuery) ||
      part.text.toLowerCase().includes(normalizedQuery)
  )
}

export {
  BASE_BLOCK_FILTERS,
  type BlockFilter,
  type BlockFilterOption,
  COMPACTION_OUTCOME_TEXT_CLASS,
  DECISION_STATUS_TEXT_CLASS,
  type InspectorSubTab,
  matchesBlockFilter,
  matchesBlockSearch
}
