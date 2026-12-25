/**
 * Zero-model TypeRetrieve + BM25 memory recall and search ranking.
 *
 * Architectural rationale:
 * - TypeRetrieve budget partitioning (`selectRecallRecords` / `formatRecallSummaries`):
 *   - Slot 0: Pinned `constraint` / `hard_guardrail` (up to 2.5 KiB reserved slice,
 *     never crowded out by preferences or episodic memories).
 *   - Slot 1: Explicitly mentioned keys.
 *   - Slot 2: Conditional `preference` / `default_policy`.
 *   - Slot 3: BM25 + proximity topics (`procedural`, `belief`, and `episodic`
 *     only in `planning_or_qa`).
 * - Deterministic `taskPhase` routing:
 *   - `focused_execution`: suppresses broad `episodic` and non-file-bound `belief`.
 *   - `verification`: favors `constraint`, `procedural`, and `rejected` dead-ends.
 *   - `planning_or_qa`: runs full TypeRetrieve.
 * - Inspired by `Brain4Agent` zero-model BM25 retrieval:
 *   1. Asymmetric wide index / narrow query normalization with lightweight English
 *      suffix stemming (`stemEnglishWord`) and EN/ZH stopword + question-word removal.
 *   2. 1-edit Damerau-Levenshtein typo tolerance for query words >= 5 chars
 *      (`MIN_FUZZY_TERM_LENGTH`) against tokens >= 4 chars (`0.85x` discount).
 *   3. 40-character proximity boost (`1.25x`) per field when >= 2 distinct query
 *      terms co-occur within 40 characters.
 *   4. Evidence-first abstention (`rankSearchRecordsDetailed`) reporting
 *      `abstained`, `unmatchedTerms`, `corpusMissing`, `termFrequencies`, and
 *      `perRecordMissingTerms`.
 *   5. Drift-state ranking penalty (`changed`/`unresolved`: 0.5x, `missing`: 0.2x
 *      in search and omitted from auto-recall unless pinned/guardrail or explicitly named).
 */

import type { MemoryRecord } from '@mico/coding-agent'
import { MAX_RECALLED_TOPICS } from '@shared/ipc/schemas/memory'
import { applyStaleAnnotation, recordIdentity } from './evidence'
import {
  CATEGORY_DEFAULT_CLASS,
  CATEGORY_DEFAULT_ENFORCEMENT,
  MAX_MEMORY_PREFERENCES_BYTES,
  MAX_SLOT0_GUARDRAIL_BYTES,
  type MemoryDriftState,
  type MemoryTaskPhase,
  resolveKnowledgeDefaults
} from './schema'

const BM25_K1 = 1.2
const BM25_B = 0.75
const MIN_FUZZY_TERM_LENGTH = 5
const MIN_FUZZY_CANDIDATE_LENGTH = 4
const STEM_MATCH_WEIGHT = 0.95
const PREFIX_MATCH_WEIGHT = 0.88
const FUZZY_MATCH_DISCOUNT = 0.85
const SUBSTRING_MATCH_WEIGHT = 0.4
const PROXIMITY_WINDOW_CHARS = 40
const PROXIMITY_BOOST = 1.25
const MIN_WEAK_QUALITY_SCORE = 0.15
const VERIFICATION_PHASE_BOOST = 1.35
const MAX_PARTIAL_MISSING_RECORDS = 10
const RESERVED_SLOT3_TOPIC_BYTES = 1_536
const MAX_BACKGROUND_STYLE_VARIANTS = 6

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' })
const commonWords = new Set([
  'the',
  'and',
  'are',
  'for',
  'from',
  'that',
  'this',
  'with',
  'what',
  'how',
  'who',
  'why',
  'can',
  'you',
  'please',
  'our',
  'should',
  'when',
  'does',
  'did',
  'about',
  'have',
  'has',
  'had',
  'not',
  'but',
  'was',
  'were',
  'will',
  'would',
  'could',
  'into',
  'your',
  'they',
  'them',
  'their',
  'here',
  'there',
  'where',
  'which',
  'just',
  'also',
  'some',
  'very',
  'more',
  'most',
  'only',
  'then',
  'than',
  '我们',
  '你们',
  '他们',
  '怎么',
  '怎样',
  '如何',
  '请问',
  '这个',
  '那个',
  '一下',
  '什么',
  '为什么',
  '为何',
  '是否',
  '可以',
  '能否',
  '帮我',
  '哪些',
  '哪个',
  '这里',
  '那里'
])

const HAN_BIGRAM = /^\p{Script=Han}{2}$/u
const ASCII_ALPHA = /^[a-z]+$/
const ASCII_ALNUM = /^[a-z0-9]+$/
const HAS_VOWEL = /[aeiouy]/

