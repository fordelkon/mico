import {
  type MemoryKnowledgeClass,
  type MemoryPolicy,
  type MemoryRecord,
  type MemoryTaskPhase,
  resolveMemoryPolicy
} from '@mico/protocol'
import { HAN_BIGRAM_PATTERN } from '../../search/text-primitives'
import { driftRankingMultiplier } from '../governance'
import { hasMemorySource } from '../projection'
import { analyzeQuery, matchField, RankingCorpus } from './ranking'
import { extractDistinctiveTerms } from './text'

const VERIFICATION_PHASE_BOOST = 1.35
const KEY_MATCH_BOOST = 1.5
const MAX_BACKGROUND_STYLE_VARIANTS = 6

const FILE_LOOKUP_CLASS_PRIORITY = {
  constraint: 0,
  procedural: 1,
  belief: 2,
  preference: 3,
  episodic: 4
} satisfies Record<MemoryKnowledgeClass, number>

export interface SelectedRecallRecords {
  pinnedGuardrails: MemoryRecord[]
  exactTopics: MemoryRecord[]
  preferences: MemoryRecord[]
  repeatedStyles?: ReadonlySet<MemoryRecord>
  relatedTopics: MemoryRecord[]
}

interface SelectRecallOptions {
  taskPhase?: MemoryTaskPhase
}

interface RecallCandidate {
  record: MemoryRecord
  policy: MemoryPolicy
  exactKey: boolean
}

function mentionedTopicKeys(query: string): Set<string> {
  return new Set(
    query
      .normalize('NFKC')
      .toLowerCase()
      .match(/[a-z0-9][a-z0-9._-]*/gu)
      ?.map((key) => key.replace(/\.+$/u, ''))
  )
}

/**
 * Apply exact duplicate suppression at recall time, leaving every key searchable and editable.
 * Compare after ranking so a more relevant alias wins. Preserve explicitly requested keys
 * and distinguish different scopes, evidence and confidence even for identical text.
 */
function distinctSummaries(candidates: RecallCandidate[]): RecallCandidate[] {
  const seen = new Set<string>()
  return candidates.filter(({ record, policy, exactKey }) => {
    const identity = JSON.stringify([
      record.scope,
      record.projectId,
      record.category,
      policy.knowledgeClass,
      policy.enforcement,
      record.summary,
      record.content,
      record.conditions,
      record.exceptions,
      record.verificationState,
      record.taintLevel,
      record.driftState,
      record.provenance?.sourceKind,
      hasMemorySource(record),
      record.evidence
    ])
    if (seen.has(identity) && !exactKey) return false
    seen.add(identity)
    return true
  })
}

// A long series of similar style notes can crowd out an unrelated global preference.
// Sample only repeated wording in the background of a topic lookup. Keep the ranked
// originals intact for explicit requests, topic-free recall and SearchMemory.
function repeatedBackgroundStyles(
  preferences: readonly RecallCandidate[],
  query: string
): ReadonlySet<MemoryRecord> {
  const repeated = new Set<MemoryRecord>()
  if (preferences.length <= MAX_BACKGROUND_STYLE_VARIANTS) return repeated
  const queryTerms = new Set(extractDistinctiveTerms(query))
  if (!queryTerms.size) return repeated
  const namedNumbers = new Set(query.match(/\b\d+\b/g))
  const variants = new Map<string, number>()
  for (const { record, policy, exactKey } of preferences) {
    if (
      policy.knowledgeClass !== 'preference' ||
      policy.enforcement !== 'soft_style' ||
      record.conditions?.length ||
      record.exceptions?.length ||
      record.evidence?.length ||
      exactKey
    ) {
      continue
    }

    // Group numbered variants without stemming away differences such as "do not".
    // Keep numbers the user mentioned, along with any units attached to a number.
    const wording = record.summary.replace(/\b\d+\b/g, (n) => (namedNumbers.has(n) ? n : '#'))
    const signature = JSON.stringify([
      record.scope,
      record.projectId,
      record.category,
      record.provenance?.sourceKind,
      hasMemorySource(record),
      record.taintLevel,
      record.verificationState,
      record.driftState,
      wording
    ])
    const count = variants.get(signature) ?? 0
    if (count < MAX_BACKGROUND_STYLE_VARIANTS) {
      variants.set(signature, count + 1)
      continue
    }
    // A lone shared word in a longer question is weak evidence of relevance.
    const terms = extractDistinctiveTerms(record.summary)
    if (
      terms.length >= 4 &&
      terms.filter((term) => queryTerms.has(term)).length < Math.min(2, queryTerms.size) &&
      !extractDistinctiveTerms(record.key).some((term) => queryTerms.has(term))
    )
      repeated.add(record)
  }
  return repeated
}

