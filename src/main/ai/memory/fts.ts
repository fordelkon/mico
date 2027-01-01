import {
  ASCII_ALNUM_PATTERN,
  commonWords,
  extractHanRuns,
  extractWordFrequencies,
  MIN_FUZZY_TERM_LENGTH,
  normalizeMemoryText,
  silentEStemVariant,
  stemEnglishWord,
  wordSegmenter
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
    if (word.length >= 3 && ASCII_ALNUM_PATTERN.test(word)) {
      clauses.add(`${word}*`)
    }
    if (word.length >= MIN_FUZZY_TERM_LENGTH && ASCII_ALNUM_PATTERN.test(word)) {
      const prefix = word.slice(0, 3)
      if (ASCII_ALNUM_PATTERN.test(prefix)) {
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