interface SelectedRecallRecords {
  pinnedGuardrails?: MemoryRecord[]
  exactTopics: MemoryRecord[]
  preferences: MemoryRecord[]
  repeatedStyles?: ReadonlySet<MemoryRecord>
  relatedTopics: MemoryRecord[]
}

interface PackedRecall {
  output: string
  records: readonly MemoryRecord[]
  summaries: readonly SerializedRecallSummary[]
}

interface SelectRecallOptions {
  taskPhase?: MemoryTaskPhase
}

interface DetailedSearchRanking {
  records: MemoryRecord[]
  abstained: boolean
  unmatchedTerms: string[]
  corpusMissing: string[]
  termFrequencies: Record<string, number>
  perRecordMissingTerms: Record<string, string[]>
}

interface TokenOccurrence {
  word: string
  stem: string
  altStem?: string
  offset: number
}

interface HanRunOccurrence {
  text: string
  offset: number
}

interface FieldIndex {
  normalized: string
  docLength: number
  wordFreqs: Map<string, number>
  wordOffsets: Map<string, number[]>
  stemFreqs: Map<string, number>
  stemOffsets: Map<string, number[]>
  tokens: TokenOccurrence[]
  hanRuns: HanRunOccurrence[]
}

type WordMatchKind = 'exact' | 'stem' | 'prefix' | 'fuzzy' | 'substring'

interface FieldTermMatch {
  count: number
  weight: number
  kind: WordMatchKind
  offsets: readonly number[]
}

interface HanFieldMatches {
  freqs: Map<string, number>
  offsets: Map<string, number[]>
}

interface QueryWordSpec {
  word: string
  stem: string
  altStem?: string
}

/**
 * Returns the ranking score multiplier for a record's evidence drift state.
 * `changed`/`unresolved` receive 0.5x; `missing` receives 0.2x.
 */
function driftRankingMultiplier(driftState?: MemoryDriftState): number {
  if (driftState === 'changed' || driftState === 'unresolved') return 0.5
  if (driftState === 'missing') return 0.2
  return 1
}

/**
 * Normalizes NFKC width and splits acronyms/camelCase identifiers so
 * `HTTPServer` -> `http server` and `MCPClient` -> `mcp client`.
 */
function normalizeMemoryText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .toLowerCase()
}

function normalizeVerbStem(stem: string): string {
  // Collapse doubled trailing consonants (running -> run, logged -> log, committed -> commit)
  // while keeping natural double letters (call, pass, buzz, buff).
  if (
    stem.length >= 4 &&
    stem[stem.length - 1] === stem[stem.length - 2] &&
    !/[lszf]$/.test(stem)
  ) {
    return stem.slice(0, -1)
  }
  // Restore silent 'e' on standard English verb stems (Porter Step 1b: -at/-bl/-iz).
  if (/(?:at|bl|iz)$/.test(stem)) {
    return `${stem}e`
  }
  return stem
}

/**
 * Deterministic lightweight English suffix stemmer for zero-model BM25 recall.
 * Collapses `-ies`, `-ied`, `-ing`, `-ed`, `-es`, and `-s` without mangling
 * short tokens, acronyms, or non-inflected `-ss`/`-us`/`-is` words.
 */
function stemEnglishWord(word: string): string {
  if (word.length < 4 || !ASCII_ALPHA.test(word)) return word
  if (word.length >= 5 && word.endsWith('ies')) {
    return `${word.slice(0, -3)}y`
  }
  if (word.length >= 5 && word.endsWith('ied')) {
    return `${word.slice(0, -3)}y`
  }
  if (word.length >= 6 && word.endsWith('ing')) {
    const base = word.slice(0, -3)
    if (HAS_VOWEL.test(base)) {
      return normalizeVerbStem(base)
    }
    return word
  }
  if (word.length >= 5 && word.endsWith('ed') && !word.endsWith('eed')) {
    const base = word.slice(0, -2)
    if (HAS_VOWEL.test(base)) {
      return normalizeVerbStem(base)
    }
    return word
  }
  if (word.length >= 5 && word.endsWith('es')) {
    if (/(?:[tnrl]ch|sh|ss|x|z)es$/.test(word)) {
      return word.slice(0, -2)
    }
    return word.slice(0, -1)
  }
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && !word.endsWith('is')) {
    return word.slice(0, -1)
  }
  return word
}

/**
 * Bridges silent-'e' verb stems (`caching` / `cached` -> `cach` + `cache`,
 * `configuring` -> `configur` + `configure`) without affecting noun stems.
 */
