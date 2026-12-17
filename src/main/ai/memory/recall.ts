import type { MemoryRecord } from '@mico/coding-agent'
import { applyStaleAnnotation } from './evidence'
import { MAX_MEMORY_PREFERENCES_BYTES } from './schema'

const BM25_K1 = 1.2
const BM25_B = 0.75
const MAX_RECALLED_TOPICS = 3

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

interface SelectedRecallRecords {
  exactTopics: MemoryRecord[]
  preferences: MemoryRecord[]
  relatedTopics: MemoryRecord[]
}

interface FieldTokens {
  normalized: string
  wordFreqs: Map<string, number>
  matchedTerms: Map<string, number>
  docLength: number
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
  const prose = normalized.replace(/[._\-\p{Script=Han}]+/gu, ' ')
  for (const { segment, isWordLike } of segmenter.segment(prose)) {
    if (!isWordLike || segment.length < minLength) continue
    if (filterCommon && commonWords.has(segment)) continue
    freqs.set(segment, (freqs.get(segment) ?? 0) + 1)
  }
  return freqs
}

function extractFieldTokens(
  text: string,
  queryTerms: ReadonlySet<string>,
  minWordLength: number,
  filterCommon: boolean
): FieldTokens {
  const normalized = normalizeMemoryText(text)
  const wordFreqs = extractWordFrequencies(normalized, minWordLength, filterCommon)
  const matchedTerms = new Map<string, number>()
  let docLength = 0

  for (const [word, count] of wordFreqs) {
    docLength += count
    if (queryTerms.has(word)) matchedTerms.set(word, count)
  }

  // Count only non-overlapping Han matches in each document so a single
  // phrase like 数据库 contributes one hit instead of inflating overlap.
  for (const run of extractHanRuns(normalized)) {
    docLength += Math.max(1, Math.floor(run.length / 2))
    if (run.length === 1) {
      if (queryTerms.has(run)) matchedTerms.set(run, (matchedTerms.get(run) ?? 0) + 1)
      continue
    }
    let index = 0
    while (index <= run.length - 2) {
      const pair = run.slice(index, index + 2)
      if (queryTerms.has(pair)) {
        matchedTerms.set(pair, (matchedTerms.get(pair) ?? 0) + 1)
        index += 2
      } else {
        index += 1
      }
    }
  }

  return { normalized, wordFreqs, matchedTerms, docLength: Math.max(1, docLength) }
}

interface RecallQueryAnalysis {
  queryTerms: Set<string>
  conceptCount: number
  mentionedKeys: Set<string>
}

function analyzeRecallQuery(query: string): RecallQueryAnalysis {
  const normalized = normalizeMemoryText(query)
  const wordFreqs = extractWordFrequencies(normalized, 2, true)
  const queryTerms = new Set<string>(wordFreqs.keys())
  let conceptCount = wordFreqs.size

  for (const run of extractHanRuns(normalized)) {
    if (run.length < 2) continue
    for (let index = 0; index <= run.length - 2; index++) {
      const pair = run.slice(index, index + 2)
      if (!commonWords.has(pair)) queryTerms.add(pair)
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

  return { queryTerms, conceptCount, mentionedKeys }
}

/** Selects preferences and up to three relevant topic records before serialization or staleness I/O. */
function selectRecallRecords(records: MemoryRecord[], requestText: string): SelectedRecallRecords {
  // Long pastes often precede the actual question. Keep both ends in the same budget.
  const query =
    requestText.length <= 4096
      ? requestText
      : requestText.slice(0, 2048) + '\n' + requestText.slice(-2047)
  const { queryTerms, conceptCount, mentionedKeys } = analyzeRecallQuery(query)

  const preferences: MemoryRecord[] = []
  const topicRecords: MemoryRecord[] = []
  // Resolve project overrides before scoring. A shared record cannot displace
  // the project version by matching more words or by using another category.
  const seen = new Set<string>()
  for (const record of records) {
    if (seen.has(record.key)) continue
    seen.add(record.key)
    if (record.category === 'user' || record.category === 'feedback') {
      preferences.push(record)
    } else {
      topicRecords.push(record)
    }
  }

  if (!topicRecords.length || (!queryTerms.size && !mentionedKeys.size)) {
    return { exactTopics: [], preferences, relatedTopics: [] }
  }

  const documentFrequency = new Map<string, number>()
  let totalDocLength = 0
  const analyzed = topicRecords.map((record) => {
    const exactKey = mentionedKeys.has(record.key)
    const keyTokens = extractFieldTokens(record.key, queryTerms, 2, true)
    const docTokens = extractFieldTokens(`${record.key} ${record.summary}`, queryTerms, 2, true)
    totalDocLength += docTokens.docLength
    for (const term of docTokens.matchedTerms.keys()) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1)
    }
    return { record, exactKey, keyTokens, docTokens }
  })

  const topicCount = topicRecords.length
  const avgDocLength = Math.max(1, totalDocLength / topicCount)

  const scored = analyzed.map(({ record, exactKey, keyTokens, docTokens }) => {
    let score = 0
    for (const [term, tf] of docTokens.matchedTerms) {
      const df = documentFrequency.get(term) ?? 1
      const idf = Math.log(1 + (topicCount - df + 0.5) / (df + 0.5))
      const tfNorm =
        (tf * (BM25_K1 + 1)) /
        (tf + BM25_K1 * (1 - BM25_B + BM25_B * (docTokens.docLength / avgDocLength)))
      const keyBoost = keyTokens.matchedTerms.has(term) ? 1.5 : 1
      score += idf * tfNorm * keyBoost
    }
    return {
      record,
      exactKey,
      score,
      matchedCount: docTokens.matchedTerms.size,
      matchedTerms: docTokens.matchedTerms,
      keyMatchedTerms: keyTokens.matchedTerms
    }
  })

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

  return {
    exactTopics: related
      .filter((item) => item.exactKey)
      .slice(0, MAX_RECALLED_TOPICS)
      .map((item) => item.record),
    preferences,
    relatedTopics: related
      .filter((item) => !item.exactKey)
      .slice(0, MAX_RECALLED_TOPICS)
      .map((item) => item.record)
  }
}