/**
 * Deterministic comparator for file-path evidence lookup (`forFilePath`).
 * Ranks non-rejected pinned / `hard_guardrail` records first, then orders by
 * resolved `knowledgeClass` (`constraint > procedural > belief > preference > episodic`),
 * recency (`updatedAt` descending), and lexical `key` order.
 */
export function compareFileLookupPriority(left: MemoryRecord, right: MemoryRecord): number {
  const a = resolveMemoryPolicy(left)
  const b = resolveMemoryPolicy(right)
  const pinnedDiff =
    Number(b.group === 'pinned_guardrails') - Number(a.group === 'pinned_guardrails')
  if (pinnedDiff) return pinnedDiff
  const classDiff =
    FILE_LOOKUP_CLASS_PRIORITY[a.knowledgeClass] - FILE_LOOKUP_CLASS_PRIORITY[b.knowledgeClass]
  if (classDiff !== 0) return classDiff

  return right.updatedAt - left.updatedAt || left.key.localeCompare(right.key, 'en')
}

function eligibleInPhase(
  { record, policy, exactKey }: RecallCandidate,
  phase: MemoryTaskPhase
): boolean {
  if (record.verificationState === 'rejected' && phase !== 'verification') return false
  if (policy.group === 'pinned_guardrails' || exactKey) return true
  if (record.driftState === 'missing') return false
  if (phase !== 'planning_or_qa' && policy.knowledgeClass === 'episodic') return false
  if (
    phase === 'focused_execution' &&
    policy.knowledgeClass === 'belief' &&
    !record.evidence?.length
  )
    return false
  return !(
    phase === 'verification' &&
    policy.group === 'preferences' &&
    policy.knowledgeClass === 'preference' &&
    policy.enforcement === 'soft_style'
  )
}

// Shadow shared keys before filtering, even when the project record is rejected or stale.
function projectOverrides(records: readonly MemoryRecord[]): Iterable<MemoryRecord> {
  const byKey = new Map<string, MemoryRecord>()
  for (const record of records) {
    const prior = byKey.get(record.key)
    if (!prior || (prior.scope === 'user' && record.scope === 'project'))
      byKey.set(record.key, record)
  }
  return byKey.values()
}

/**
 * Selects Slot 0 pinned guardrails, Slot 1 exact mentioned keys, Slot 2
 * preferences/policies, and Slot 3 BM25/proximity topics using deterministic
 * `taskPhase` routing before serialization.
 */