function silentEStemVariant(word: string, stem: string): string | undefined {
  if (
    (word.endsWith('ing') || word.endsWith('ed')) &&
    stem !== word &&
    !stem.endsWith('e') &&
    stem.length >= 3
  ) {
    return `${stem}e`
  }
  return undefined
}

/**
 * Checks Optimal String Alignment (Damerau-Levenshtein) edit distance <= 1 in
 * O(L) time with zero allocations: 1 substitution, 1 insertion, 1 deletion, or
 * 1 adjacent character transposition.
 */
function isWithinEditDistanceOne(left: string, right: string): boolean {
  if (left === right) return true
  const lenDiff = Math.abs(left.length - right.length)
  if (lenDiff > 1) return false

  if (lenDiff === 0) {
    let mismatch = 0
    while (mismatch < left.length && left[mismatch] === right[mismatch]) {
      mismatch += 1
    }
    // Single substitution
    if (left.slice(mismatch + 1) === right.slice(mismatch + 1)) return true
    // Single adjacent transposition
    return (
      mismatch + 1 < left.length &&
      left[mismatch] === right[mismatch + 1] &&
      left[mismatch + 1] === right[mismatch] &&
      left.slice(mismatch + 2) === right.slice(mismatch + 2)
    )
  }

  const shorter = left.length < right.length ? left : right
  const longer = left.length < right.length ? right : left
  let mismatch = 0
  while (mismatch < shorter.length && shorter[mismatch] === longer[mismatch]) {
    mismatch += 1
  }
  return shorter.slice(mismatch) === longer.slice(mismatch + 1)
}

function appendOffset(map: Map<string, number[]>, key: string, offset: number): void {
  const existing = map.get(key)
  if (existing) {
    existing.push(offset)
  } else {
    map.set(key, [offset])
  }
}

function extractHanRuns(normalized: string): string[] {
  return [...normalized.matchAll(/\p{Script=Han}+/gu)].map((match) => match[0])
}

function extractWordFrequencies(
  normalized: string,
  minLength: number,
  filterCommon: boolean
): Map<string, number> {
  const freqs = new Map<string, number>()
  // Match ordinary language to technical identifiers such as cache_policy, cache-policy or cachePolicy.
  const prose = normalized.replace(/[._\-\p{Script=Han}]/gu, ' ')
  for (const { segment, isWordLike } of segmenter.segment(prose)) {
    if (!isWordLike || segment.length < minLength) continue
    if (filterCommon && commonWords.has(segment)) continue
    freqs.set(segment, (freqs.get(segment) ?? 0) + 1)
  }
  return freqs
}

/**
 * Builds asymmetric wide index tokens for SQLite FTS5 (`memory_fts`):
 * emits original compounds, camelCase/acronym splits, English stems, and
 * CJK Han bigrams so unicode61 FTS5 matches stems, identifiers, and CJK cleanly.
 */
function buildWideFtsTokens(text: string): string {
  const tokens: string[] = []
  const seenExtras = new Set<string>()
  const nfkcLower = text.normalize('NFKC').toLowerCase()
  for (const match of nfkcLower.matchAll(/[a-z0-9]+/gu)) {
    const raw = match[0]
    if (raw.length >= 2 && !seenExtras.has(raw)) {
      seenExtras.add(raw)
      tokens.push(raw)
    }
  }

  const normalized = normalizeMemoryText(text)
  const prose = normalized.replace(/[._\-\p{Script=Han}]/gu, ' ')
  for (const { segment, isWordLike } of segmenter.segment(prose)) {
    if (!isWordLike || segment.length < 1) continue
    tokens.push(segment)
    const stem = stemEnglishWord(segment)
    if (stem !== segment) tokens.push(stem)
    const altStem = silentEStemVariant(segment, stem)
    if (altStem && altStem !== stem) tokens.push(altStem)
  }

  for (const run of extractHanRuns(normalized)) {
    if (run.length === 1) {
      tokens.push(run)
      continue
    }
    for (let index = 0; index <= run.length - 2; index++) {
      tokens.push(run.slice(index, index + 2))
    }
    tokens.push(run)
  }

  return tokens.join(' ')
}

function escapeFtsLiteral(token: string): string {
  return `"${token.replaceAll('"', '""')}"`
}

/**
 * Builds a safe, narrow FTS5 MATCH expression for high-recall candidate
 * prefiltering (stripping stopwords & question words, adding stems, 3-char
 * prefix wildcards for 1-edit typo recall, and CJK Han bigrams).
 */
