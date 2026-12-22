/**
 * Zero-model BM25 memory recall and search ranking.
 *
 * Architectural rationale:
 * - Inspired by `Brain4Agent` zero-model BM25 retrieval:
 *   1. Asymmetric normalization with lightweight deterministic English suffix
 *      stemming (`stemEnglishWord`) applied across index and query tokens while
 *      preserving exact-surface matches at higher weight.
 *   2. 1-edit Damerau-Levenshtein typo tolerance for query words of length >= 5
 *      (`MIN_FUZZY_TERM_LENGTH`) against document tokens of length >= 4, scored
 *      with a `0.85x` discount so exact and stem matches always rank higher.
 *   3. 40-character proximity boost (`1.25x`) applied to each field's (`key`,
 *      `summary`, `content`) BM25 contribution when >= 2 distinct query terms
 *      co-occur within 40 characters inside that field.
 *   4. Structured abstention (`rankSearchRecordsDetailed`) reporting
 *      `abstained: true` and `unmatchedTerms` whenever no candidate satisfies
 *      term coverage or a weak/fuzzy-only match falls below the minimum
 *      information-gain threshold.
 */
import { MAX_RECALLED_TOPICS } from '@shared/ipc/schemas/memory'
import type { MemoryRecord } from '@mico/coding-agent'
import { applyStaleAnnotation } from './evidence'
import { MAX_MEMORY_PREFERENCES_BYTES } from './schema'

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
  '我们',
  '怎么',
  '如何',
  '请问',
  '这个',
  '一下',
  '什么',
  '为什么',
  '可以',
  '帮我'
])

const HAN_BIGRAM = /^\p{Script=Han}{2}$/u
const ASCII_ALPHA = /^[a-z]+$/
const ASCII_ALNUM = /^[a-z0-9]+$/
const HAS_VOWEL = /[aeiouy]/

interface SelectedRecallRecords {
  exactTopics: MemoryRecord[]
  preferences: MemoryRecord[]
  relatedTopics: MemoryRecord[]
}

