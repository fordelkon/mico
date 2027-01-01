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
const HAN_RUN_PATTERN = /\p{Script=Han}+/gu
const HAN_BIGRAM_PATTERN = /^\p{Script=Han}{2}$/u

interface HanBigramSpan {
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
  HAN_RUN_PATTERN.lastIndex = 0
  return [...text.matchAll(HAN_RUN_PATTERN)].map((match) => match[0])
}

function extractHanBigramSpans(run: string, baseStart: number): HanBigramSpan[] {
  const chars = Array.from(run)
  if (chars.length === 0) return []
  if (chars.length === 1) {
    return [{ token: chars[0], raw: chars[0], start: baseStart, end: baseStart + chars[0].length }]
  }
  const spans: HanBigramSpan[] = []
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

export type { HanBigramSpan }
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
  HAN_RUN_PATTERN,
  hasProximityCooccurrence,
  normalizeNfkc,
  PROXIMITY_BOOST_MULTIPLIER,
  PROXIMITY_WINDOW_CHARS,
  splitCamelAndCaseSegments,
  splitCamelAndCaseText
}