function buildFtsMatchQuery(query: string): string | null {
  const normalized = normalizeMemoryText(query)
  const allWords = [...extractWordFrequencies(normalized, 1, false).keys()]
  const words = allWords.filter((word) => !commonWords.has(word))
  const runs = extractHanRuns(normalized)

  const clauses = new Set<string>()
  const compactKey = query.normalize('NFKC').trim().toLowerCase()
  if (/^[a-z0-9]{2,64}$/.test(compactKey) && !commonWords.has(compactKey)) {
    clauses.add(escapeFtsLiteral(compactKey))
  }

  for (const word of words) {
    clauses.add(escapeFtsLiteral(word))
    const stem = stemEnglishWord(word)
    if (stem !== word) clauses.add(escapeFtsLiteral(stem))
    const altStem = silentEStemVariant(word, stem)
    if (altStem && altStem !== stem) clauses.add(escapeFtsLiteral(altStem))
    if (word.length >= 3 && ASCII_ALNUM.test(word)) {
      clauses.add(`${word}*`)
    }
    if (word.length >= MIN_FUZZY_TERM_LENGTH && ASCII_ALNUM.test(word)) {
      const prefix = word.slice(0, 3)
      if (ASCII_ALNUM.test(prefix)) {
        clauses.add(`${prefix}*`)
      }
    }
  }

  for (const run of runs) {
    if (run.length === 1) {
      clauses.add(escapeFtsLiteral(run))
      continue
    }
    for (let index = 0; index <= run.length - 2; index++) {
      const pair = run.slice(index, index + 2)
      if (!commonWords.has(pair)) {
        clauses.add(escapeFtsLiteral(pair))
      }
    }
  }

  if (clauses.size === 0) return null
  return Array.from(clauses).slice(0, 32).join(' OR ')
}

/**
 * Extracts distinctive non-stopword terms (stems + Han bigrams) for recall and sibling lookup.
 */
function extractDistinctiveTerms(text: string): string[] {
  const normalized = normalizeMemoryText(text)
  const terms = new Set<string>()
  for (const word of extractWordFrequencies(normalized, 3, true).keys()) {
    const stem = stemEnglishWord(word)
    if (stem.length >= 3 && !commonWords.has(stem)) {
      terms.add(stem)
    }
  }
  for (const run of extractHanRuns(normalized)) {
    if (run.length < 2) continue
    for (let index = 0; index <= run.length - 2; index++) {
      const pair = run.slice(index, index + 2)
      if (!commonWords.has(pair)) terms.add(pair)
    }
  }
  return Array.from(terms)
}

function buildFieldIndex(text: string, minWordLength: number, filterCommon: boolean): FieldIndex {
  const normalized = normalizeMemoryText(text)
  // 1-for-1 replacement keeps character offsets aligned with `normalized` for proximity windows.
  const prose = normalized.replace(/[._\-\p{Script=Han}]/gu, ' ')
  const wordFreqs = new Map<string, number>()
  const wordOffsets = new Map<string, number[]>()
  const stemFreqs = new Map<string, number>()
  const stemOffsets = new Map<string, number[]>()
  const tokens: TokenOccurrence[] = []
  let docLength = 0

  for (const { segment, index, isWordLike } of segmenter.segment(prose)) {
    if (!isWordLike || segment.length < minWordLength) continue
    if (filterCommon && commonWords.has(segment)) continue
    docLength += 1
    wordFreqs.set(segment, (wordFreqs.get(segment) ?? 0) + 1)
    appendOffset(wordOffsets, segment, index)

    const stem = stemEnglishWord(segment)
    const altStem = silentEStemVariant(segment, stem)
    stemFreqs.set(stem, (stemFreqs.get(stem) ?? 0) + 1)
    appendOffset(stemOffsets, stem, index)
    if (altStem) {
      stemFreqs.set(altStem, (stemFreqs.get(altStem) ?? 0) + 1)
      appendOffset(stemOffsets, altStem, index)
    }

    const occurrence: TokenOccurrence = { word: segment, stem, offset: index }
    if (altStem) occurrence.altStem = altStem
    tokens.push(occurrence)
  }

  const hanRuns: HanRunOccurrence[] = []
  for (const match of normalized.matchAll(/\p{Script=Han}+/gu)) {
    const run = match[0]
    docLength += Math.max(1, Math.floor(run.length / 2))
    hanRuns.push({ text: run, offset: match.index ?? 0 })
  }

  return {
    normalized,
    docLength: Math.max(1, docLength),
    wordFreqs,
    wordOffsets,
    stemFreqs,
    stemOffsets,
    tokens,
    hanRuns
  }
}

