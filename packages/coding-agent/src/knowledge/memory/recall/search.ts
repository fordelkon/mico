import type { MemoryRecord } from '@mico/protocol'
import { applyEvidenceVerification, recordIdentity, verifyMemoryEvidence } from '../evidence'
import { driftRankingMultiplier } from '../governance'
import type { HanRunOccurrence } from './field-match'
import { analyzeQuery, matchField, RankingCorpus, type RankingQuery } from './ranking'

const MIN_WEAK_QUALITY_SCORE = 0.15
const MAX_PARTIAL_MISSING_RECORDS = 10

const SEARCH_FIELDS = [
  { name: 'key', weight: 3 },
  { name: 'summary', weight: 2 },
  { name: 'content', weight: 1 }
] as const

interface SearchDiagnostics {
  corpusMissing: string[]
  termFrequencies: Record<string, number>
  perRecordMissingTerms: Record<string, string[]>
}

interface ScoredCandidate {
  record: MemoryRecord
  exactKey: boolean
  score: number
  minScore: number
}

interface PreparedSearch extends SearchDiagnostics {
  candidates: ScoredCandidate[]
}

interface SearchRanking extends SearchDiagnostics {
  records: MemoryRecord[]
  abstained: boolean
}

// Stopwords can still name an exact key. Punctuation-only queries use literal matching.
function searchWithoutTerms(
  records: readonly MemoryRecord[],
  key: string,
  stopwords: string[]
): PreparedSearch {
  const matches = stopwords.length
    ? records.filter((record) => record.key === key)
    : records.filter((record) =>
        `${record.key}\n${record.summary}\n${record.content}`
          .normalize('NFKC')
          .toLowerCase()
          .includes(key)
      )

  const terms = stopwords.length ? stopwords : [key].filter(Boolean)
  const termFrequencies: Record<string, number> = {}
  for (const term of terms) {
    termFrequencies[term] = matches.length
  }
  const missing = matches.length ? [] : terms
  return {
    candidates: matches.map((record) => ({
      record,
      exactKey: record.key === key,
      score: 0,
      minScore: 0
    })),
    corpusMissing: missing,
    termFrequencies,
    perRecordMissingTerms: {}
  }
}

