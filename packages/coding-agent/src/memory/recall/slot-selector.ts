import {
  type MemoryKnowledgeClass,
  type MemoryRecord,
  type MemoryTaskPhase,
  resolveKnowledgeDefaults
} from '@mico/protocol'
import { bm25Idf, HAN_BIGRAM_PATTERN } from '../../search/text-primitives'
import { hasMemorySource } from '../projection'
import {
  bm25TfNorm,
  buildFieldIndex,
  hasFieldProximityCooccurrence,
  matchHanTermsInField,
  matchWordInField,
  PROXIMITY_BOOST
} from './field-match'
import {
  commonWords,
  driftRankingMultiplier,
  extractDistinctiveTerms,
  extractHanRuns,
  extractWordFrequencies,
  normalizeMemoryText,
  type QueryWordSpec,
  queryWordSpec
} from './text'

const VERIFICATION_PHASE_BOOST = 1.35
const MAX_BACKGROUND_STYLE_VARIANTS = 6

const FILE_LOOKUP_CLASS_PRIORITY = {
  constraint: 0,
  procedural: 1,
  belief: 2,
  preference: 3,
  episodic: 4
} satisfies Record<MemoryKnowledgeClass, number>

export interface SelectedRecallRecords {
  pinnedGuardrails?: MemoryRecord[]
  exactTopics: MemoryRecord[]
  preferences: MemoryRecord[]
  repeatedStyles?: ReadonlySet<MemoryRecord>
  relatedTopics: MemoryRecord[]
}

export interface SelectRecallOptions {
  taskPhase?: MemoryTaskPhase
}

interface RecallQueryAnalysis {
  queryWords: QueryWordSpec[]
  hanQueryTerms: Set<string>
  conceptCount: number
  mentionedKeys: Set<string>
}

function analyzeRecallQuery(query: string): RecallQueryAnalysis {
  const normalized = normalizeMemoryText(query)
  const wordFreqs = extractWordFrequencies(normalized, 2, true)
  const queryWords = Array.from(wordFreqs.keys(), queryWordSpec)
  const hanQueryTerms = new Set<string>()
  let conceptCount = wordFreqs.size

  for (const run of extractHanRuns(normalized)) {
    if (run.length < 2) continue
    for (let index = 0; index <= run.length - 2; index++) {
      const pair = run.slice(index, index + 2)
      if (!commonWords.has(pair)) hanQueryTerms.add(pair)
    }
    let cursor = 0
    while (cursor <= run.length - 2) {
      const pair = run.slice(cursor, cursor + 2)
      if (commonWords.has(pair)) {
        cursor += 2
        continue
      }
      conceptCount += 1
      cursor += 2
    }
  }

  const mentionedKeys = new Set(
    query
      .normalize('NFKC')
      .toLowerCase()
      .match(/[a-z0-9][a-z0-9._-]*/gu)
      ?.map((key) => key.replace(/\.+$/u, ''))
  )

  return { queryWords, hanQueryTerms, conceptCount, mentionedKeys }
}

/**
 * Apply exact duplicate suppression at recall time, leaving every key searchable and editable.
 * Compare after ranking so a more relevant alias wins. Preserve explicitly requested keys
 * and distinguish different scopes, evidence and confidence even for identical text.
 */