function matchWordInField(
  field: FieldIndex,
  word: string,
  stem: string,
  altStem: string | undefined,
  allowPrefixAndSubstring: boolean
): FieldTermMatch | null {
  const exactCount = field.wordFreqs.get(word)
  if (exactCount !== undefined && exactCount > 0) {
    return {
      count: exactCount,
      weight: 1,
      kind: 'exact',
      offsets: field.wordOffsets.get(word) ?? []
    }
  }

  // Stem match (query stem or silent-e variant against indexed stems).
  const stemCount = field.stemFreqs.get(stem) ?? 0
  const altCount = altStem ? (field.stemFreqs.get(altStem) ?? 0) : 0
  if (stemCount > 0 || altCount > 0) {
    const useAlt = altCount > stemCount && altStem !== undefined
    const matchedKey = useAlt ? altStem : stem
    const count = useAlt ? altCount : stemCount
    return {
      count,
      weight: STEM_MATCH_WEIGHT,
      kind: 'stem',
      offsets: field.stemOffsets.get(matchedKey) ?? []
    }
  }

  // Prefix match before fuzzy edit-distance fallback.
  if (allowPrefixAndSubstring && word.length >= 3) {
    const prefixOffsets: number[] = []
    for (const token of field.tokens) {
      if (token.word.startsWith(word)) prefixOffsets.push(token.offset)
    }
    if (prefixOffsets.length > 0) {
      return {
        count: prefixOffsets.length,
        weight: PREFIX_MATCH_WEIGHT,
        kind: 'prefix',
        offsets: prefixOffsets
      }
    }
  }

  // 1-edit Damerau-Levenshtein tolerance for query words of length >= 5 against tokens >= 4.
  if (word.length >= MIN_FUZZY_TERM_LENGTH && ASCII_ALNUM.test(word)) {
    const fuzzyOffsets: number[] = []
    for (const token of field.tokens) {
      if (token.word.length < MIN_FUZZY_CANDIDATE_LENGTH || !ASCII_ALNUM.test(token.word)) {
        continue
      }
      const wordClose = isWithinEditDistanceOne(word, token.word)
      const stemClose =
        !wordClose &&
        stem.length >= MIN_FUZZY_CANDIDATE_LENGTH &&
        token.stem.length >= MIN_FUZZY_CANDIDATE_LENGTH &&
        isWithinEditDistanceOne(stem, token.stem)
      if (wordClose || stemClose) {
        fuzzyOffsets.push(token.offset)
      }
    }
    if (fuzzyOffsets.length > 0) {
      return {
        count: fuzzyOffsets.length,
        weight: FUZZY_MATCH_DISCOUNT,
        kind: 'fuzzy',
        offsets: fuzzyOffsets
      }
    }
  }

  // Bounded mid-word substring fallback only for longer compound identifiers (len >= 5).
  if (allowPrefixAndSubstring && word.length >= 5) {
    const pos = field.normalized.indexOf(word)
    if (pos !== -1) {
      return {
        count: 1,
        weight: SUBSTRING_MATCH_WEIGHT,
        kind: 'substring',
        offsets: [pos]
      }
    }
  }

  return null
}

/**
 * Counts non-overlapping occurrences of query Han terms inside a field and
 * returns their exact offsets in `field.normalized` for proximity scoring.
 */
function matchHanTermsInField(
  field: FieldIndex,
  hanQueryTerms: ReadonlySet<string>
): HanFieldMatches {
  const freqs = new Map<string, number>()
  const offsets = new Map<string, number[]>()
  if (!hanQueryTerms.size) return { freqs, offsets }

  for (const run of field.hanRuns) {
    if (run.text.length === 1) {
      if (hanQueryTerms.has(run.text)) {
        freqs.set(run.text, (freqs.get(run.text) ?? 0) + 1)
        appendOffset(offsets, run.text, run.offset)
      }
      continue
    }
    let index = 0
    while (index <= run.text.length - 2) {
      const pair = run.text.slice(index, index + 2)
      if (hanQueryTerms.has(pair)) {
        freqs.set(pair, (freqs.get(pair) ?? 0) + 1)
        appendOffset(offsets, pair, run.offset + index)
        index += 2
      } else {
        index += 1
      }
    }
  }

  return { freqs, offsets }
}

/**
 * Returns true when at least two distinct matched query terms co-occur within
 * `windowChars` (default 40) inside the same field.
 */
function hasFieldProximityCooccurrence(
  termOffsets: ReadonlyMap<string, readonly number[]>,
  windowChars = PROXIMITY_WINDOW_CHARS
): boolean {
  if (termOffsets.size < 2) return false
  const events: Array<{ offset: number; termId: number }> = []
  let termId = 0
  for (const offsets of termOffsets.values()) {
    for (const offset of offsets) {
      events.push({ offset, termId })
    }
    termId += 1
  }
  if (events.length < 2) return false
  events.sort((left, right) => left.offset - right.offset)
  for (let index = 1; index < events.length; index++) {
    const prev = events[index - 1]
    const curr = events[index]
    if (curr.termId !== prev.termId && curr.offset - prev.offset <= windowChars) {
      return true
    }
  }
  return false
}

