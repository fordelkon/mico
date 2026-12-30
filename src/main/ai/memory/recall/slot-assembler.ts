import type { MemoryRecord } from '@mico/coding-agent/knowledge'
import { MAX_RECALLED_TOPICS } from '@shared/ipc/schemas/memory'
import { applyStaleAnnotation } from '../evidence'
import {
  CATEGORY_DEFAULT_CLASS,
  CATEGORY_DEFAULT_ENFORCEMENT,
  MAX_MEMORY_PREFERENCES_BYTES,
  MAX_SLOT0_GUARDRAIL_BYTES
} from '../schema'
import {
  hasSource,
  type SelectedRecallRecords,
  type SelectRecallOptions,
  selectRecallRecords
} from './slot-selector'

const RESERVED_SLOT3_TOPIC_BYTES = 1_536

export interface SerializedRecallSummary {
  scope: MemoryRecord['scope']
  projectId?: string
  key: string
  revision: number
  category: MemoryRecord['category']
  summary: string
  verificationState?: MemoryRecord['verificationState']
  sourceKind?: 'user' | 'assistant'
  hasSource?: true
  hasEvidence?: true
  taintLevel?: MemoryRecord['taintLevel']
  conditions?: MemoryRecord['conditions']
  exceptions?: MemoryRecord['exceptions']
  knowledgeClass?: MemoryRecord['knowledgeClass']
  enforcement?: MemoryRecord['enforcement']
  pinned?: boolean
  driftState?: MemoryRecord['driftState']
}

export interface PackedRecall {
  output: string
  records: readonly MemoryRecord[]
  summaries: readonly SerializedRecallSummary[]
}

function projectRecallSummary(
  record: MemoryRecord,
  staleAnnotations?: ReadonlyMap<string, string>,
  lookupOnly = false
): SerializedRecallSummary {
  const annotated = staleAnnotations ? applyStaleAnnotation(record, staleAnnotations) : record
  // Keep receipt identity and trust signals compact; omit redundant defaults to stay within tight budgets.
  const payload: SerializedRecallSummary = {
    scope: annotated.scope,
    key: annotated.key,
    revision: annotated.revision,
    category: annotated.category,
    summary: lookupOnly
      ? 'Use SearchMemory with this key to check the full conditions and exceptions before applying.'
      : annotated.summary
  }
  if (annotated.projectId) payload.projectId = annotated.projectId
  if (annotated.verificationState) payload.verificationState = annotated.verificationState
  if (annotated.provenance?.sourceKind) payload.sourceKind = annotated.provenance.sourceKind
  if (hasSource(annotated)) payload.hasSource = true
  if (annotated.evidence?.length) payload.hasEvidence = true
  if (annotated.taintLevel === 'untrusted_context') payload.taintLevel = annotated.taintLevel
  if (!lookupOnly) {
    if (annotated.conditions?.length) payload.conditions = annotated.conditions
    if (annotated.exceptions?.length) payload.exceptions = annotated.exceptions
  }
  if (
    annotated.knowledgeClass &&
    annotated.knowledgeClass !== CATEGORY_DEFAULT_CLASS[annotated.category]
  ) {
    payload.knowledgeClass = annotated.knowledgeClass
  }
  if (
    annotated.enforcement &&
    annotated.enforcement !== CATEGORY_DEFAULT_ENFORCEMENT[annotated.category]
  ) {
    payload.enforcement = annotated.enforcement
  }
  if (annotated.pinned) payload.pinned = true
  if (
    annotated.driftState &&
    annotated.driftState !== 'fresh' &&
    annotated.driftState !== 'unverified'
  ) {
    payload.driftState = annotated.driftState
  }
  return payload
}

function serializeRecallSummaryLine(payload: SerializedRecallSummary): string {
  return JSON.stringify(payload).replaceAll('<', '\\u003c')
}

/**
 * Serializes TypeRetrieve slots into bounded JSONL summaries (total <= 8 KiB,
 * Slot 0 pinned/hard_guardrail reserved up to 2.5 KiB), escaping `<` as `\u003c`.
 */
export function packRecallSummaries(
  selected: SelectedRecallRecords,
  staleAnnotations?: ReadonlyMap<string, string>,
  topicLimit = MAX_RECALLED_TOPICS
): PackedRecall {
  const lines: string[] = []
  const records: MemoryRecord[] = []
  const summaries: SerializedRecallSummary[] = []
  let bytes = 0
  const limit = Math.min(MAX_RECALLED_TOPICS, topicLimit)

  function append(
    record: MemoryRecord,
    budgetLimit = MAX_MEMORY_PREFERENCES_BYTES,
    priority = false
  ): boolean {
    const start = bytes + (lines.length ? 1 : 0)
    let summary = projectRecallSummary(record, staleAnnotations)
    let line = serializeRecallSummaryLine(summary)
    let end = start + Buffer.byteLength(line, 'utf8')
    // Never present a conditional rule as unconditional by truncating its qualifiers.
    if (end > budgetLimit && priority && (record.conditions?.length || record.exceptions?.length)) {
      summary = projectRecallSummary(record, staleAnnotations, true)
      line = serializeRecallSummaryLine(summary)
      end = start + Buffer.byteLength(line, 'utf8')
    }
    if (end > budgetLimit) return false
    lines.push(line)
    records.push(record)
    summaries.push(summary)
    bytes = end
    return true
  }

  // Slot 0: Pinned constraints / hard guardrails (reserved up to 2.5 KiB slice).
  for (const record of selected.pinnedGuardrails ?? []) {
    append(record, MAX_SLOT0_GUARDRAIL_BYTES, true)
  }

  // Slot 1: Explicitly mentioned topic keys.
  let topics = 0
  for (const record of selected.exactTopics) {
    if (topics >= limit) break
    if (append(record, MAX_MEMORY_PREFERENCES_BYTES, true)) topics++
  }

  // Slot 2: Preferences / default policies (leave headroom for Slot 3 if related topics wait).
  const hasWaitingTopics = topics < limit && selected.relatedTopics.length > 0
  const preferenceCap = hasWaitingTopics
    ? Math.max(bytes, MAX_MEMORY_PREFERENCES_BYTES - RESERVED_SLOT3_TOPIC_BYTES)
    : MAX_MEMORY_PREFERENCES_BYTES
  const deferredPreferences: MemoryRecord[] = []
  for (const record of selected.preferences) {
    if ((topics > 0 || hasWaitingTopics) && selected.repeatedStyles?.has(record)) continue
    if (!append(record, preferenceCap)) {
      deferredPreferences.push(record)
    }
  }

  // Slot 3: BM25 + proximity topics.
  for (const record of selected.relatedTopics) {
    if (topics >= limit) break
    if (append(record)) topics++
  }

  // Fill any remaining unused Slot 3 headroom with deferred preferences.
  for (const record of deferredPreferences) {
    append(record)
  }

  return { output: lines.join('\n'), records, summaries }
}

export function formatRecallSummaries(
  selected: SelectedRecallRecords,
  staleAnnotations?: ReadonlyMap<string, string>,
  topicLimit = MAX_RECALLED_TOPICS
): string {
  return packRecallSummaries(selected, staleAnnotations, topicLimit).output
}

/** A pinned guardrail or named topic gets first claim on space, followed by preferences and relevant topics. */
export function recallSummaries(
  records: MemoryRecord[],
  requestText: string,
  staleAnnotations?: ReadonlyMap<string, string>,
  options?: SelectRecallOptions
): string {
  return formatRecallSummaries(selectRecallRecords(records, requestText, options), staleAnnotations)
}
