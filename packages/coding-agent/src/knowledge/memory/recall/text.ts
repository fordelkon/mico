import {
  ASCII_ALNUM_PATTERN,
  extractHanRuns,
  FUZZY_MIN_TOKEN_LENGTH,
  SHARED_ENGLISH_STOPWORDS,
  silentEStemVariant,
  splitCamelAndCaseText,
  stemEnglishWord
} from '../../search/text-primitives'

export {
  ASCII_ALNUM_PATTERN,
  extractHanRuns,
  silentEStemVariant,
  splitCamelAndCaseText as normalizeMemoryText,
  stemEnglishWord
}

export const MIN_FUZZY_TERM_LENGTH = FUZZY_MIN_TOKEN_LENGTH

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' })

export const commonWords = new Set([
  ...SHARED_ENGLISH_STOPWORDS,
  'have',
  'has',
  'had',
  'not',
  'also',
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

interface QueryWordSpec {
  word: string
  stem: string
  altStem?: string
}

export function queryWordSpec(word: string): QueryWordSpec {
  const stem = stemEnglishWord(word)
  const altStem = silentEStemVariant(word, stem)
  return altStem ? { word, stem, altStem } : { word, stem }
}

export function* segmentWords(normalized: string, minLength: number, filterCommon: boolean) {
  // Keep offsets aligned with normalized identifiers for proximity scoring.
  const prose = normalized.replace(/[._\-\p{Script=Han}]/gu, ' ')
  for (const token of wordSegmenter.segment(prose)) {
    if (!token.isWordLike || token.segment.length < minLength) continue
    if (filterCommon && commonWords.has(token.segment)) continue
    yield token
  }
}

export function distinctWords(
  normalized: string,
  minLength: number,
  filterCommon: boolean
): Set<string> {
  const words = new Set<string>()
  for (const { segment } of segmentWords(normalized, minLength, filterCommon)) {
    words.add(segment)
  }
  return words
}

/**
 * Extracts distinctive non-stopword terms (stems + Han bigrams) for recall and sibling lookup.
 */
export function extractDistinctiveTerms(text: string): string[] {
  const normalized = splitCamelAndCaseText(text)
  const terms = new Set<string>()
  for (const word of distinctWords(normalized, 3, true)) {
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