function bm25TfNorm(tf: number, fieldLength: number, avgFieldLength: number): number {
  return (
    (tf * (BM25_K1 + 1)) /
    (tf + BM25_K1 * (1 - BM25_B + BM25_B * (fieldLength / Math.max(1, avgFieldLength))))
  )
}

interface RecallQueryAnalysis {
  queryWords: QueryWordSpec[]
  hanQueryTerms: Set<string>
  conceptCount: number
  mentionedKeys: Set<string>
}

function queryWordSpec(word: string): QueryWordSpec {
  const stem = stemEnglishWord(word)
  const altStem = silentEStemVariant(word, stem)
  return altStem ? { word, stem, altStem } : { word, stem }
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

function hasSource(record: MemoryRecord): boolean {
  return Boolean(record.sourceQuote || record.provenance?.sourceSessionId)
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
      hasSource(record),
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
      hasSource(record),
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
function selectRecallRecords(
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
    const isPreferenceSlot =
      knowledgeClass === 'preference' ||
      knowledgeClass === 'constraint' ||
      record.category === 'user' ||
      record.category === 'feedback'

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
        const idf = Math.log(1 + (topicCount - df + 0.5) / (df + 0.5))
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
    const isHan = HAN_BIGRAM.test(singleTerm)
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

interface SerializedRecallSummary {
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
function packRecallSummaries(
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

function formatRecallSummaries(
  selected: SelectedRecallRecords,
  staleAnnotations?: ReadonlyMap<string, string>,
  topicLimit = MAX_RECALLED_TOPICS
): string {
  return packRecallSummaries(selected, staleAnnotations, topicLimit).output
}

/** A pinned guardrail or named topic gets first claim on space, followed by preferences and relevant topics. */
function recallSummaries(
  records: MemoryRecord[],
  requestText: string,
  staleAnnotations?: ReadonlyMap<string, string>,
  options?: SelectRecallOptions
): string {
  return formatRecallSummaries(selectRecallRecords(records, requestText, options), staleAnnotations)
}

const SEARCH_FIELDS = [
  { name: 'key', weight: 3 },
  { name: 'summary', weight: 2 },
  { name: 'content', weight: 1 }
] as const

interface SearchQuery {
  key: string
  words: QueryWordSpec[]
  hanRuns: { text: string; bigrams: Set<string> }[]
  hanTerms: Set<string>
}

function prepareSearchQuery(key: string, words: string[], runs: string[]): SearchQuery {
  const hanTerms = new Set<string>()
  const hanRuns = runs.map((text) => {
    const bigrams = new Set<string>()
    if (text.length === 1) hanTerms.add(text)
    for (let index = 0; index < text.length - 1; index++) {
      const pair = text.slice(index, index + 2)
      bigrams.add(pair)
      hanTerms.add(pair)
    }
    return { text, bigrams }
  })
  return { key, words: words.map(queryWordSpec), hanRuns, hanTerms }
}

// Stopwords can still name an exact key. Punctuation-only queries use literal matching.
function searchWithoutTerms(
  records: readonly MemoryRecord[],
  key: string,
  stopwords: string[]
): DetailedSearchRanking {
  const matches = stopwords.length
    ? records.filter((record) => record.key === key)
    : records
        .filter((record) =>
          `${record.key}\n${record.summary}\n${record.content}`
            .normalize('NFKC')
            .toLowerCase()
            .includes(key)
        )
        .sort((a, b) => Number(b.key === key) - Number(a.key === key))
  const terms = stopwords.length ? stopwords : [key].filter(Boolean)
  const termFrequencies: Record<string, number> = {}
  for (const term of terms) {
    termFrequencies[term] = matches.length
  }
  const missing = matches.length ? [] : terms
  return {
    records: matches,
    abstained: matches.length === 0,
    unmatchedTerms: missing,
    corpusMissing: missing,
    termFrequencies,
    perRecordMissingTerms: {}
  }
}

// Coverage is per original query run. Scoring instead counts non-overlapping
// matches against the union of the query's Han terms in each field.
function matchesHanRun(
  runs: readonly HanRunOccurrence[],
  { text, bigrams }: SearchQuery['hanRuns'][number]
): boolean {
  const contains = (fragment: string) => runs.some((run) => run.text.includes(fragment))
  if (text.length <= 2) return contains(text)
  if (text.length === 3) {
    const hasPair = contains(text.slice(0, 2)) || contains(text.slice(1))
    return hasPair && Array.from(text).every(contains)
  }

  let hits = 0
  const required = Math.floor(text.length / 2)
  for (const run of runs) {
    let index = 0
    while (index < run.text.length - 1) {
      if (bigrams.has(run.text.slice(index, index + 2))) {
        hits += 1
        if (hits >= required) return true
        index += 2
      } else {
        index += 1
      }
    }
  }
  return false
}

function matchSearchField(index: FieldIndex, query: SearchQuery) {
  const hits = new Map<string, Pick<FieldTermMatch, 'count' | 'weight'>>()
  const han = matchHanTermsInField(index, query.hanTerms)
  const offsets: Map<string, readonly number[]> = han.offsets
  let strong = false
  let nonSubstring = false
  for (const { word, stem, altStem } of query.words) {
    const hit = matchWordInField(index, word, stem, altStem, true)
    if (!hit) continue
    hits.set(word, hit)
    offsets.set(word, hit.offsets)
    if (hit.kind === 'exact' || hit.kind === 'stem') strong = true
    if (hit.kind !== 'substring') nonSubstring = true
  }
  for (const [term, count] of han.freqs) hits.set(term, { count, weight: 1 })
  return { length: index.docLength, hits, offsets, strong, nonSubstring }
}

function matchSearchRecord(record: MemoryRecord, query: SearchQuery) {
  const indexes = SEARCH_FIELDS.map(({ name }) => buildFieldIndex(record[name], 1, false))
  const fields = indexes.map((index) => matchSearchField(index, query))
  const terms = new Set<string>()
  const matchedWords = new Set<string>()
  // Preserve the summation order for near ties: query words first, then Han
  // pairs in the order encountered across key, summary and content.
  for (const { word } of query.words) {
    if (fields.some((field) => field.hits.has(word))) {
      terms.add(word)
      matchedWords.add(word)
    }
  }
  const allWordsMatched = matchedWords.size === query.words.length
  if (query.hanTerms.size) {
    for (const field of fields) {
      for (const term of field.hits.keys()) terms.add(term)
    }
  }

  const runs = query.hanRuns.length ? indexes.flatMap((index) => index.hanRuns) : []
  const matchedRuns = query.hanRuns.filter((run) => matchesHanRun(runs, run))
  const matchedRunSet = new Set(matchedRuns.map(({ text }) => text))
  const allRunsMatched = matchedRuns.length === query.hanRuns.length
  const coversQuery = allWordsMatched && allRunsMatched
  const missingQueryTerms = [
    ...query.words.map(({ word }) => word).filter((word) => !matchedWords.has(word)),
    ...query.hanRuns.map(({ text }) => text).filter((text) => !matchedRunSet.has(text))
  ]
  const matchedConceptCount = matchedWords.size + matchedRuns.length
  const strong = (allRunsMatched && matchedRuns.length > 0) || fields.some((field) => field.strong)
  const threshold = fields.some((field) => field.nonSubstring)
    ? MIN_WEAK_QUALITY_SCORE
    : MIN_WEAK_QUALITY_SCORE * 2
  return {
    record,
    fields,
    terms,
    matchedRuns,
    matchedConceptCount,
    missingQueryTerms,
    coversQuery,
    minScore: strong ? 0 : threshold
  }
}

type SearchCandidate = ReturnType<typeof matchSearchRecord>

function analyzeSearchCorpus(records: readonly MemoryRecord[], query: SearchQuery) {
  const candidates: SearchCandidate[] = []
  const partialMatches: SearchCandidate[] = []
  const frequencies = new Map<string, number>()
  const runFrequencies = new Map<string, number>()
  const lengths = SEARCH_FIELDS.map(() => 0)

  // Every record contributes to BM25 and evidence-first missing-term diagnostics,
  // including partial matches that will not be returned directly.
  for (const record of records) {
    const candidate = matchSearchRecord(record, query)
    candidate.fields.forEach((field, i) => {
      lengths[i] += field.length
    })
    for (const term of candidate.terms) {
      frequencies.set(term, (frequencies.get(term) ?? 0) + 1)
    }
    for (const run of candidate.matchedRuns) {
      runFrequencies.set(run.text, (runFrequencies.get(run.text) ?? 0) + 1)
    }
    if (candidate.coversQuery || record.key === query.key) {
      candidates.push(candidate)
    } else if (candidate.matchedConceptCount > 0 && candidate.missingQueryTerms.length > 0) {
      partialMatches.push(candidate)
    }
  }

  const termFrequencies: Record<string, number> = {}
  for (const { word } of query.words) {
    termFrequencies[word] = frequencies.get(word) ?? 0
  }
  for (const { text } of query.hanRuns) {
    termFrequencies[text] = runFrequencies.get(text) ?? 0
  }

  const corpusMissing = [
    ...query.words.map(({ word }) => word).filter((word) => (frequencies.get(word) ?? 0) === 0),
    ...query.hanRuns.map(({ text }) => text).filter((text) => (runFrequencies.get(text) ?? 0) === 0)
  ]

  partialMatches.sort((left, right) => right.matchedConceptCount - left.matchedConceptCount)
  const perRecordMissingTerms: Record<string, string[]> = {}
  for (const partial of partialMatches.slice(0, MAX_PARTIAL_MISSING_RECORDS)) {
    perRecordMissingTerms[recordIdentity(partial.record)] = partial.missingQueryTerms
  }

  const idf = new Map<string, number>()
  for (const [term, df] of frequencies) {
    idf.set(term, Math.log(1 + (records.length - df + 0.5) / (df + 0.5)))
  }
  const averages = lengths.map((length) => length / Math.max(1, records.length))
  return {
    candidates,
    unmatchedTerms: corpusMissing,
    corpusMissing,
    termFrequencies,
    perRecordMissingTerms,
    idf,
    averages
  }
}

function scoreSearchRecord(
  candidate: SearchCandidate,
  idf: ReadonlyMap<string, number>,
  averages: number[]
): number {
  let score = 0
  for (const [i, field] of candidate.fields.entries()) {
    let fieldScore = 0
    for (const term of candidate.terms) {
      const hit = field.hits.get(term)
      if (!hit) continue
      const tf = bm25TfNorm(hit.count, field.length, averages[i])
      fieldScore += idf.get(term)! * SEARCH_FIELDS[i].weight * tf * hit.weight
    }
    if (hasFieldProximityCooccurrence(field.offsets)) fieldScore *= PROXIMITY_BOOST
    score += fieldScore
  }
  return score * driftRankingMultiplier(candidate.record.driftState)
}

/** Rank SearchMemory results by exact key, BM25, proximity, and drift penalty, with Brain4Agent abstention diagnostics. */
function rankSearchRecordsDetailed(
  records: readonly MemoryRecord[],
  query: string
): DetailedSearchRanking {
  const key = query.normalize('NFKC').trim().toLowerCase()
  const normalized = normalizeMemoryText(query)
  const allWords = [...extractWordFrequencies(normalized, 1, false).keys()]
  const words = allWords.filter((word) => !commonWords.has(word))
  const runs = extractHanRuns(normalized)
  if (!words.length && !runs.length) return searchWithoutTerms(records, key, allWords)

  const {
    candidates,
    unmatchedTerms,
    corpusMissing,
    termFrequencies,
    perRecordMissingTerms,
    idf,
    averages
  } = analyzeSearchCorpus(records, prepareSearchQuery(key, words, runs))
  const matched: Array<{
    record: MemoryRecord
    exactKey: boolean
    driftWeight: number
    score: number
  }> = []
  for (const candidate of candidates) {
    const exactKey = candidate.record.key === key
    const driftWeight = driftRankingMultiplier(candidate.record.driftState)
    const score = exactKey ? 0 : scoreSearchRecord(candidate, idf, averages)
    if (!exactKey && score < candidate.minScore) continue
    matched.push({ record: candidate.record, exactKey, driftWeight, score })
  }

  matched.sort((left, right) => {
    if (left.exactKey !== right.exactKey) return Number(right.exactKey) - Number(left.exactKey)
    if (left.exactKey && right.exactKey && left.driftWeight !== right.driftWeight) {
      return right.driftWeight - left.driftWeight
    }
    const diff = right.score - left.score
    return Math.abs(diff) > 1e-9 ? diff : 0
  })

  return {
    records: matched.map(({ record }) => record),
    abstained: matched.length === 0,
    unmatchedTerms,
    corpusMissing,
    termFrequencies,
    perRecordMissingTerms
  }
}

/**
 * Filters and ranks records for `SearchMemory` using the unified acronym/camelCase,
 * stemming, 1-edit tolerance, proximity boost, drift penalty, and asymmetric CJK BM25 ranker.
 */
function rankSearchRecords(records: readonly MemoryRecord[], query: string): MemoryRecord[] {
  return rankSearchRecordsDetailed(records, query).records
}

export type { DetailedSearchRanking, SelectedRecallRecords, SelectRecallOptions }
export {
  buildFtsMatchQuery,
  buildWideFtsTokens,
  driftRankingMultiplier,
  extractDistinctiveTerms,
  formatRecallSummaries,
  isWithinEditDistanceOne,
  MIN_FUZZY_TERM_LENGTH,
  normalizeMemoryText,
  packRecallSummaries,
  PROXIMITY_BOOST,
  PROXIMITY_WINDOW_CHARS,
  rankSearchRecords,
  rankSearchRecordsDetailed,
  recallSummaries,
  selectRecallRecords,
  stemEnglishWord
}
