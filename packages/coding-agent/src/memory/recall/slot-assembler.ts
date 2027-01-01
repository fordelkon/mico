import {
  MAX_MEMORY_PREFERENCES_BYTES,
  MAX_RECALLED_TOPICS,
  MAX_SLOT0_GUARDRAIL_BYTES,
  type MemoryRecord
} from '@mico/protocol'
import {
  projectRecallSummary,
  type SerializedRecallSummary,
  serializeRecallSummaryLine
} from '../projection'
import {
  type SelectedRecallRecords,
  type SelectRecallOptions,
  selectRecallRecords
} from './slot-selector'

const RESERVED_SLOT3_TOPIC_BYTES = 1_536

export type { SerializedRecallSummary }

export interface PackedRecall {
  output: string
  records: readonly MemoryRecord[]
  summaries: readonly SerializedRecallSummary[]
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
