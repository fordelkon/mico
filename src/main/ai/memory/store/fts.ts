import {
  ASCII_ALNUM_PATTERN,
  analyzeMemoryQuery,
  commonWords,
  extractHanRuns,
  MIN_FUZZY_TERM_LENGTH,
  normalizeMemoryText,
  segmentMemoryWords,
  silentEStemVariant,
  stemEnglishWord
} from '@mico/coding-agent/knowledge'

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
  for (const { segment } of segmentMemoryWords(normalized, 1, false)) {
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

export function escapeFtsLiteral(token: string): string {
  return `"${token.replaceAll('"', '""')}"`
}

/**
 * Builds a safe, narrow FTS5 MATCH expression for high-recall candidate
 * prefiltering (stripping stopwords & question words, adding stems, 3-char
 * prefix wildcards for 1-edit typo recall, and CJK Han bigrams).
 */
export function buildFtsMatchQuery(query: string): string | null {
  const { words, hanTerms } = analyzeMemoryQuery(query, 'search')

  const clauses = new Set<string>()
  const compactKey = query.normalize('NFKC').trim().toLowerCase()
  if (/^[a-z0-9]{2,64}$/.test(compactKey) && !commonWords.has(compactKey)) {
    clauses.add(escapeFtsLiteral(compactKey))
  }

  for (const { word, stem, altStem } of words) {
    clauses.add(escapeFtsLiteral(word))
    if (stem !== word) clauses.add(escapeFtsLiteral(stem))
    if (altStem && altStem !== stem) clauses.add(escapeFtsLiteral(altStem))
    if (!ASCII_ALNUM_PATTERN.test(word)) continue
    if (word.length >= 3) clauses.add(`${word}*`)
    if (word.length >= MIN_FUZZY_TERM_LENGTH) clauses.add(`${word.slice(0, 3)}*`)
  }

  for (const term of hanTerms) {
    if (!commonWords.has(term)) clauses.add(escapeFtsLiteral(term))
  }

  if (clauses.size === 0) return null
  return Array.from(clauses).slice(0, 32).join(' OR ')
}