interface DetailedSearchRanking {
  records: MemoryRecord[]
  abstained: boolean
  unmatchedTerms: string[]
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

/**
 * Apply exact duplicate suppression at recall time, leaving every key searchable and editable.
 * Compare after ranking so a more relevant alias wins. Preserve explicitly requested keys
 * and distinguish different scopes, evidence and confidence even for identical text.
 * Compare write-time deduplication in https://github.com/mem0ai/mem0 and https://github.com/Gentleman-Programming/engram.
 */
function distinctSummaries(records: MemoryRecord[], mentionedKeys: Set<string>): MemoryRecord[] {
  const seen = new Set<string>()
  return records.filter((record) => {
    const identity = JSON.stringify([
      record.scope,
      record.category,
      record.summary,
      record.content,
      record.verificationState,
      record.provenance?.sourceKind,
      record.evidence
    ])
    if (seen.has(identity) && !mentionedKeys.has(record.key)) return false
    seen.add(identity)
    return true
  })
}

/** Selects preferences and up to three relevant topic records before serialization or staleness I/O. */
function selectRecallRecords(records: MemoryRecord[], requestText: string): SelectedRecallRecords {
  // Long pastes often precede the actual question. Keep both ends in the same budget.
  const query =
    requestText.length <= 4096
      ? requestText
      : requestText.slice(0, 2048) + '\n' + requestText.slice(-2047)
  const { queryWords, hanQueryTerms, conceptCount, mentionedKeys } = analyzeRecallQuery(query)

  const preferenceRecords: MemoryRecord[] = []
  const topicRecords: MemoryRecord[] = []
  // Resolve project overrides before scoring. A shared record cannot displace
  // the project version by matching more words or by using another category.
  const seen = new Set<string>()
  for (const record of records) {
    if (seen.has(record.key)) continue
    seen.add(record.key)
    // A rejected project override must not resurrect its shared counterpart.
    if (record.verificationState === 'rejected') continue
    if (record.category === 'user' || record.category === 'feedback') {
      preferenceRecords.push(record)
    } else {
      topicRecords.push(record)
    }
  }

  preferenceRecords.sort(
    (left, right) => Number(mentionedKeys.has(right.key)) - Number(mentionedKeys.has(left.key))
  )
  const preferences = distinctSummaries(preferenceRecords, mentionedKeys)
  const totalQueryTerms = queryWords.length + hanQueryTerms.size
  if (!topicRecords.length || (!totalQueryTerms && !mentionedKeys.size)) {
    return { exactTopics: [], preferences, relatedTopics: [] }
  }

  const documentFrequency = new Map<string, number>()
  let totalDocLength = 0
  const analyzed = topicRecords.map((record) => {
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

  const topicCount = topicRecords.length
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
  return {
    exactTopics: topics
      .filter((record) => mentionedKeys.has(record.key))
      .slice(0, MAX_RECALLED_TOPICS),
    preferences,
    relatedTopics: topics
      .filter((record) => !mentionedKeys.has(record.key))
      .slice(0, MAX_RECALLED_TOPICS)
  }
}

/**
 * Serializes selected preferences and topics into bounded JSONL summaries,
 * escaping `<` as `\u003c` to prevent XML/tag breakout inside model context.
 */
function formatRecallSummaries(
  selected: SelectedRecallRecords,
  staleAnnotations?: ReadonlyMap<string, string>,
  topicLimit = MAX_RECALLED_TOPICS
): string {
  const lines: string[] = []
  let bytes = 0
  function append(record: MemoryRecord): boolean {
    const annotated = staleAnnotations ? applyStaleAnnotation(record, staleAnnotations) : record
    // Keep receipt identity and trust signals. SearchMemory owns the full audit trail.
    const { scope, projectId, key, revision, category, summary, verificationState, provenance } =
      annotated
    const line = JSON.stringify({
      scope,
      projectId,
      key,
      revision,
      category,
      summary,
      verificationState,
      sourceKind: provenance?.sourceKind
    }).replaceAll('<', '\\u003c')
    const nextBytes = Buffer.byteLength(line) + (lines.length ? 1 : 0)
    if (bytes + nextBytes > MAX_MEMORY_PREFERENCES_BYTES) return false
    lines.push(line)
    bytes += nextBytes
    return true
  }

  let topics = 0
  for (const record of selected.exactTopics) {
    if (topics === topicLimit) break
    if (append(record)) topics++
  }
  for (const record of selected.preferences) append(record)
  for (const record of selected.relatedTopics) {
    if (topics === topicLimit) break
    if (append(record)) topics++
  }
  return lines.join('\n')
}

/** A named topic gets first claim on space, followed by preferences and other relevant topics. */
function recallSummaries(
  records: MemoryRecord[],
  requestText: string,
  staleAnnotations?: ReadonlyMap<string, string>
): string {
  return formatRecallSummaries(selectRecallRecords(records, requestText), staleAnnotations)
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
  return {
    records: matches,
    abstained: matches.length === 0,
    unmatchedTerms: matches.length ? [] : terms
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
  // Preserve the summation order for near ties: query words first, then Han
  // pairs in the order encountered across key, summary and content.
  for (const { word } of query.words) {
    if (fields.some((field) => field.hits.has(word))) terms.add(word)
  }
  const allWordsMatched = terms.size === query.words.length
  if (query.hanTerms.size) {
    for (const field of fields) {
      for (const term of field.hits.keys()) terms.add(term)
    }
  }

  const runs = query.hanRuns.length ? indexes.flatMap((index) => index.hanRuns) : []
  const matchedRuns = query.hanRuns.filter((run) => matchesHanRun(runs, run))
  const allRunsMatched = matchedRuns.length === query.hanRuns.length
  const coversQuery = allWordsMatched && allRunsMatched
  const strong = (allRunsMatched && matchedRuns.length > 0) || fields.some((field) => field.strong)
  const threshold = fields.some((field) => field.nonSubstring)
    ? MIN_WEAK_QUALITY_SCORE
    : MIN_WEAK_QUALITY_SCORE * 2
  return { record, fields, terms, matchedRuns, coversQuery, minScore: strong ? 0 : threshold }
}

type SearchCandidate = ReturnType<typeof matchSearchRecord>

function analyzeSearchCorpus(records: readonly MemoryRecord[], query: SearchQuery) {
  const candidates: SearchCandidate[] = []
  const frequencies = new Map<string, number>()
  const matchedRuns = new Set<string>()
  const lengths = SEARCH_FIELDS.map(() => 0)
  // Every record contributes to BM25 and missing-term diagnostics, including
  // partial matches that will never be returned.
  for (const record of records) {
    const candidate = matchSearchRecord(record, query)
    candidate.fields.forEach((field, i) => {
      lengths[i] += field.length
    })
    for (const term of candidate.terms) {
      frequencies.set(term, (frequencies.get(term) ?? 0) + 1)
    }
    for (const run of candidate.matchedRuns) matchedRuns.add(run.text)
    if (candidate.coversQuery || record.key === query.key) candidates.push(candidate)
  }

  const unmatchedTerms = [
    ...query.words.map(({ word }) => word).filter((word) => !frequencies.has(word)),
    ...query.hanRuns.map(({ text }) => text).filter((run) => !matchedRuns.has(run))
  ]
  const idf = new Map<string, number>()
  for (const [term, df] of frequencies) {
    idf.set(term, Math.log(1 + (records.length - df + 0.5) / (df + 0.5)))
  }
  const averages = lengths.map((length) => length / Math.max(1, records.length))
  return { candidates, unmatchedTerms, idf, averages }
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
  return score
}

/** Rank SearchMemory results by exact key and BM25, preserving input order for ties. */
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

  const { candidates, unmatchedTerms, idf, averages } = analyzeSearchCorpus(
    records,
    prepareSearchQuery(key, words, runs)
  )
  const matched: Array<{ record: MemoryRecord; exactKey: boolean; score: number }> = []
  for (const candidate of candidates) {
    const exactKey = candidate.record.key === key
    const score = exactKey ? 0 : scoreSearchRecord(candidate, idf, averages)
    if (!exactKey && score < candidate.minScore) continue
    matched.push({ record: candidate.record, exactKey, score })
  }

  matched.sort((left, right) => {
    if (left.exactKey !== right.exactKey) return Number(right.exactKey) - Number(left.exactKey)
    const diff = right.score - left.score
    return Math.abs(diff) > 1e-9 ? diff : 0
  })
  return {
    records: matched.map(({ record }) => record),
    abstained: matched.length === 0,
    unmatchedTerms
  }
}

/**
 * Filters and ranks records for `SearchMemory` using the unified acronym/camelCase,
 * stemming, 1-edit tolerance, proximity boost, and asymmetric CJK BM25 ranker.
 */
function rankSearchRecords(records: readonly MemoryRecord[], query: string): MemoryRecord[] {
  return rankSearchRecordsDetailed(records, query).records
}

export {
  MIN_FUZZY_TERM_LENGTH,
  PROXIMITY_BOOST,
  PROXIMITY_WINDOW_CHARS,
  formatRecallSummaries,
  isWithinEditDistanceOne,
  normalizeMemoryText,
  rankSearchRecords,
  rankSearchRecordsDetailed,
  recallSummaries,
  selectRecallRecords,
  stemEnglishWord
}
export type { DetailedSearchRanking, SelectedRecallRecords }
