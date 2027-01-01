import type { MemoryDriftState } from '@mico/protocol'
import {
  ASCII_ALNUM_PATTERN,
  ASCII_ALPHA_PATTERN,
  damerauLevenshteinAtMostOne,
  extractHanRuns,
  FUZZY_MIN_TOKEN_LENGTH,
  HAN_BIGRAM_PATTERN,
  splitCamelAndCaseText
} from '../../search/text-primitives'

export {
  ASCII_ALNUM_PATTERN,
  ASCII_ALPHA_PATTERN,
  damerauLevenshteinAtMostOne as isWithinEditDistanceOne,
  extractHanRuns,
  HAN_BIGRAM_PATTERN,
  splitCamelAndCaseText as normalizeMemoryText
}

export const MIN_FUZZY_TERM_LENGTH = FUZZY_MIN_TOKEN_LENGTH
export const MIN_FUZZY_CANDIDATE_LENGTH = 4
const HAS_VOWEL = /[aeiouy]/

export const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' })

export const commonWords = new Set([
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

export interface QueryWordSpec {
  word: string
  stem: string
  altStem?: string
}

/**
 * Returns the ranking score multiplier for a record's evidence drift state.
 * `changed`/`unresolved` receive 0.5x; `missing` receives 0.2x.
 */
export function driftRankingMultiplier(driftState?: MemoryDriftState): number {
  if (driftState === 'changed' || driftState === 'unresolved') return 0.5
  if (driftState === 'missing') return 0.2
  return 1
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
export function stemEnglishWord(word: string): string {
  if (word.length < 4 || !ASCII_ALPHA_PATTERN.test(word)) return word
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
export function silentEStemVariant(word: string, stem: string): string | undefined {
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

export function queryWordSpec(word: string): QueryWordSpec {
  const stem = stemEnglishWord(word)
  const altStem = silentEStemVariant(word, stem)
  return altStem ? { word, stem, altStem } : { word, stem }
}

export function extractWordFrequencies(
  normalized: string,
  minLength: number,
  filterCommon: boolean
): Map<string, number> {
  const freqs = new Map<string, number>()
  // Match ordinary language to technical identifiers such as cache_policy, cache-policy or cachePolicy.
  const prose = normalized.replace(/[._\-\p{Script=Han}]/gu, ' ')
  for (const { segment, isWordLike } of wordSegmenter.segment(prose)) {
    if (!isWordLike || segment.length < minLength) continue
    if (filterCommon && commonWords.has(segment)) continue
    freqs.set(segment, (freqs.get(segment) ?? 0) + 1)
  }
  return freqs
}

/**
 * Extracts distinctive non-stopword terms (stems + Han bigrams) for recall and sibling lookup.
 */
export function extractDistinctiveTerms(text: string): string[] {
  const normalized = splitCamelAndCaseText(text)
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
