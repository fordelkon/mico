/**
 * Shared zero-dependency text normalization, CJK Han extraction, fuzzy matching,
 * BM25 scoring, and proximity co-occurrence primitives for hybrid search engines.
 */

const BM25_K1 = 1.2
const BM25_B = 0.75
const PROXIMITY_WINDOW_CHARS = 40
const PROXIMITY_BOOST_MULTIPLIER = 1.25
const FUZZY_MIN_TOKEN_LENGTH = 5

const ASCII_ALPHA_PATTERN = /^[a-z]+$/
const ASCII_ALNUM_PATTERN = /^[a-z0-9]+$/
const HAS_VOWEL_PATTERN = /[aeiouy]/
const HAN_BIGRAM_PATTERN = /^\p{Script=Han}{2}$/u

/** Core English query stopwords shared between memory recall and Hybrid BM25 search. */
const SHARED_ENGLISH_STOPWORDS: readonly string[] = [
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
  'some'
]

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
  if (word.length < 4 || !ASCII_ALPHA_PATTERN.test(word)) return word
  if (word.length >= 5 && word.endsWith('ies')) {
    return `${word.slice(0, -3)}y`
  }
  if (word.length >= 5 && word.endsWith('ied')) {
    return `${word.slice(0, -3)}y`
  }
  if (word.length >= 6 && word.endsWith('ing')) {
    const base = word.slice(0, -3)
    if (HAS_VOWEL_PATTERN.test(base)) {
      return normalizeVerbStem(base)
    }
    return word
  }
  if (word.length >= 5 && word.endsWith('ed') && !word.endsWith('eed')) {
    const base = word.slice(0, -2)
    if (HAS_VOWEL_PATTERN.test(base)) {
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

interface TokenSpan {
  readonly token: string
  readonly raw: string
  readonly start: number
  readonly end: number
}

function normalizeNfkc(text: string): string {
  return text.normalize('NFKC')
}

/**
 * Normalizes NFKC width and splits acronyms/camelCase identifiers so
 * `HTTPServer` -> `http server` and `MCPClient` -> `mcp client`.
 */
function splitCamelAndCaseText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .toLowerCase()
}

function splitCamelAndCaseSegments(rawIdentifier: string): string[] {
  // Split on _, -, . first, then split camelCase / PascalCase / acronym boundaries.
  const delimiterParts = rawIdentifier.split(/[._-]+/).filter(Boolean)
  const segments: string[] = []
  for (const part of delimiterParts) {
    const split = part
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(' ')
      .filter(Boolean)
    for (const seg of split) segments.push(seg)
  }
  return segments
}

function extractHanRuns(text: string): string[] {
  return text.match(/\p{Script=Han}+/gu) ?? []
}

function extractHanBigramSpans(run: string, baseStart: number): TokenSpan[] {
  const chars = Array.from(run)
  if (chars.length === 0) return []
  if (chars.length === 1) {
    return [{ token: chars[0], raw: chars[0], start: baseStart, end: baseStart + chars[0].length }]
  }
  const spans: TokenSpan[] = []
  let offset = baseStart
  for (let i = 0; i < chars.length - 1; i++) {
    const a = chars[i]
    const b = chars[i + 1]
    const bigram = a + b
    spans.push({ token: bigram, raw: bigram, start: offset, end: offset + a.length + b.length })
    offset += a.length
  }
  return spans
}

/**
 * Exact 1-edit Damerau-Levenshtein (optimal string alignment) check in O(n) time
 * with zero allocations. Covers 1 substitution, 1 insertion, 1 deletion, or
 * 1 adjacent transposition.
 */
function damerauLevenshteinAtMostOne(a: string, b: string): boolean {
  if (a === b) return true
  const lenA = a.length
  const lenB = b.length
  const diff = lenA - lenB
  if (diff > 1 || diff < -1) return false

  if (diff === 0) {
    let firstMismatch = -1
    for (let i = 0; i < lenA; i++) {
      if (a.charCodeAt(i) !== b.charCodeAt(i)) {
        if (firstMismatch === -1) {
          firstMismatch = i
        } else if (
          i === firstMismatch + 1 &&
          a.charCodeAt(firstMismatch) === b.charCodeAt(i) &&
          a.charCodeAt(i) === b.charCodeAt(firstMismatch)
        ) {
          // Verify remaining suffix matches exactly after adjacent transposition.
          for (let j = i + 1; j < lenA; j++) {
            if (a.charCodeAt(j) !== b.charCodeAt(j)) return false
          }
          return true
        } else {
          return false
        }
      }
    }
    return firstMismatch !== -1
  }

  // Length differs by 1: check single insertion/deletion.
  const shorter = lenA < lenB ? a : b
  const longer = lenA < lenB ? b : a
  let i = 0
  let j = 0
  let skipped = false
  while (i < shorter.length && j < longer.length) {
    if (shorter.charCodeAt(i) === longer.charCodeAt(j)) {
      i += 1
      j += 1
    } else if (skipped) {
      return false
    } else {
      skipped = true
      j += 1
    }
  }
  return true
}

function bm25Idf(docCount: number, df: number): number {
  return Math.log(1 + (docCount - df + 0.5) / (df + 0.5))
}

function bm25TfNorm(
  tf: number,
  fieldLength: number,
  avgFieldLength: number,
  k1 = BM25_K1,
  b = BM25_B
): number {
  return (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (fieldLength / Math.max(1, avgFieldLength))))
}

function bm25TermScore(
  tf: number,
  docLen: number,
  avgLen: number,
  df: number,
  docCount: number,
  k1 = BM25_K1,
  b = BM25_B
): number {
  if (tf <= 0) return 0
  return bm25Idf(docCount, df) * bm25TfNorm(tf, docLen, avgLen, k1, b)
}

/**
 * O(M log M) sweep-line proximity check over distinct term position groups.
 * Returns true iff at least two distinct non-empty groups have positions within `windowChars`.
 */
function hasProximityCooccurrence(
  positionLists: Iterable<readonly number[]>,
  windowChars = PROXIMITY_WINDOW_CHARS
): boolean {
  const events: Array<{ offset: number; termId: number }> = []
  let groupCount = 0
  for (const positions of positionLists) {
    if (positions.length === 0) continue
    const termId = groupCount
    groupCount += 1
    for (const offset of positions) {
      events.push({ offset, termId })
    }
  }
  if (groupCount < 2 || events.length < 2) return false
  events.sort((left, right) => left.offset - right.offset)
  for (let index = 1; index < events.length; index += 1) {
    const prev = events[index - 1]
    const curr = events[index]
    if (curr.termId !== prev.termId && curr.offset - prev.offset <= windowChars) {
      return true
    }
  }
  return false
}

export type { TokenSpan }
export {
  ASCII_ALNUM_PATTERN,
  ASCII_ALPHA_PATTERN,
  BM25_B,
  BM25_K1,
  bm25Idf,
  bm25TermScore,
  bm25TfNorm,
  damerauLevenshteinAtMostOne,
  extractHanBigramSpans,
  extractHanRuns,
  FUZZY_MIN_TOKEN_LENGTH,
  HAN_BIGRAM_PATTERN,
  HAS_VOWEL_PATTERN,
  hasProximityCooccurrence,
  normalizeNfkc,
  PROXIMITY_BOOST_MULTIPLIER,
  PROXIMITY_WINDOW_CHARS,
  SHARED_ENGLISH_STOPWORDS,
  silentEStemVariant,
  splitCamelAndCaseSegments,
  splitCamelAndCaseText,
  stemEnglishWord
}
