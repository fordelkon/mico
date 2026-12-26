import type { MemoryDriftState } from '../schema'

export const MIN_FUZZY_TERM_LENGTH = 5
export const MIN_FUZZY_CANDIDATE_LENGTH = 4
export const ASCII_ALPHA = /^[a-z]+$/
export const ASCII_ALNUM = /^[a-z0-9]+$/
export const HAN_BIGRAM = /^\p{Script=Han}{2}$/u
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

/**
 * Normalizes NFKC width and splits acronyms/camelCase identifiers so
 * `HTTPServer` -> `http server` and `MCPClient` -> `mcp client`.
 */
export function normalizeMemoryText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .toLowerCase()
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
  if (word.length < 4 || !ASCII_ALPHA.test(word)) return word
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

/**
 * Checks Optimal String Alignment (Damerau-Levenshtein) edit distance <= 1 in
 * O(L) time with zero allocations: 1 substitution, 1 insertion, 1 deletion, or
 * 1 adjacent character transposition.
 */
export function isWithinEditDistanceOne(left: string, right: string): boolean {
  if (left === right) return true
  const lenDiff = Math.abs(left.length - right.length)
  if (lenDiff > 1) return false

  if (lenDiff === 0) {
    let mismatch = 0
    while (mismatch < left.length && left[mismatch] === right[mismatch]) {
      mismatch += 1
    }
    // Single substitution
    if (left.slice(mismatch + 1) === right.slice(mismatch + 1)) return true
    // Single adjacent transposition
    return (
      mismatch + 1 < left.length &&
      left[mismatch] === right[mismatch + 1] &&
      left[mismatch + 1] === right[mismatch] &&
      left.slice(mismatch + 2) === right.slice(mismatch + 2)
    )
  }

  const shorter = left.length < right.length ? left : right
  const longer = left.length < right.length ? right : left
  let mismatch = 0
  while (mismatch < shorter.length && shorter[mismatch] === longer[mismatch]) {
    mismatch += 1
  }
  return shorter.slice(mismatch) === longer.slice(mismatch + 1)
}

export function extractHanRuns(normalized: string): string[] {
  return [...normalized.matchAll(/\p{Script=Han}+/gu)].map((match) => match[0])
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
 * Builds asymmetric wide index tokens for SQLite FTS5 (`memory_fts`):
 * emits original compounds, camelCase/acronym splits, English stems, and
 * CJK Han bigrams so unicode61 FTS5 matches stems, identifiers, and CJK cleanly.
 */
export function buildWideFtsTokens(text: string): string {
  const tokens: string[] = []
  const seenExtras = new Set<string>()
  const nfkcLower = text.normalize('NFKC').toLowerCase()
  for (const match of nfkcLower.matchAll(/[a-z0-9]+/gu)) {
    const raw = match[0]
    if (raw.length >= 2 && !seenExtras.has(raw)) {
      seenExtras.add(raw)
      tokens.push(raw)
    }
  }

  const normalized = normalizeMemoryText(text)
  const prose = normalized.replace(/[._\-\p{Script=Han}]/gu, ' ')
  for (const { segment, isWordLike } of wordSegmenter.segment(prose)) {
    if (!isWordLike || segment.length < 1) continue
    tokens.push(segment)
    const stem = stemEnglishWord(segment)
    if (stem !== segment) tokens.push(stem)
    const altStem = silentEStemVariant(segment, stem)
    if (altStem && altStem !== stem) tokens.push(altStem)
  }

  for (const run of extractHanRuns(normalized)) {
    if (run.length === 1) {
      tokens.push(run)
      continue
    }
    for (let index = 0; index <= run.length - 2; index++) {
      tokens.push(run.slice(index, index + 2))
    }
    tokens.push(run)
  }

  return tokens.join(' ')
}

function escapeFtsLiteral(token: string): string {
  return `"${token.replaceAll('"', '""')}"`
}

/**
 * Builds a safe, narrow FTS5 MATCH expression for high-recall candidate
 * prefiltering (stripping stopwords & question words, adding stems, 3-char
 * prefix wildcards for 1-edit typo recall, and CJK Han bigrams).
 */
export function buildFtsMatchQuery(query: string): string | null {
  const normalized = normalizeMemoryText(query)
  const allWords = [...extractWordFrequencies(normalized, 1, false).keys()]
  const words = allWords.filter((word) => !commonWords.has(word))
  const runs = extractHanRuns(normalized)

  const clauses = new Set<string>()
  const compactKey = query.normalize('NFKC').trim().toLowerCase()
  if (/^[a-z0-9]{2,64}$/.test(compactKey) && !commonWords.has(compactKey)) {
    clauses.add(escapeFtsLiteral(compactKey))
  }

  for (const word of words) {
    clauses.add(escapeFtsLiteral(word))
    const stem = stemEnglishWord(word)
    if (stem !== word) clauses.add(escapeFtsLiteral(stem))
    const altStem = silentEStemVariant(word, stem)
    if (altStem && altStem !== stem) clauses.add(escapeFtsLiteral(altStem))
    if (word.length >= 3 && ASCII_ALNUM.test(word)) {
      clauses.add(`${word}*`)
    }
    if (word.length >= MIN_FUZZY_TERM_LENGTH && ASCII_ALNUM.test(word)) {
      const prefix = word.slice(0, 3)
      if (ASCII_ALNUM.test(prefix)) {
        clauses.add(`${prefix}*`)
      }
    }
  }

  for (const run of runs) {
    if (run.length === 1) {
      clauses.add(escapeFtsLiteral(run))
      continue
    }
    for (let index = 0; index <= run.length - 2; index++) {
      const pair = run.slice(index, index + 2)
      if (!commonWords.has(pair)) {
        clauses.add(escapeFtsLiteral(pair))
      }
    }
  }

  if (clauses.size === 0) return null
  return Array.from(clauses).slice(0, 32).join(' OR ')
}

/**
 * Extracts distinctive non-stopword terms (stems + Han bigrams) for recall and sibling lookup.
 */
export function extractDistinctiveTerms(text: string): string[] {
  const normalized = normalizeMemoryText(text)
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