export function selectRecallRecords(
  records: readonly MemoryRecord[],
  requestText: string,
  options: SelectRecallOptions = {}
): SelectedRecallRecords {
  const taskPhase: MemoryTaskPhase = options.taskPhase ?? 'planning_or_qa'
  // Long pastes often precede the actual question. Keep both ends in the same budget.
  const query =
    requestText.length <= 4096
      ? requestText
      : requestText.slice(0, 2048) + '\n' + requestText.slice(-2047)
  const mentionedKeys = mentionedTopicKeys(query)
  const pinnedRecords: RecallCandidate[] = []
  const preferenceRecords: RecallCandidate[] = []
  const eligibleTopics: RecallCandidate[] = []

  for (const record of projectOverrides(records)) {
    const policy = resolveMemoryPolicy(record)
    const candidate = { record, policy, exactKey: mentionedKeys.has(record.key) }
    if (!eligibleInPhase(candidate, taskPhase)) continue
    if (policy.group === 'pinned_guardrails') pinnedRecords.push(candidate)
    else if (policy.group === 'preferences') preferenceRecords.push(candidate)
    else eligibleTopics.push(candidate)
  }

  pinnedRecords.sort(
    (left, right) =>
      Number(right.policy.priority === 'guardrail') -
        Number(left.policy.priority === 'guardrail') ||
      Number(right.policy.knowledgeClass === 'constraint') -
        Number(left.policy.knowledgeClass === 'constraint') ||
      Number(right.exactKey) - Number(left.exactKey)
  )
  const pinnedGuardrails = distinctSummaries(pinnedRecords).map(({ record }) => record)
  preferenceRecords.sort(
    (left, right) =>
      Number(right.exactKey) - Number(left.exactKey) ||
      driftRankingMultiplier(right.record.driftState) -
        driftRankingMultiplier(left.record.driftState)
  )
  const distinctPreferences = distinctSummaries(preferenceRecords)
  const preferences = distinctPreferences.map(({ record }) => record)
  const topics = eligibleTopics.length ? rankTopics(eligibleTopics, query, taskPhase) : []
  // Only topics that fit the final byte budget consume a slot.
  return {
    pinnedGuardrails,
    exactTopics: topics.filter((item) => item.exactKey).map(({ record }) => record),
    preferences,
    repeatedStyles: topics.length
      ? repeatedBackgroundStyles(distinctPreferences, query)
      : undefined,
    relatedTopics: topics.filter((item) => !item.exactKey).map(({ record }) => record)
  }
}

function rankTopics(
  candidates: RecallCandidate[],
  query: string,
  taskPhase: MemoryTaskPhase
): RecallCandidate[] {
  const terms = analyzeQuery(query, 'recall')
  if (!terms.words.length && !terms.hanTerms.size) return candidates.filter((item) => item.exactKey)
  const { conceptCount } = terms
  const topicCount = candidates.length
  const corpus = new RankingCorpus()
  const analyzed: { candidate: RecallCandidate; field: ReturnType<typeof matchField> }[] = []
  for (const candidate of candidates) {
    const { key, summary } = candidate.record
    const field = matchField(`${key} ${summary}`, terms)
    corpus.add([field], field.hits.keys())
    // Unmatched documents contribute to the corpus but need no key index or score.
    if (field.hits.size || candidate.exactKey) analyzed.push({ candidate, field })
  }

  const scored = analyzed.map(({ candidate, field }) => {
    const { record, policy } = candidate
    const keyMatchedTerms = matchField(record.key, terms).hits
    let score = corpus.score(field, 0, field.hits.keys(), (term) =>
      keyMatchedTerms.has(term) ? KEY_MATCH_BOOST : 1
    )
    if (
      taskPhase === 'verification' &&
      (record.verificationState === 'rejected' ||
        policy.knowledgeClass === 'constraint' ||
        policy.knowledgeClass === 'procedural')
    )
      score *= VERIFICATION_PHASE_BOOST
    score *= driftRankingMultiplier(record.driftState)
    return { candidate, score, matchedTerms: field.hits, keyMatchedTerms }
  })

  const hasMultiTermMatch = scored.some((item) => item.matchedTerms.size >= 2)
  const related = scored.filter((item) => {
    if (item.candidate.exactKey) return true
    if (item.matchedTerms.size >= 2) return true
    if (item.matchedTerms.size !== 1 || hasMultiTermMatch) return false
    const singleTerm = item.matchedTerms.keys().next().value
    if (!singleTerm) return false
    const isHan = HAN_BIGRAM_PATTERN.test(singleTerm)
    const inKey = item.keyMatchedTerms.has(singleTerm)
    const substantive = isHan || singleTerm.length >= 4 || inKey
    if (!substantive) return false
    if (conceptCount <= 1) return true
    const df = corpus.frequencies.get(singleTerm) ?? 1
    const distinctive = topicCount < 4 || df / topicCount <= 0.5
    const focused = conceptCount <= 2 || (inKey && (isHan || singleTerm.length >= 4))
    return distinctive && focused
  })

  related.sort(
    (left, right) =>
      Number(right.candidate.exactKey) - Number(left.candidate.exactKey) || right.score - left.score
  )
  return distinctSummaries(related.map((item) => item.candidate))
}
