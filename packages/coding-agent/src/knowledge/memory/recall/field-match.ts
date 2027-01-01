import { ASCII_ALNUM_PATTERN, damerauLevenshteinAtMostOne } from '../../search/text-primitives'
import {
  MIN_FUZZY_TERM_LENGTH,
  normalizeMemoryText,
  segmentWords,
  silentEStemVariant,
  stemEnglishWord
} from './text'

const STEM_MATCH_WEIGHT = 0.95
const PREFIX_MATCH_WEIGHT = 0.88
const FUZZY_MATCH_DISCOUNT = 0.85
const SUBSTRING_MATCH_WEIGHT = 0.4

const MIN_FUZZY_CANDIDATE_LENGTH = 4

interface TokenOccurrence {
  word: string
  stem: string
  offset: number
}

export interface HanRunOccurrence {
  text: string
  offset: number
}

interface FieldIndex {
  normalized: string
  docLength: number
  wordOffsets: Map<string, number[]>
  stemOffsets: Map<string, number[]>
  tokens: TokenOccurrence[]
  hanRuns: HanRunOccurrence[]
}

type WordMatchKind = 'exact' | 'stem' | 'prefix' | 'fuzzy' | 'substring'

export interface FieldTermMatch {
  weight: number
  kind: WordMatchKind
  offsets: readonly number[]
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
  const wordOffsets = new Map<string, number[]>()
  const stemOffsets = new Map<string, number[]>()
  const tokens: TokenOccurrence[] = []
  let docLength = 0

  for (const { segment, index } of segmentWords(normalized, minWordLength, filterCommon)) {
    docLength += 1
    appendOffset(wordOffsets, segment, index)

    const stem = stemEnglishWord(segment)
    const altStem = silentEStemVariant(segment, stem)
    appendOffset(stemOffsets, stem, index)
    if (altStem) {
      appendOffset(stemOffsets, altStem, index)
    }

    tokens.push({ word: segment, stem, offset: index })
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
    wordOffsets,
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
  const exact = field.wordOffsets.get(word)
  if (exact) return { weight: 1, kind: 'exact', offsets: exact }

  const primary = field.stemOffsets.get(stem)
  const alternate = altStem ? field.stemOffsets.get(altStem) : undefined
  const offsets = alternate && alternate.length > (primary?.length ?? 0) ? alternate : primary
  if (offsets) return { weight: STEM_MATCH_WEIGHT, kind: 'stem', offsets }

  // Prefix match before fuzzy edit-distance fallback.
  if (allowPrefixAndSubstring && word.length >= 3) {
    const prefixOffsets: number[] = []
    for (const token of field.tokens) {
      if (token.word.startsWith(word)) prefixOffsets.push(token.offset)
    }
    if (prefixOffsets.length > 0) {
      return {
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
      const wordClose = damerauLevenshteinAtMostOne(word, token.word)
      const stemClose =
        !wordClose &&
        stem.length >= MIN_FUZZY_CANDIDATE_LENGTH &&
        token.stem.length >= MIN_FUZZY_CANDIDATE_LENGTH &&
        damerauLevenshteinAtMostOne(stem, token.stem)
      if (wordClose || stemClose) {
        fuzzyOffsets.push(token.offset)
      }
    }
    if (fuzzyOffsets.length > 0) {
      return {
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
): Map<string, number[]> {
  const offsets = new Map<string, number[]>()
  if (!hanQueryTerms.size) return offsets

  for (const run of field.hanRuns) {
    if (run.text.length === 1) {
      if (hanQueryTerms.has(run.text)) {
        appendOffset(offsets, run.text, run.offset)
      }
      continue
    }
    let index = 0
    while (index <= run.text.length - 2) {
      const pair = run.text.slice(index, index + 2)
      if (hanQueryTerms.has(pair)) {
        appendOffset(offsets, pair, run.offset + index)
        index += 2
      } else {
        index += 1
      }
    }
  }

  return offsets
}