function distinctSummaries(records: MemoryRecord[], mentionedKeys: Set<string>): MemoryRecord[] {
  const seen = new Set<string>()
  return records.filter((record) => {
    const identity = JSON.stringify([
      record.scope,
      record.projectId,
      record.category,
      record.knowledgeClass,
      record.enforcement,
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
    if (seen.has(identity) && !mentionedKeys.has(record.key)) return false
    seen.add(identity)
    return true
  })
}

// A long series of similar style notes can crowd out an unrelated global preference.
// Sample only repeated wording in the background of a topic lookup. Keep the ranked
// originals intact for explicit requests, topic-free recall and SearchMemory.
function repeatedBackgroundStyles(
  preferences: readonly MemoryRecord[],
  query: string,
  mentionedKeys: ReadonlySet<string>
): ReadonlySet<MemoryRecord> {
  const repeated = new Set<MemoryRecord>()
  if (preferences.length <= MAX_BACKGROUND_STYLE_VARIANTS) return repeated
  const queryTerms = new Set(extractDistinctiveTerms(query))
  if (!queryTerms.size) return repeated
  const namedNumbers = new Set(query.match(/\b\d+\b/g))
  const variants = new Map<string, number>()
  for (const record of preferences) {
    const { knowledgeClass, enforcement } = resolveKnowledgeDefaults(
      record.category,
      record.knowledgeClass,
      record.enforcement
    )
    if (
      knowledgeClass !== 'preference' ||
      enforcement !== 'soft_style' ||
      record.conditions?.length ||
      record.exceptions?.length ||
      record.evidence?.length ||
      mentionedKeys.has(record.key)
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

function isPinnedGuardrailRecord(record: MemoryRecord): boolean {
  return record.enforcement === 'hard_guardrail' || record.pinned === true
}

/**
 * Deterministic comparator for file-path evidence lookup (`forFilePath`).
 * Ranks non-rejected pinned / `hard_guardrail` records first, then orders by
 * resolved `knowledgeClass` (`constraint > procedural > belief > preference > episodic`),
 * recency (`updatedAt` descending), and lexical `key` order.
 */
export function compareFileLookupPriority(left: MemoryRecord, right: MemoryRecord): number {
  const leftPinned = Number(left.verificationState !== 'rejected' && isPinnedGuardrailRecord(left))
  const rightPinned = Number(
    right.verificationState !== 'rejected' && isPinnedGuardrailRecord(right)
  )
  if (leftPinned !== rightPinned) return rightPinned - leftPinned

  const leftClass = resolveKnowledgeDefaults(
    left.category,
    left.knowledgeClass,
    left.enforcement
  ).knowledgeClass
  const rightClass = resolveKnowledgeDefaults(
    right.category,
    right.knowledgeClass,
    right.enforcement
  ).knowledgeClass
  const classDiff = FILE_LOOKUP_CLASS_PRIORITY[leftClass] - FILE_LOOKUP_CLASS_PRIORITY[rightClass]
  if (classDiff !== 0) return classDiff

  return right.updatedAt - left.updatedAt || left.key.localeCompare(right.key, 'en')
}

function isTopicAllowedInPhase(
  record: MemoryRecord,
  taskPhase: MemoryTaskPhase,
  exactKey: boolean
): boolean {
  if (exactKey) return true
  const { knowledgeClass } = resolveKnowledgeDefaults(
    record.category,
    record.knowledgeClass,
    record.enforcement
  )
  if (taskPhase === 'focused_execution') {
    if (knowledgeClass === 'episodic') return false
    if (knowledgeClass === 'belief' && !record.evidence?.length) return false
    return true
  }
  if (taskPhase === 'verification') {
    if (knowledgeClass === 'episodic') return false
    return true
  }
  // planning_or_qa runs full TypeRetrieve (including episodic).
  return true
}

/**
 * Selects Slot 0 pinned guardrails, Slot 1 exact mentioned keys, Slot 2
 * preferences/policies, and Slot 3 BM25/proximity topics using deterministic
 * `taskPhase` routing before serialization.
 */
export function selectRecallRecords(
  records: MemoryRecord[],
  requestText: string,
  options: SelectRecallOptions = {}
): SelectedRecallRecords {
  const taskPhase: MemoryTaskPhase = options.taskPhase ?? 'planning_or_qa'
  // Long pastes often precede the actual question. Keep both ends in the same budget.
  const query =
    requestText.length <= 4096
      ? requestText
      : requestText.slice(0, 2048) + '\n' + requestText.slice(-2047)
  const { queryWords, hanQueryTerms, conceptCount, mentionedKeys } = analyzeRecallQuery(query)

  const pinnedRecords: MemoryRecord[] = []
  const preferenceRecords: MemoryRecord[] = []
  const topicRecords: MemoryRecord[] = []

  // Resolve project overrides before scoring. A shared record cannot displace
  // the project version by matching more words or by using another category.
  const seen = new Set<string>()
  for (const record of records) {
    if (seen.has(record.key)) continue
    seen.add(record.key)

    const exactKey = mentionedKeys.has(record.key)
    const isRejected = record.verificationState === 'rejected'
    const slot0 = !isRejected && isPinnedGuardrailRecord(record)

    // Missing evidence records are omitted from auto-recall unless pinned/guardrail or explicitly named.
    if (record.driftState === 'missing' && !slot0 && !exactKey) {
      continue
    }

    // Outside verification phase, rejected records stay excluded (and block user fallback).
    if (isRejected && taskPhase !== 'verification') {
      continue
    }

    if (slot0) {
      pinnedRecords.push(record)
      continue
    }

    if (isRejected) {
      // In verification phase, rejected dead-ends participate as topic dead-ends.
      topicRecords.push(record)
      continue
    }

    const { knowledgeClass, enforcement } = resolveKnowledgeDefaults(
      record.category,
      record.knowledgeClass,
      record.enforcement
    )
    const isPreferenceSlot = knowledgeClass === 'preference' || knowledgeClass === 'constraint'

    if (isPreferenceSlot) {
      // Verification favors constraints & default policies over soft style notes unless mentioned.
      if (
        taskPhase === 'verification' &&
        knowledgeClass === 'preference' &&
        enforcement === 'soft_style' &&
        !exactKey
      ) {
        continue
      }
      preferenceRecords.push(record)
    } else {
      topicRecords.push(record)
    }
  }

  pinnedRecords.sort((left, right) => {
    const leftGuard = Number(left.enforcement === 'hard_guardrail')
    const rightGuard = Number(right.enforcement === 'hard_guardrail')
    if (leftGuard !== rightGuard) return rightGuard - leftGuard
    const leftClass = resolveKnowledgeDefaults(
      left.category,
      left.knowledgeClass,
      left.enforcement
    ).knowledgeClass
    const rightClass = resolveKnowledgeDefaults(
      right.category,
      right.knowledgeClass,
      right.enforcement
    ).knowledgeClass
    const leftConstraint = Number(leftClass === 'constraint')
    const rightConstraint = Number(rightClass === 'constraint')
    if (leftConstraint !== rightConstraint) return rightConstraint - leftConstraint
    return Number(mentionedKeys.has(right.key)) - Number(mentionedKeys.has(left.key))
  })
  const pinnedGuardrails = distinctSummaries(pinnedRecords, mentionedKeys)

  preferenceRecords.sort(
    (left, right) =>
      Number(mentionedKeys.has(right.key)) - Number(mentionedKeys.has(left.key)) ||
      driftRankingMultiplier(right.driftState) - driftRankingMultiplier(left.driftState)
  )
  const preferences = distinctSummaries(preferenceRecords, mentionedKeys)

  const eligibleTopics = topicRecords.filter((record) =>
    isTopicAllowedInPhase(record, taskPhase, mentionedKeys.has(record.key))
  )

  const totalQueryTerms = queryWords.length + hanQueryTerms.size
  if (!eligibleTopics.length || (!totalQueryTerms && !mentionedKeys.size)) {
    return { pinnedGuardrails, exactTopics: [], preferences, relatedTopics: [] }
  }

  const documentFrequency = new Map<string, number>()
  let totalDocLength = 0
  const analyzed = eligibleTopics.map((record) => {
    const exactKey = mentionedKeys.has(record.key)
    const keyField = buildFieldIndex(record.key, 2, true)
    const docField = buildFieldIndex(`${record.key} ${record.summary}`, 2, true)
    totalDocLength += docField.docLength

    const docMatchedTerms = new Map<string, { count: number; weight: number }>()
    const docOffsets = new Map<string, readonly number[]>()
    const keyMatchedTerms = new Set<string>()

    for (const q of queryWords) {
      const keyHit = matchWordInField(keyField, q.word, q.stem, q.altStem, false)
      if (keyHit) keyMatchedTerms.add(q.word)
      const docHit = matchWordInField(docField, q.word, q.stem, q.altStem, false)
      if (docHit) {
        docMatchedTerms.set(q.word, { count: docHit.count, weight: docHit.weight })
        docOffsets.set(q.word, docHit.offsets)
      }
    }

    const keyHan = matchHanTermsInField(keyField, hanQueryTerms)
    for (const term of keyHan.freqs.keys()) keyMatchedTerms.add(term)
    const docHan = matchHanTermsInField(docField, hanQueryTerms)
    for (const [term, count] of docHan.freqs) {
      docMatchedTerms.set(term, { count, weight: 1 })
      docOffsets.set(term, docHan.offsets.get(term) ?? [])
    }

    for (const term of docMatchedTerms.keys()) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1)
    }
    return {
      record,
      exactKey,
      docLength: docField.docLength,
      docMatchedTerms,
      docOffsets,
      keyMatchedTerms
    }
  })

  const topicCount = eligibleTopics.length
  const avgDocLength = Math.max(1, totalDocLength / topicCount)

  const scored = analyzed.map(
    ({ record, exactKey, docLength, docMatchedTerms, docOffsets, keyMatchedTerms }) => {
      let score = 0
      for (const [term, hit] of docMatchedTerms) {
        const df = documentFrequency.get(term) ?? 1
        const idf = bm25Idf(topicCount, df)
        const tfNorm = bm25TfNorm(hit.count, docLength, avgDocLength)
        const keyBoost = keyMatchedTerms.has(term) ? 1.5 : 1
        score += idf * tfNorm * hit.weight * keyBoost
      }
      if (totalQueryTerms >= 2 && hasFieldProximityCooccurrence(docOffsets)) {
        score *= PROXIMITY_BOOST
      }
      if (taskPhase === 'verification') {
        const { knowledgeClass } = resolveKnowledgeDefaults(
          record.category,
          record.knowledgeClass,
          record.enforcement
        )
        if (
          record.verificationState === 'rejected' ||
          knowledgeClass === 'constraint' ||
          knowledgeClass === 'procedural'
        ) {
          score *= VERIFICATION_PHASE_BOOST
        }
      }
      score *= driftRankingMultiplier(record.driftState)
      return {
        record,
        exactKey,
        score,
        matchedCount: docMatchedTerms.size,
        matchedTerms: docMatchedTerms,
        keyMatchedTerms
      }
    }
  )

  const hasMultiTermMatch = scored.some((item) => item.matchedCount >= 2)
  const related = scored.filter((item) => {
    if (item.exactKey) return true
    if (item.matchedCount >= 2) return true
    if (item.matchedCount !== 1 || hasMultiTermMatch) return false
    const singleTerm = item.matchedTerms.keys().next().value
    if (!singleTerm) return false
    const isHan = HAN_BIGRAM_PATTERN.test(singleTerm)
    const inKey = item.keyMatchedTerms.has(singleTerm)
    const substantive = isHan || singleTerm.length >= 4 || inKey
    if (!substantive) return false
    if (conceptCount <= 1) return true
    const df = documentFrequency.get(singleTerm) ?? 1
    const distinctive = topicCount < 4 || df / topicCount <= 0.5
    const focused = conceptCount <= 2 || (inKey && (isHan || singleTerm.length >= 4))
    return distinctive && focused
  })

  related.sort(
    (left, right) => Number(right.exactKey) - Number(left.exactKey) || right.score - left.score
  )

  const topics = distinctSummaries(
    related.map((item) => item.record),
    mentionedKeys
  )
  // Apply the topic limit only when complete lines fit. Oversized candidates
  // must not consume a slot or prevent a later, smaller match from fitting.
  return {
    pinnedGuardrails,
    exactTopics: topics.filter((record) => mentionedKeys.has(record.key)),
    preferences,
    repeatedStyles: topics.length
      ? repeatedBackgroundStyles(preferences, query, mentionedKeys)
      : undefined,
    relatedTopics: topics.filter((record) => !mentionedKeys.has(record.key))
  }
}
