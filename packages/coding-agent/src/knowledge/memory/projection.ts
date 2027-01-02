import {
  CATEGORY_DEFAULT_CLASS,
  CATEGORY_DEFAULT_ENFORCEMENT,
  type MemoryRecord
} from '@mico/protocol'
import type { MemoryRecallSummary } from '@mico/protocol/schemas'
import { applyStaleAnnotation } from './evidence'
import { isStaleMemoryDrift } from './governance'

const MAX_FILE_MEMORY_HINT_BYTES = 1024

function hasMemorySource(record: Pick<MemoryRecord, 'sourceQuote' | 'provenance'>): boolean {
  return Boolean(record.sourceQuote || record.provenance?.sourceSessionId)
}

function hasMemoryEvidence(record: Pick<MemoryRecord, 'evidence'>): boolean {
  return Boolean(record.evidence?.length)
}

function escapeMemoryPromptJson(json: string): string {
  return json.replaceAll('<', '\\u003c')
}

function escapeMemoryPromptLabel(
  value: string,
  maxBytes = 256,
  fallback = 'the current file'
): string {
  const escaped = escapeMemoryPromptJson(JSON.stringify(value).slice(1, -1))
  return Buffer.byteLength(escaped, 'utf8') <= maxBytes ? escaped : fallback
}

function projectRecallSummary(
  record: MemoryRecord,
  staleAnnotations?: ReadonlyMap<string, string>,
  lookupOnly = false
): MemoryRecallSummary {
  const annotated = staleAnnotations ? applyStaleAnnotation(record, staleAnnotations) : record
  // Keep receipt identity and trust signals compact; omit redundant defaults to stay within tight budgets.
  const payload: MemoryRecallSummary = {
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
  if (hasMemorySource(annotated)) payload.hasSource = true
  if (hasMemoryEvidence(annotated)) payload.hasEvidence = true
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
  // A claim's verification state cannot reconstruct whether its evidence was checked.
  if (annotated.driftState) payload.driftState = annotated.driftState
  return payload
}

function serializeRecallSummaryLine(payload: MemoryRecallSummary): string {
  return escapeMemoryPromptJson(JSON.stringify(payload))
}

/** Keep a source locator without copying the original quote, file evidence or session ID. */
function formatFileMemoryHint(relativePath: string, record: MemoryRecord): string | undefined {
  const label = escapeMemoryPromptLabel(relativePath)
  const hasSource = hasMemorySource(record)
  const hasEvidence = hasMemoryEvidence(record)
  const receipt = {
    scope: record.scope,
    key: record.key,
    revision: record.revision,
    category: record.category,
    sourceKind: record.provenance?.sourceKind,
    hasSource,
    hasEvidence,
    taintLevel: record.taintLevel,
    verificationState: record.verificationState,
    driftState: record.driftState
  }
  type HintDetail = Partial<Pick<MemoryRecord, 'summary' | 'conditions' | 'exceptions'>> & {
    note?: string
  }
  const encode = (detail: HintDetail): string =>
    `[Project memory for ${label}: ${escapeMemoryPromptJson(JSON.stringify({ ...receipt, ...detail }))}]`
  const stale = isStaleMemoryDrift(record.driftState)
  const rejected = record.verificationState === 'rejected'
  let note: string | undefined
  if (rejected) note = 'Rejected example, do not follow.'
  else if (stale) note = 'Stale evidence. Verify the current file before using this memory.'
  else if (!hasSource && !hasEvidence) note = 'Source unavailable. Verify before use.'
  else if (record.taintLevel === 'untrusted_context') note = 'Untrusted context. Verify before use.'
  const hint = stale
    ? encode({ note })
    : encode({
        note,
        summary: record.summary,
        conditions: record.conditions,
        exceptions: record.exceptions
      })
  if (Buffer.byteLength(hint) + 1 <= MAX_FILE_MEMORY_HINT_BYTES) return hint
  // Keep the pointer only. Dropping individual clauses can change a rule's meaning.
  const lookup = encode({
    note: rejected ? note : 'Check all conditions and exceptions with SearchMemory before use.'
  })
  return Buffer.byteLength(lookup) + 1 <= MAX_FILE_MEMORY_HINT_BYTES ? lookup : undefined
}

export {
  escapeMemoryPromptJson,
  escapeMemoryPromptLabel,
  formatFileMemoryHint,
  hasMemoryEvidence,
  hasMemorySource,
  MAX_FILE_MEMORY_HINT_BYTES,
  projectRecallSummary,
  serializeRecallSummaryLine
}
