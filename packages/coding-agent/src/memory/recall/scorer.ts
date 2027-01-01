import type { MemoryRecord } from '@mico/protocol'
import { bm25Idf } from '../../search/text-primitives'
import { recordIdentity } from '../evidence'
import {
  bm25TfNorm,
  buildFieldIndex,
  type FieldIndex,
  type FieldTermMatch,
  type HanRunOccurrence,
  hasFieldProximityCooccurrence,
  matchHanTermsInField,
  matchWordInField,
  PROXIMITY_BOOST
} from './field-match'
import {
  commonWords,
  driftRankingMultiplier,
  extractHanRuns,
  extractWordFrequencies,
  normalizeMemoryText,
  type QueryWordSpec,
  queryWordSpec
} from './text'

const MIN_WEAK_QUALITY_SCORE = 0.15
const MAX_PARTIAL_MISSING_RECORDS = 10

const SEARCH_FIELDS = [
  { name: 'key', weight: 3 },
  { name: 'summary', weight: 2 },
  { name: 'content', weight: 1 }
] as const

export interface DetailedSearchRanking {
  records: MemoryRecord[]
  abstained: boolean
  unmatchedTerms: string[]
  corpusMissing: string[]
  termFrequencies: Record<string, number>
  perRecordMissingTerms: Record<string, string[]>
}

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
    idf.set(term, bm25Idf(records.length, df))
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
      const termIdf = idf.get(term) ?? 0
      const tf = bm25TfNorm(hit.count, field.length, averages[i])
      fieldScore += termIdf * SEARCH_FIELDS[i].weight * tf * hit.weight
    }
    if (hasFieldProximityCooccurrence(field.offsets)) fieldScore *= PROXIMITY_BOOST
    score += fieldScore
  }
  return score * driftRankingMultiplier(candidate.record.driftState)
}

/** Rank SearchMemory results by exact key, BM25, proximity, and drift penalty, with Brain4Agent abstention diagnostics. */
export function rankSearchRecordsDetailed(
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
export function rankSearchRecords(records: readonly MemoryRecord[], query: string): MemoryRecord[] {
  return rankSearchRecordsDetailed(records, query).records
}
