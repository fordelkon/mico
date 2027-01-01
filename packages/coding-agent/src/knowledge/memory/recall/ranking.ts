import {
  bm25Idf,
  bm25TfNorm,
  hasProximityCooccurrence,
  PROXIMITY_BOOST_MULTIPLIER
} from '../../search/text-primitives'
import {
  buildFieldIndex,
  type FieldTermMatch,
  matchHanTermsInField,
  matchWordInField
} from './field-match'
import {
  commonWords,
  distinctWords,
  extractHanRuns,
  normalizeMemoryText,
  queryWordSpec
} from './text'

/** Search allows single characters and partial words. Automatic recall is more selective. */
export function analyzeQuery(text: string, mode: 'search' | 'recall') {
  const normalized = normalizeMemoryText(text)
  const recall = mode === 'recall'
  const minLength = recall ? 2 : 1
  const allWords = [...distinctWords(normalized, minLength, false)]
  const words = allWords.filter((word) => !commonWords.has(word)).map(queryWordSpec)
  const hanTerms = new Set<string>()
  let conceptCount = words.length
  const hanRuns = extractHanRuns(normalized).map((run) => {
    const bigrams = new Set<string>()
    if (!recall && run.length === 1) hanTerms.add(run)
    for (let i = 0; i < run.length - 1; i++) {
      const pair = run.slice(i, i + 2)
      if (recall && commonWords.has(pair)) continue
      bigrams.add(pair)
      hanTerms.add(pair)
      // Count disjoint pairs for recall's single-concept threshold.
      if (i % 2 === 0) conceptCount++
    }
    return { text: run, bigrams }
  })
  return { recall, minLength, allWords, words, hanTerms, hanRuns, conceptCount }
}

export type RankingQuery = ReturnType<typeof analyzeQuery>

export function matchField(text: string, query: RankingQuery) {
  const index = buildFieldIndex(text, query.minLength, query.recall)
  const hits = new Map<string, FieldTermMatch>()
  let strong = false
  let nonSubstring = false
  for (const { word, stem, altStem } of query.words) {
    const hit = matchWordInField(index, word, stem, altStem, !query.recall)
    if (!hit) continue
    hits.set(word, hit)
    if (hit.kind === 'exact' || hit.kind === 'stem') strong = true
    if (hit.kind !== 'substring') nonSubstring = true
  }
  if (query.hanTerms.size) {
    for (const [term, offsets] of matchHanTermsInField(index, query.hanTerms)) {
      hits.set(term, { weight: 1, kind: 'exact', offsets })
    }
  }
  return { length: index.docLength, hits, hanRuns: index.hanRuns, strong, nonSubstring }
}

type MatchedField = ReturnType<typeof matchField>

/** Observe every document before scoring. Terms count once per document across all fields. */
export class RankingCorpus {
  readonly frequencies = new Map<string, number>()
  private readonly lengths: number[] = []
  private readonly idf = new Map<string, number>()
  private size = 0

  add(fields: readonly MatchedField[], terms: Iterable<string>): void {
    this.size++
    for (const [i, field] of fields.entries())
      this.lengths[i] = (this.lengths[i] ?? 0) + field.length
    for (const term of terms) this.frequencies.set(term, (this.frequencies.get(term) ?? 0) + 1)
  }

  score(
    field: MatchedField,
    index: number,
    terms: Iterable<string>,
    weight: (term: string) => number
  ): number {
    const average = this.lengths[index] / this.size
    let score = 0
    for (const term of terms) {
      const hit = field.hits.get(term)
      if (!hit) continue
      let idf = this.idf.get(term)
      if (idf === undefined) {
        idf = bm25Idf(this.size, this.frequencies.get(term) ?? 1)
        this.idf.set(term, idf)
      }
      const tf = bm25TfNorm(hit.offsets.length, field.length, average)
      score += idf * weight(term) * tf * hit.weight
    }
    if (
      field.hits.size >= 2 &&
      hasProximityCooccurrence(Array.from(field.hits.values(), (hit) => hit.offsets))
    ) {
      score *= PROXIMITY_BOOST_MULTIPLIER
    }
    return score
  }
}
