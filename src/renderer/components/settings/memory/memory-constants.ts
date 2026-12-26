import type { MemoryDriftState, MemoryTaskPhase } from '@mico/protocol'
import { MAX_RECALLED_TOPICS, type MemoryItem } from '@shared/ipc/schemas/memory'

import type { SegmentedOption } from '../settings-controls'

type MemoryEditorState =
  | { kind: 'edit'; item?: MemoryItem }
  | { kind: 'forget'; item: MemoryItem }
  | { kind: 'history'; item: MemoryItem }

type ScopeFilter = 'all' | MemoryItem['scope']
type CategoryFilter = 'all' | MemoryItem['category']

const PAGE_SIZE = 15
const DEFAULT_MEMORY_ERROR = 'Could not update memory. Refresh and try again.'

const topicOptions = Array.from({ length: MAX_RECALLED_TOPICS + 1 }, (_, index) => ({
  label: String(index),
  value: String(index)
}))

const scopeFilterOptions: readonly { value: ScopeFilter; label: string }[] = [
  { value: 'all', label: 'All scopes' },
  { value: 'user', label: 'User' },
  { value: 'project', label: 'Project' }
]

const categoryFilterOptions: readonly { value: CategoryFilter; label: string }[] = [
  { value: 'all', label: 'All categories' },
  { value: 'user', label: 'Preference' },
  { value: 'feedback', label: 'Feedback' },
  { value: 'project', label: 'Project' },
  { value: 'reference', label: 'Reference' }
]

const taskPhaseOptions: readonly SegmentedOption<MemoryTaskPhase>[] = [
  { value: 'focused_execution', label: 'Focused execution' },
  { value: 'planning_or_qa', label: 'Planning & Q&A' },
  { value: 'verification', label: 'Verification' }
]

const categoryLabels = {
  user: 'Preference',
  feedback: 'Feedback',
  project: 'Project',
  reference: 'Reference'
} as const satisfies Record<MemoryItem['category'], string>

const exceptionDriftBadges = {
  moved: { label: 'Moved', variant: 'warning' },
  changed: { label: 'Changed', variant: 'warning' },
  unresolved: { label: 'Unresolved', variant: 'warning' },
  missing: { label: 'Missing file', variant: 'destructive' }
} as const satisfies Record<
  Exclude<MemoryDriftState, 'fresh' | 'unverified'>,
  { label: string; variant: 'warning' | 'destructive' }
>

export {
  categoryFilterOptions,
  categoryLabels,
  DEFAULT_MEMORY_ERROR,
  exceptionDriftBadges,
  type CategoryFilter,
  type MemoryEditorState,
  PAGE_SIZE,
  type ScopeFilter,
  scopeFilterOptions,
  taskPhaseOptions,
  topicOptions
}
