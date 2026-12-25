import type {
  ContextProjectionBucket,
  ContextProjectionCompactionDecision,
  ContextProjectionDecisionStatus,
  ContextProjectionMemoryDriftCounts,
  ContextProjectionMemorySlotEntry,
  ContextProjectionReportedUsage,
  ContextProjectionRing,
  ContextProjectionSourceKind,
  ContextProjectionStepSummary,
  ContextProjectionTransformKind
} from '@mico/coding-agent/contracts'
import type { DesktopSettings } from '@shared/ipc/schemas/preferences'

type BucketVisual = {
  readonly key: ContextProjectionBucket
  readonly label: string
  readonly swatchClass: string
}

type SelectedStepKey = {
  readonly runId: string
  readonly stepIndex: number
}

function toStepKey(key: SelectedStepKey): string {
  return `${key.runId}:${key.stepIndex}`
}

/**
 * Canonical 8-bucket Looseleaf semantic grammar shared across ContextProjectionInspector,
 * `/context` ContextReport, and UsageSettings > ContextInspector so light, dark, and
 * preset themes stay coherent with zero hardcoded hex literals.
 */
const PROJECTION_BUCKETS: readonly BucketVisual[] = [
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

const BUCKET_SWATCH_BY_KEY = {
  systemAndTools: 'bg-brand',
  workspaceGuidance: 'bg-(--ll-grass)',
  skillsAndMcpCatalog: 'bg-(--ll-teal)',
  recalledMemory: 'bg-(--ll-grape)',
  compactionCheckpoint: 'bg-(--ll-bubblegum)',
  conversationText: 'bg-(--ll-sky)',
  toolObservations: 'bg-(--ll-tangerine)',
  reasoning: 'bg-text-tertiary'
} as const satisfies Record<ContextProjectionBucket, string>

const RING_META = {
  ring1_system: { label: 'Ring-1 System', shortLabel: 'Ring-1', order: 0 },
  ring1_static: { label: 'Ring-1 Static', shortLabel: 'Ring-1', order: 1 },
  quarantine: { label: 'Quarantine', shortLabel: 'Quarantine', order: 2 },
  extension: { label: 'Extension', shortLabel: 'Extension', order: 3 },
  checkpoint: { label: 'Checkpoint', shortLabel: 'Checkpoint', order: 4 },
  history: { label: 'History', shortLabel: 'History', order: 5 },
  dynamic: { label: 'Dynamic', shortLabel: 'Dynamic', order: 6 },
  tail: { label: 'Tail', shortLabel: 'Tail', order: 7 }
} as const satisfies Record<
  ContextProjectionRing,
  { readonly label: string; readonly shortLabel: string; readonly order: number }
>

const SOURCE_LABEL = {
  system_prompt: 'System prompt',
  root_guidance: 'Workspace instructions',
  mcp_server_map: 'MCP server map',
  project_references: 'Project references',
  skill_catalog: 'Skill catalog',
  session_constraints: 'Session constraints',
  workspace_snapshot: 'Workspace snapshot',
  extension_context: 'Extension context',
  compaction_checkpoint: 'Conversation summary',
  user_message: 'User message',
  explicit_skill: 'Explicit skill',
  assistant_message: 'Assistant message',
  tool_result: 'Tool result',
  skill_suggestions: 'Skill suggestions',
  task_handoff: 'Task handoff',
  recalled_memory: 'Recalled memory',
  runtime_warning: 'Runtime warning',
  scoped_guidance: 'Scoped guidance',
  steering: 'Steering correction',
  continuation_prompt: 'Continuation prompt',
  tool_failure_warning: 'Tool failure warning',
  verification_gate: 'Verification gate',
  spec_critic: 'Spec critic',
  output_recovery: 'Output recovery',
  runtime_meter: 'Runtime meter',
  folded_span: 'Folded span'
} as const satisfies Record<ContextProjectionSourceKind, string>

const TRANSFORM_LABEL = {
  ingest_cap: 'Ingest cap',
  duplicate_collapse: 'Dedup',
  idle_ttl_sweep: 'Idle-TTL',
  sawtooth_phase1: 'Sawtooth P1',
  sawtooth_phase2: 'Sawtooth P2',
  smart_crusher: 'SmartCrusher',
  log_crusher: 'LogCrusher',
  head_tail_slice: 'Head/Tail',
  page_preview: 'Page preview',
  search_preview: 'Search preview',
  research_preview: 'Research preview',
  stage3_snip: 'Stage-3 Snip',
  stage4_fold: 'FoldContext',
  write_archived: 'Write archived',
  anchor_stripped: 'Anchor stripped'
} as const satisfies Record<ContextProjectionTransformKind, string>

const DECISION_STATUS_META = {
  admitted: { label: 'Admitted', variant: 'success', order: 0 },
  skipped_budget: { label: 'Budget skipped', variant: 'warning', order: 1 },
  skipped_policy: { label: 'Policy skipped', variant: 'outline', order: 2 },
  empty: { label: 'Empty', variant: 'outline', order: 3 }
} as const satisfies Record<
  ContextProjectionDecisionStatus,
  {
    readonly label: string
    readonly variant: 'success' | 'warning' | 'outline'
    readonly order: number
  }
>

const MEMORY_SLOT_LABEL = {
  pinned_guardrails: 'Guardrails',
  preferences: 'Preferences',
  topics: 'Topics',
  other: 'Other'
} as const satisfies Record<ContextProjectionMemorySlotEntry['slot'], string>

type MemoryDriftKey = keyof ContextProjectionMemoryDriftCounts

const MEMORY_DRIFT_META = {
  fresh: { label: 'Fresh', variant: 'success' },
  moved: { label: 'Moved', variant: 'outline' },
  changed: { label: 'Changed', variant: 'warning' },
  unresolved: { label: 'Unresolved', variant: 'warning' },
  missing: { label: 'Missing', variant: 'destructive' },
  unverified: { label: 'Unverified', variant: 'outline' }
} as const satisfies Record<
  MemoryDriftKey,
  { readonly label: string; readonly variant: 'success' | 'warning' | 'destructive' | 'outline' }
>

const MEMORY_DRIFT_KEYS: readonly MemoryDriftKey[] = [
  'fresh',
  'moved',
  'changed',
  'unresolved',
  'missing',
  'unverified'
]

const COMPACTION_OUTCOME_META = {
  not_needed: { label: 'Not needed', variant: 'outline' },
  compacted: { label: 'Compacted', variant: 'success' },
  skipped_roi: { label: 'Skipped (ROI)', variant: 'warning' },
  skipped_tail_of_run: { label: 'Skipped (tail)', variant: 'outline' },
  skipped_circuit_open: { label: 'Circuit open', variant: 'warning' },
  skipped_no_source: { label: 'No source', variant: 'outline' },
  failed: { label: 'Failed', variant: 'destructive' },
  cancelled: { label: 'Cancelled', variant: 'warning' }
} as const satisfies Record<
  ContextProjectionCompactionDecision['outcome'],
  { readonly label: string; readonly variant: 'success' | 'warning' | 'destructive' | 'outline' }
>

const AUXILIARY_SOURCE_LABEL = {
  subagent_step: 'Subagent',
  critic_step: 'Spec critic',
  compaction_step: 'Compaction',
  classifier_step: 'Permission classifier'
} as const

const TASK_PHASE_LABEL = {
  focused_execution: 'Focused execution',
  verification: 'Verification',
  planning_or_qa: 'Planning / QA'
} as const

function formatWireProtocol(protocol: string | undefined): string {
  switch (protocol) {
    case 'anthropic-compatible':
      return 'Anthropic Messages'
    case 'openai-responses':
      return 'OpenAI Responses'
    case 'openai-compatible':
      return 'OpenAI Chat Completions'
    case 'ollama':
      return 'Ollama'
    default:
      return protocol ?? 'Default'
  }
}

const numberFormat = new Intl.NumberFormat('en-US')

function formatTokens(value: number): string {
  return numberFormat.format(Math.max(0, Math.round(value)))
}

function formatCompactTokens(value: number): string {
  const abs = Math.abs(value)
  const sign = value < 0 ? '-' : ''
  if (abs >= 10_000) return `${sign}${(abs / 1_000).toFixed(1)}k`
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(2)}k`
  return `${sign}${Math.round(abs)}`
}

function formatSignedCompactTokens(value: number): string {
  if (value === 0) return '0'
  return `${value > 0 ? '+' : ''}${formatCompactTokens(value)}`
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

function formatPercent(part: number, total: number): string {
  if (!total || total <= 0) return '0%'
  const pct = (part * 100) / total
  if (pct > 0 && pct < 0.1) return '<0.1%'
  return `${Number(pct.toFixed(1))}%`
}

function formatElapsed(elapsedMs: number): string {
  return elapsedMs < 1000 ? `${elapsedMs} ms` : `${(elapsedMs / 1000).toFixed(1)} s`
}

function getStepReportedInputTotal(
  step: Pick<
    ContextProjectionStepSummary,
    'reportedInputTokens' | 'reportedCachedInputTokens' | 'reportedCacheWriteTokens'
  >
): number | null {
  if (
    step.reportedInputTokens === null &&
    step.reportedCachedInputTokens === null &&
    step.reportedCacheWriteTokens === null
  ) {
    return null
  }
  return (
    (step.reportedInputTokens ?? 0) +
    (step.reportedCachedInputTokens ?? 0) +
    (step.reportedCacheWriteTokens ?? 0)
  )
}

function getUsageReportedInputTotal(usage?: ContextProjectionReportedUsage): number | null {
  if (
    !usage ||
    (usage.inputTokens === null &&
      usage.cachedInputTokens === null &&
      usage.cacheWriteTokens === null)
  ) {
    return null
  }
  return (usage.inputTokens ?? 0) + (usage.cachedInputTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
}

function hasReportedUsageSummary(step: ContextProjectionStepSummary): boolean {
  return (
    step.reportedInputTokens !== null ||
    step.reportedCachedInputTokens !== null ||
    step.reportedCacheWriteTokens !== null ||
    step.reportedTotalTokens !== null
  )
}

function hasSnapshotReportedUsage(usage?: ContextProjectionReportedUsage): boolean {
  return Boolean(
    usage &&
      (usage.inputTokens !== null ||
        usage.cachedInputTokens !== null ||
        usage.cacheWriteTokens !== null ||
        usage.totalTokens !== null)
  )
}

function formatCalibrationResidual(estimated: number, reported: number): string | null {
  if (reported <= 0) return null
  const pct = ((estimated - reported) * 100) / reported
  const rounded = Number(pct.toFixed(1))
  const sign = rounded > 0 ? '+' : ''
  return `est ${sign}${rounded}%`
}

function parseAutoCompactionPercent(
  preference: DesktopSettings['autoCompaction'] | undefined
): number | null {
  if (preference === '70') return 70
  if (preference === '80') return 80
  if (preference === '90') return 90
  return null
}

function sortStepsChronologically(
  steps: readonly ContextProjectionStepSummary[]
): ContextProjectionStepSummary[] {
  return steps.toSorted((left, right) => {
    if (left.turnOrdinal !== right.turnOrdinal) return left.turnOrdinal - right.turnOrdinal
    if (left.attempt !== right.attempt) return left.attempt - right.attempt
    if (left.stepIndex !== right.stepIndex) return left.stepIndex - right.stepIndex
    return left.createdAt - right.createdAt
  })
}

export type { BucketVisual, MemoryDriftKey, SelectedStepKey }
export {
  AUXILIARY_SOURCE_LABEL,
  BUCKET_SWATCH_BY_KEY,
  COMPACTION_OUTCOME_META,
  DECISION_STATUS_META,
  formatBytes,
  formatCalibrationResidual,
  formatCompactTokens,
  formatElapsed,
  formatPercent,
  formatSignedCompactTokens,
  formatTokens,
  formatWireProtocol,
  getStepReportedInputTotal,
  getUsageReportedInputTotal,
  hasReportedUsageSummary,
  hasSnapshotReportedUsage,
  MEMORY_DRIFT_KEYS,
  MEMORY_DRIFT_META,
  MEMORY_SLOT_LABEL,
  PROJECTION_BUCKETS,
  parseAutoCompactionPercent,
  RING_META,
  SOURCE_LABEL,
  sortStepsChronologically,
  TASK_PHASE_LABEL,
  TRANSFORM_LABEL,
  toStepKey
}