/**
 * Serializes selected preferences and topics into bounded JSONL summaries,
 * escaping `<` as `\u003c` to prevent XML/tag breakout inside model context.
 */
function formatRecallSummaries(
  selected: SelectedRecallRecords,
  staleAnnotations?: ReadonlyMap<string, string>
): string {
  const lines: string[] = []
  let bytes = 0
  function append(record: MemoryRecord): boolean {
    const annotated = staleAnnotations ? applyStaleAnnotation(record, staleAnnotations) : record
    const { content: _content, ...summary } = annotated
    const line = JSON.stringify(summary).replaceAll('<', '\\u003c')
    const nextBytes = Buffer.byteLength(line) + (lines.length ? 1 : 0)
    if (bytes + nextBytes > MAX_MEMORY_PREFERENCES_BYTES) return false
    lines.push(line)
    bytes += nextBytes
    return true
  }

  let topics = 0
  for (const record of selected.exactTopics) {
    if (topics === MAX_RECALLED_TOPICS) break
    if (append(record)) topics++
  }
  for (const record of selected.preferences) append(record)
  for (const record of selected.relatedTopics) {
    if (topics === MAX_RECALLED_TOPICS) break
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

function countNonOverlappingHanHits(text: string, runBigrams: ReadonlySet<string>): number {
  let hits = 0
  for (const run of extractHanRuns(text)) {
    let index = 0
    while (index <= run.length - 2) {
      const pair = run.slice(index, index + 2)
      if (runBigrams.has(pair)) {
        hits += 1
        index += 2
      } else {
        index += 1
      }
    }
  }
  return hits
}

function matchesHanRun(normalizedFull: string, run: string): boolean {
  if (run.length <= 2) return normalizedFull.includes(run)
  if (run.length === 3) {
    if (normalizedFull.includes(run)) return true
    const hasBigram =
      normalizedFull.includes(run.slice(0, 2)) || normalizedFull.includes(run.slice(1, 3))
    if (!hasBigram) return false
    for (const char of run) {
      if (!normalizedFull.includes(char)) return false
    }
    return true
  }
  const bigrams = new Set<string>()
  for (let index = 0; index <= run.length - 2; index++) {
    bigrams.add(run.slice(index, index + 2))
  }
  return countNonOverlappingHanHits(normalizedFull, bigrams) >= Math.floor(run.length / 2)
}

function matchesQueryWord(
  word: string,
  allWords: ReadonlySet<string>,
  normalizedFull: string
): number {
  if (allWords.has(word)) return 1
  if (word.length < 3) return 0
  for (const candidate of allWords) {
    if (candidate.startsWith(word)) return 0.5
  }
  return normalizedFull.includes(word) ? 0.5 : 0
}

/**
 * Filters and ranks records for `SearchMemory` using the unified acronym/camelCase
 * and asymmetric CJK tokenizer with exact-key priority and field-weighted BM25.
 */
function rankSearchRecords(records: readonly MemoryRecord[], query: string): MemoryRecord[] {
  const normalizedKey = query.normalize('NFKC').trim().toLowerCase()
  const normalizedQuery = normalizeMemoryText(query)
  const queryWords = [...extractWordFrequencies(normalizedQuery, 1, false).keys()]
  const queryHanRuns = extractHanRuns(normalizedQuery)
  const queryTerms = new Set<string>(queryWords)

  for (const run of queryHanRuns) {
    if (run.length === 1) {
      queryTerms.add(run)
    } else {
      for (let index = 0; index <= run.length - 2; index++) {
        queryTerms.add(run.slice(index, index + 2))
      }
    }
  }

  if (!queryTerms.size) {
    return records
      .filter((record) =>
        `${record.key}\n${record.summary}\n${record.content}`
          .normalize('NFKC')
          .toLowerCase()
          .includes(normalizedKey)
      )
      .sort((a, b) => Number(b.key === normalizedKey) - Number(a.key === normalizedKey))
  }

  const documentFrequency = new Map<string, number>()
  let totalDocLength = 0

  const analyzed = records.map((record, order) => {
    const keyField = extractFieldTokens(record.key, queryTerms, 1, false)
    const summaryField = extractFieldTokens(record.summary, queryTerms, 1, false)
    const contentField = extractFieldTokens(record.content, queryTerms, 1, false)
    const docLength = keyField.docLength + summaryField.docLength + contentField.docLength
    totalDocLength += docLength

    const normalizedFull = `${keyField.normalized}\n${summaryField.normalized}\n${contentField.normalized}`
    const allWords = new Set<string>([
      ...keyField.wordFreqs.keys(),
      ...summaryField.wordFreqs.keys(),
      ...contentField.wordFreqs.keys()
    ])
    const presentTerms = new Set<string>([
      ...keyField.matchedTerms.keys(),
      ...summaryField.matchedTerms.keys(),
      ...contentField.matchedTerms.keys()
    ])
    for (const term of presentTerms) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1)
    }

    return {
      record,
      order,
      exactKey: record.key === normalizedKey,
      keyField,
      summaryField,
      contentField,
      docLength,
      normalizedFull,
      allWords
    }
  })

  const corpusSize = Math.max(1, records.length)
  const avgDocLength = Math.max(1, totalDocLength / corpusSize)

  const matched: Array<{ record: MemoryRecord; order: number; exactKey: boolean; score: number }> =
    []

  for (const entry of analyzed) {
    let prefixBonus = 0
    let wordsMatched = true
    for (const word of queryWords) {
      const weight = matchesQueryWord(word, entry.allWords, entry.normalizedFull)
      if (weight === 0) {
        wordsMatched = false
        break
      }
      if (weight < 1) prefixBonus += weight
    }
    if (!wordsMatched) continue
    if (!queryHanRuns.every((run) => matchesHanRun(entry.normalizedFull, run))) continue

    let score = prefixBonus * 0.25
    for (const term of queryTerms) {
      const weightedTf =
        (entry.keyField.matchedTerms.get(term) ?? 0) * 3 +
        (entry.summaryField.matchedTerms.get(term) ?? 0) * 2 +
        (entry.contentField.matchedTerms.get(term) ?? 0)
      if (weightedTf <= 0) continue
      const df = documentFrequency.get(term) ?? 1
      const idf = Math.log(1 + (corpusSize - df + 0.5) / (df + 0.5))
      const tfNorm =
        (weightedTf * (BM25_K1 + 1)) /
        (weightedTf + BM25_K1 * (1 - BM25_B + BM25_B * (entry.docLength / avgDocLength)))
      score += idf * tfNorm
    }

    matched.push({
      record: entry.record,
      order: entry.order,
      exactKey: entry.exactKey,
      score
    })
  }

  matched.sort((left, right) => {
    const exactDiff = Number(right.exactKey) - Number(left.exactKey)
    if (exactDiff !== 0) return exactDiff
    if (left.exactKey && right.exactKey) return left.order - right.order
    const scoreDiff = right.score - left.score
    if (Math.abs(scoreDiff) > 1e-9) return scoreDiff
    return left.order - right.order
  })

  return matched.map((entry) => entry.record)
}

export {
  formatRecallSummaries,
  normalizeMemoryText,
  rankSearchRecords,
  recallSummaries,
  selectRecallRecords
}
export type { SelectedRecallRecords }
