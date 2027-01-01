import {
  ASCII_ALNUM_PATTERN,
  bm25TfNorm,
  hasProximityCooccurrence,
  PROXIMITY_BOOST_MULTIPLIER,
  PROXIMITY_WINDOW_CHARS
} from '../../search/text-primitives'
import {
  commonWords,
  isWithinEditDistanceOne,
  MIN_FUZZY_CANDIDATE_LENGTH,
  MIN_FUZZY_TERM_LENGTH,
  normalizeMemoryText,
  silentEStemVariant,
  stemEnglishWord,
  wordSegmenter
} from './text'

const STEM_MATCH_WEIGHT = 0.95
const PREFIX_MATCH_WEIGHT = 0.88
const FUZZY_MATCH_DISCOUNT = 0.85
const SUBSTRING_MATCH_WEIGHT = 0.4

export const PROXIMITY_BOOST = PROXIMITY_BOOST_MULTIPLIER
export { bm25TfNorm, PROXIMITY_WINDOW_CHARS }

export interface TokenOccurrence {
  word: string
  stem: string
  altStem?: string
  offset: number
}

export interface HanRunOccurrence {
  text: string
  offset: number
}

export interface FieldIndex {
  normalized: string
  docLength: number
  wordFreqs: Map<string, number>
  wordOffsets: Map<string, number[]>
  stemFreqs: Map<string, number>
  stemOffsets: Map<string, number[]>
  tokens: TokenOccurrence[]
  hanRuns: HanRunOccurrence[]
}

export type WordMatchKind = 'exact' | 'stem' | 'prefix' | 'fuzzy' | 'substring'

export interface FieldTermMatch {
  count: number
  weight: number
  kind: WordMatchKind
  offsets: readonly number[]
}

export interface HanFieldMatches {
  freqs: Map<string, number>
  offsets: Map<string, number[]>
}

function appendOffset(map: Map<string, number[]>, key: string, offset: number): void {
  const existing = map.get(key)
  if (existing) {
    existing.push(offset)
  } else {
    map.set(key, [offset])
  }
}

export function buildFieldIndex(
  text: string,
  minWordLength: number,
  filterCommon: boolean
): FieldIndex {
  const normalized = normalizeMemoryText(text)
  // 1-for-1 replacement keeps character offsets aligned with `normalized` for proximity windows.
  const prose = normalized.replace(/[._\-\p{Script=Han}]/gu, ' ')
  const wordFreqs = new Map<string, number>()
  const wordOffsets = new Map<string, number[]>()
  const stemFreqs = new Map<string, number>()
  const stemOffsets = new Map<string, number[]>()
  const tokens: TokenOccurrence[] = []
  let docLength = 0

  for (const { segment, index, isWordLike } of wordSegmenter.segment(prose)) {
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

export function matchWordInField(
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
  if (word.length >= MIN_FUZZY_TERM_LENGTH && ASCII_ALNUM_PATTERN.test(word)) {
    const fuzzyOffsets: number[] = []
    for (const token of field.tokens) {
      if (token.word.length < MIN_FUZZY_CANDIDATE_LENGTH || !ASCII_ALNUM_PATTERN.test(token.word)) {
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
export function matchHanTermsInField(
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
export function hasFieldProximityCooccurrence(
  termOffsets: ReadonlyMap<string, readonly number[]>,
  windowChars = PROXIMITY_WINDOW_CHARS
): boolean {
  if (termOffsets.size < 2) return false
  return hasProximityCooccurrence(termOffsets.values(), windowChars)
}