// Coverage is per original query run. Scoring instead counts non-overlapping
// matches against the union of the query's Han terms in each field.
function matchesHanRun(
  runs: readonly HanRunOccurrence[],
  { text, bigrams }: RankingQuery['hanRuns'][number]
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

function matchSearchRecord(record: MemoryRecord, query: RankingQuery) {
  const fields = SEARCH_FIELDS.map(({ name }) => matchField(record[name], query))
  const terms = new Set<string>()
  // Preserve the summation order for near ties: query words first, then Han
  // pairs in the order encountered across key, summary and content.
  for (const { word } of query.words) {
    if (fields.some((field) => field.hits.has(word))) {
      terms.add(word)
    }
  }
  const matchedWordCount = terms.size
  const allWordsMatched = matchedWordCount === query.words.length
  if (query.hanTerms.size) {
    for (const field of fields) {
      for (const term of field.hits.keys()) terms.add(term)
    }
  }

  const runs = query.hanRuns.length ? fields.flatMap((field) => field.hanRuns) : []
  const matchedRuns = query.hanRuns.filter((run) => matchesHanRun(runs, run))
  const matchedRunSet = new Set(matchedRuns.map(({ text }) => text))
  const allRunsMatched = matchedRuns.length === query.hanRuns.length
  const coversQuery = allWordsMatched && allRunsMatched
  const missingQueryTerms = [
    ...query.words.map(({ word }) => word).filter((word) => !terms.has(word)),
    ...query.hanRuns.map(({ text }) => text).filter((text) => !matchedRunSet.has(text))
  ]
  const matchedConceptCount = matchedWordCount + matchedRuns.length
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

function prepareSearch(records: readonly MemoryRecord[], text: string): PreparedSearch {
  const key = text.normalize('NFKC').trim().toLowerCase()
  const query = analyzeQuery(text, 'search')
  if (!query.words.length && !query.hanRuns.length)
    return searchWithoutTerms(records, key, query.allWords)

  const candidates: SearchCandidate[] = []
  const partialMatches: Pick<
    SearchCandidate,
    'record' | 'matchedConceptCount' | 'missingQueryTerms'
  >[] = []
  const corpus = new RankingCorpus()
  const runFrequencies = new Map<string, number>()

  // Every record contributes to BM25 and evidence-first missing-term diagnostics,
  // including partial matches that will not be returned directly.
  for (const record of records) {
    const candidate = matchSearchRecord(record, query)
    corpus.add(candidate.fields, candidate.terms)
    for (const run of candidate.matchedRuns) {
      runFrequencies.set(run.text, (runFrequencies.get(run.text) ?? 0) + 1)
    }
    if (candidate.coversQuery || record.key === key) {
      candidates.push(candidate)
    } else if (candidate.matchedConceptCount > 0 && candidate.missingQueryTerms.length > 0) {
      const { matchedConceptCount, missingQueryTerms } = candidate
      partialMatches.push({ record, matchedConceptCount, missingQueryTerms })
    }
  }

  const termFrequencies: Record<string, number> = {}
  for (const { word } of query.words) {
    termFrequencies[word] = corpus.frequencies.get(word) ?? 0
  }
  for (const { text } of query.hanRuns) {
    termFrequencies[text] = runFrequencies.get(text) ?? 0
  }

  const corpusMissing = [
    ...query.words
      .map(({ word }) => word)
      .filter((word) => (corpus.frequencies.get(word) ?? 0) === 0),
    ...query.hanRuns.map(({ text }) => text).filter((text) => (runFrequencies.get(text) ?? 0) === 0)
  ]

  partialMatches.sort((left, right) => right.matchedConceptCount - left.matchedConceptCount)
  const perRecordMissingTerms: Record<string, string[]> = {}
  for (const partial of partialMatches.slice(0, MAX_PARTIAL_MISSING_RECORDS)) {
    perRecordMissingTerms[recordIdentity(partial.record)] = partial.missingQueryTerms
  }

  const scored: ScoredCandidate[] = []
  for (const { record, fields, terms, minScore } of candidates) {
    const exactKey = record.key === key
    const score = exactKey
      ? 0
      : fields.reduce(
          (total, field, i) => total + corpus.score(field, i, terms, () => SEARCH_FIELDS[i].weight),
          0
        )
    // Evidence can only lower a score. Skip weak matches before reading any files.
    if (exactKey || score >= minScore) scored.push({ record, exactKey, score, minScore })
  }
  return { candidates: scored, corpusMissing, termFrequencies, perRecordMissingTerms }
}

/** Keep corpus statistics stable across verification. Banners never enter the text index. */
export async function rankSearchRecords(
  records: readonly MemoryRecord[],
  query: string,
  cwd?: string | null
): Promise<SearchRanking> {
  const { candidates, ...diagnostics } = prepareSearch(records, query)
  const verifications = await verifyMemoryEvidence(
    candidates.map(({ record }) => record),
    cwd
  )
  const matched: { record: MemoryRecord; exactKey: boolean; driftWeight: number; score: number }[] =
    []
  for (const candidate of candidates) {
    const { record, exactKey, minScore } = candidate
    const drift = verifications.get(recordIdentity(record))?.driftState ?? record.driftState
    const driftWeight = driftRankingMultiplier(drift)
    const score = candidate.score * driftWeight
    if (!exactKey && score < minScore) continue
    matched.push({ record, exactKey, driftWeight, score })
  }

  matched.sort((left, right) => {
    if (left.exactKey !== right.exactKey) return Number(right.exactKey) - Number(left.exactKey)
    if (left.exactKey && right.exactKey) return right.driftWeight - left.driftWeight
    const diff = right.score - left.score
    return Math.abs(diff) > 1e-9 ? diff : 0
  })

  return {
    records: matched.map(({ record }) => applyEvidenceVerification(record, verifications)),
    abstained: matched.length === 0,
    ...diagnostics
  }
}
