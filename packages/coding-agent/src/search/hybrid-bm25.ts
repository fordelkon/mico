/**
 * Zero-dependency multilingual Hybrid BM25 ranking engine shared across
 * skills discovery, MCP tool discovery, prompt shortlisting, and memory search.
 *
 * Key properties:
 * - NFKC normalization + camelCase/PascalCase/snake_case identifier splitting
 * - Deterministic English suffix stemming + CJK Han overlapping bigrams
 * - 2-character technical token allowlist (ui, db, ci, cd, go, pr, ts, js, k8s, s3, ip, os, ai, ml, qa, sh, py, rb, rs, io)
 * - Asymmetric narrow query tokenization (strips EN/ZH stopwords & question words)
 * - 1-edit Damerau-Levenshtein typo tolerance for Latin tokens (length >= 5)
 * - 40-character proximity boost (1.25x) when multiple query terms co-occur closely
 * - Negative-trigger clause splitting & dual-column scoring (BM25_pos * proximity + exactIdBoost - lambda * BM25_negOnly)
 * - Evidence-first abstention reporting (abstained, corpusMissing, unmatchedTerms, disambiguationHints)
 */

const TECH_TWO_CHAR_ALLOWLIST = new Set([
  'ui',
  'db',
  'ci',
  'cd',
  'go',
  'pr',
  'ts',
  'js',
  'k8s',
  's3',
  'ip',
  'os',
  'ai',
  'ml',
  'qa',
  'sh',
  'py',
  'rb',
  'rs',
  'io'
])

const PROTECTED_STEM_TOKENS = new Set([
  ...TECH_TWO_CHAR_ALLOWLIST,
  'aws',
  'css',
  'dns',
  'tls',
  'sql',
  'ios',
  'api',
  'sdk',
  'cli',
  'mcp',
  'llm',
  'rag',
  'url',
  'uri',
  'rpc',
  'ssh',
  'ssl',
  'jwt',
  'xml',
  'csv',
  'dom',
  'env',
  'git',
  'npm',
  'vfs',
  'ipc',
  'tla',
  'fts',
  'bm25',
  'macos',
  'linux',
  'redis',
  'postgres',
  'sqlite',
  'status',
  'process',
  'analysis',
  'focus',
  'nexus',
  'canvas',
  'alias',
  'bytes',
  'types',
  'files',
  'rules',
  'notes',
  'issues',
  'routes',
  'pages',
  'nodes',
  'lines',
  'codes'
])

const ENGLISH_QUERY_STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'but',
  'for',
  'with',
  'from',
  'this',
  'that',
  'these',
  'those',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'to',
  'of',
  'in',
  'on',
  'at',
  'by',
  'as',
  'it',
  'its',
  'into',
  'about',
  'how',
  'what',
  'which',
  'who',
  'where',
  'when',
  'why',
  'can',
  'could',
  'would',
  'should',
  'will',
  'shall',
  'may',
  'might',
  'do',
  'does',
  'did',
  'please',
  'help',
  'me',
  'my',
  'our',
  'your',
  'you',
  'i',
  'we',
  'they',
  'them',
  'their',
  'need',
  'want',
  'just',
  'some',
  'any',
  'all',
  'there',
  'here',
  'use',
  'using'
])

// Ordered longest-first so multi-character Chinese question phrases strip cleanly before bigramming.
const CHINESE_QUERY_STOPWORD_PATTERN =
  /(?:请问|帮我|帮忙|如何|怎么|怎样|什么|是否|可以|能否|能不能|需要|想要|一下|使用|告诉我|解释一下|请|帮|吗|呢|吧|啊|的|了)/gu

const NEGATIVE_CLAUSE_MARKER =
  /(?:\b(?:do\s+not\s+use|don't\s+use|never\s+use|not\s+(?:meant\s+|intended\s+|suitable\s+)?for|excludes(?:\s*:|\s+)|exclude\s*:|avoid\s+(?:using\s+)?(?:this\s+)?(?:\w+\s+){0,3}?for|avoid\s+using)\b|不适用于|不要用于|请勿用于|切勿用于|避免用于|排除\s*[:：]?)/i

const SIBLING_HINT_PATTERN =
  /(?:\b(?:use|try|see|prefer|switch\s+to)\s+[`'"$]?([a-z0-9][a-z0-9._-]{1,63})[`'"]?(?:\s+instead)?|\b([a-z0-9][a-z0-9._-]{1,63})\s+instead\b|(?:改用|请使用|使用)\s*[`'"$]?([a-z0-9][a-z0-9._-]{1,63})[`'"]?)/gi

const NON_SLUG_HINT_WORDS = new Set([
  'for',
  'the',
  'this',
  'that',
  'these',
  'those',
  'it',
  'its',
  'them',
  'when',
  'with',
  'from',
  'into',
  'only',
  'more',
  'another',
  'other',
  'instead',
  'tool',
  'tools',
  'skill',
  'skills',
  'command',
  'commands',
  'one',
  'here',
  'there',
  'your',
  'our'
])

const PROXIMITY_WINDOW_CHARS = 40
const PROXIMITY_BOOST_MULTIPLIER = 1.25
const DEFAULT_NEGATIVE_PENALTY_LAMBDA = 1.5
const DEFAULT_BM25_K1 = 1.2
const DEFAULT_BM25_B = 0.75
const DEFAULT_MIN_SCORE = 0.15
const FUZZY_MIN_TOKEN_LENGTH = 5
const FUZZY_MATCH_WEIGHT = 0.75

const HAN_RUN_PATTERN = /\p{Script=Han}+/gu
const WORD_OR_HAN_PATTERN =
  /\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}]+(?:[._-][\p{L}\p{N}]+)*)/gu
const ASCII_ALPHA_PATTERN = /^[a-z]+$/
const DIGITS_ONLY_PATTERN = /^\d+$/
const ASCII_ALNUM_PATTERN = /^[a-z0-9]+$/
const HAS_VOWEL_PATTERN = /[aeiouy]/

interface NegativeClauseSplit {
  readonly positive: string
  readonly negative: string
  readonly siblingHints: readonly string[]
}

interface IndexedTokenSpan {
  readonly token: string
  readonly raw: string
  readonly start: number
  readonly end: number
}

interface HybridBm25Document<T> {
  readonly item: T
  readonly id: string
  readonly name: string
  readonly identifiers?: readonly (string | undefined)[]
  readonly description?: string
  readonly whenToUse?: string
  readonly whenNotToUse?: string | readonly string[]
  readonly excludes?: readonly string[]
}

interface HybridBm25Options {
  readonly lambda?: number
  readonly k1?: number
  readonly b?: number
  readonly minScore?: number
  readonly matchPolicy?: 'all-preferred' | 'any' | 'all'
  readonly nameWeight?: number
  readonly identifierWeight?: number
  readonly positiveWeight?: number
}

interface HybridBm25Hit<T> {
  readonly item: T
  readonly id: string
  readonly score: number
  readonly positiveScore: number
  readonly negativePenalty: number
  readonly exactMatch: boolean
  readonly proximityBoosted: boolean
  readonly matchedTerms: readonly string[]
  readonly matchedFields: readonly string[]
  readonly siblingHints: readonly string[]
}

interface HybridBm25Result<T> {
  readonly ranked: readonly HybridBm25Hit<T>[]
  readonly abstained: boolean
  readonly corpusMissing: boolean
  readonly unmatchedTerms: readonly string[]
  readonly disambiguationHints: readonly string[]
}

interface PreparedBm25Index<T> {
  readonly size: number
  readonly docs: readonly HybridBm25Document<T>[]
  search(query: string, options?: HybridBm25Options): HybridBm25Result<T>
}

function normalizeText(text: string): string {
  return text.normalize('NFKC')
}

function dedupTrailingDoubleConsonant(stem: string): string {
  if (stem.length < 4) return stem
  const last = stem.charAt(stem.length - 1)
  const prev = stem.charAt(stem.length - 2)
  if (last === prev && 'bdfglmnprt'.includes(last)) {
    return stem.slice(0, -1)
  }
  return stem
}

/** Deterministic English suffix stemmer tailored for software & operational terms. */
function stemEnglishToken(raw: string): string {
  const token = raw.toLowerCase()
  if (token.length < 4 || !ASCII_ALPHA_PATTERN.test(token)) return token
  if (PROTECTED_STEM_TOKENS.has(token)) {
    if (
      token === 'bytes' ||
      token === 'types' ||
      token === 'files' ||
      token === 'rules' ||
      token === 'notes' ||
      token === 'issues' ||
      token === 'routes' ||
      token === 'pages' ||
      token === 'nodes' ||
      token === 'lines' ||
      token === 'codes'
    ) {
      return token.slice(0, -1)
    }
    return token
  }

  let stem = token
  if (stem.endsWith('ments') && stem.length >= 9) {
    stem = stem.slice(0, -5)
  } else if (stem.endsWith('ment') && stem.length >= 8) {
    stem = stem.slice(0, -4)
  } else if (stem.endsWith('ations') && stem.length >= 8) {
    stem = stem.slice(0, -4)
  } else if (stem.endsWith('ation') && stem.length >= 7) {
    stem = stem.slice(0, -3)
  } else if (stem.endsWith('tions') && stem.length >= 7) {
    stem = stem.slice(0, -4)
  } else if (stem.endsWith('tion') && stem.length >= 6) {
    stem = stem.slice(0, -3)
  } else if (stem.endsWith('ies') && stem.length >= 5) {
    stem = `${stem.slice(0, -3)}y`
  } else if (stem.endsWith('ied') && stem.length >= 5) {
    stem = `${stem.slice(0, -3)}y`
  } else if (stem.endsWith('sses') && stem.length >= 6) {
    stem = stem.slice(0, -2)
  } else if (/(?:shes|ches|xes|zes)$/.test(stem) && stem.length >= 6) {
    stem = stem.slice(0, -2)
  } else if (stem.endsWith('ing') && stem.length >= 6) {
    const base = stem.slice(0, -3)
    if (HAS_VOWEL_PATTERN.test(base)) stem = dedupTrailingDoubleConsonant(base)
  } else if (stem.endsWith('ed') && stem.length >= 5) {
    const base = stem.slice(0, -2)
    if (HAS_VOWEL_PATTERN.test(base)) stem = dedupTrailingDoubleConsonant(base)
  } else if (stem.endsWith('s') && stem.length >= 4 && !/(?:ss|us|is|os)$/.test(stem)) {
    stem = stem.slice(0, -1)
  }

  // Fold silent trailing 'e' on longer verb/noun stems (migrate/migrat, invoice/invoic, cache/cach).
  if (
    stem.length >= 5 &&
    stem.endsWith('e') &&
    !/(?:ee|le|ue|oe|ye|ae)$/.test(stem) &&
    /[bcdfghjklmnpqrstvwxz]e$/.test(stem)
  ) {
    stem = stem.slice(0, -1)
  }

  return stem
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

function keepSegment(lower: string): boolean {
  if (lower.length === 0) return false
  if (TECH_TWO_CHAR_ALLOWLIST.has(lower)) return true
  if (DIGITS_ONLY_PATTERN.test(lower)) return true
  return lower.length >= 3
}

function extractHanBigrams(run: string, baseStart: number): IndexedTokenSpan[] {
  const chars = Array.from(run)
  if (chars.length === 1) {
    return [{ token: chars[0], raw: chars[0], start: baseStart, end: baseStart + chars[0].length }]
  }
  const spans: IndexedTokenSpan[] = []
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

function tokenizeWithSpans(text: string, isQuery: boolean): IndexedTokenSpan[] {
  const normalized = normalizeText(text)
  const working = isQuery ? normalized.replace(CHINESE_QUERY_STOPWORD_PATTERN, ' ') : normalized
  const spans: IndexedTokenSpan[] = []

  for (const match of working.matchAll(WORD_OR_HAN_PATTERN)) {
    const raw = match[0]
    const start = match.index ?? 0
    if (HAN_RUN_PATTERN.test(raw)) {
      HAN_RUN_PATTERN.lastIndex = 0
      spans.push(...extractHanBigrams(raw, start))
      continue
    }
    HAN_RUN_PATTERN.lastIndex = 0
    const segments = splitCamelAndCaseSegments(raw)
    let cursor = start
    for (const segment of segments) {
      const lower = segment.toLowerCase()
      const idx = raw.indexOf(segment, Math.max(0, cursor - start))
      const segStart = idx >= 0 ? start + idx : cursor
      const segEnd = segStart + segment.length
      cursor = segEnd
      if (!keepSegment(lower)) continue
      if (isQuery && ENGLISH_QUERY_STOPWORDS.has(lower)) continue
      spans.push({ token: stemEnglishToken(lower), raw: lower, start: segStart, end: segEnd })
    }
  }
  return spans
}

type QueryTermEntry = {
  readonly stem: string
  readonly raw: string
}

function tokenizeQueryEntries(query: string): QueryTermEntry[] {
  const spans = tokenizeWithSpans(query, true)
  const source = spans.length > 0 ? spans : tokenizeWithSpans(query, false)
  const seen = new Set<string>()
  const entries: QueryTermEntry[] = []
  for (const span of source) {
    if (seen.has(span.token)) continue
    seen.add(span.token)
    entries.push({ stem: span.token, raw: span.raw })
  }
  return entries
}

/** Tokenize document text into normalized stems, technical 2-char tokens, and CJK bigrams. */
function tokenizeDocument(text: string): string[] {
  return tokenizeWithSpans(text, false).map((span) => span.token)
}

/** Asymmetric narrow query tokenizer: strips EN/ZH stopwords and question words. */
function tokenizeQuery(query: string): string[] {
  const narrow = tokenizeWithSpans(query, true).map((span) => span.token)
  if (narrow.length > 0) return [...new Set(narrow)]
  // Fallback when query consists solely of stopwords so explicit searches still run.
  const fallback = tokenizeWithSpans(query, false).map((span) => span.token)
  return [...new Set(fallback)]
}

/**
 * Exact 1-edit Damerau-Levenshtein (optimal string alignment) check in O(n) time.
 * Covers 1 substitution, 1 insertion, 1 deletion, or 1 adjacent transposition.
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

function extractSiblingHints(negativeText: string): string[] {
  const hints = new Set<string>()
  SIBLING_HINT_PATTERN.lastIndex = 0
  let match = SIBLING_HINT_PATTERN.exec(negativeText)
  while (match !== null) {
    const candidate = (match[1] ?? match[2] ?? match[3] ?? '').toLowerCase().replace(/\.+$/, '')
    if (
      candidate.length >= 2 &&
      !NON_SLUG_HINT_WORDS.has(candidate) &&
      !ENGLISH_QUERY_STOPWORDS.has(candidate)
    ) {
      hints.add(candidate)
    }
    match = SIBLING_HINT_PATTERN.exec(negativeText)
  }
  return [...hints]
}

/**
 * Splits a description into positive applicability clauses and negative exclusion clauses,
 * preventing negative triggers ("Do not use for X — use Y instead") from boosting on X.
 */
function splitNegativeClauses(text: string): NegativeClauseSplit {
  const normalized = normalizeText(text).trim()
  if (!normalized) return { positive: '', negative: '', siblingHints: [] }

  // Split into sentence-like segments first while preserving clause boundaries.
  const sentences = normalized
    .split(/(?<=[.!?;。！？\n])\s+|[\r\n]+/)
    .map((segment) => segment.trim())
    .filter(Boolean)

  const positiveParts: string[] = []
  const negativeParts: string[] = []

  for (const sentence of sentences) {
    const match = NEGATIVE_CLAUSE_MARKER.exec(sentence)
    if (!match) {
      positiveParts.push(sentence)
      continue
    }
    const markerIndex = match.index
    if (markerIndex > 0) {
      const before = sentence
        .slice(0, markerIndex)
        .replace(/[,;，；—–\s(-]+$/, '')
        .trim()
      if (before) positiveParts.push(before)
    }
    const negativeClause = sentence.slice(markerIndex).trim()
    if (negativeClause) negativeParts.push(negativeClause)
  }

  const positive = positiveParts.join(' ').trim()
  const negative = negativeParts.join(' ').trim()
  const siblingHints = negative ? extractSiblingHints(negative) : []
  return { positive, negative, siblingHints }
}

type PreparedDoc<T> = {
  readonly doc: HybridBm25Document<T>
  readonly index: number
  readonly lowerId: string
  readonly lowerName: string
  readonly nameCounts: Map<string, number>
  readonly idCounts: Map<string, number>
  readonly posCounts: Map<string, number>
  readonly negOnlyCounts: Map<string, number>
  readonly nameLen: number
  readonly idLen: number
  readonly posLen: number
  readonly negLen: number
  readonly positiveSpans: Map<string, readonly number[]>
  readonly positiveVocab: Set<string>
  readonly positiveRawToStem: Map<string, string>
  readonly negOnlyVocab: Set<string>
  readonly negOnlyRawToStem: Map<string, string>
  readonly siblingHints: readonly string[]
}

function countTokens(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1)
  }
  return counts
}

function isReadonlyStringArray(value: string | readonly string[]): value is readonly string[] {
  return Array.isArray(value)
}

function prepareDocument<T>(doc: HybridBm25Document<T>, index: number): PreparedDoc<T> {
  const lowerId = normalizeText(doc.id).toLowerCase().trim()
  const lowerName = normalizeText(doc.name).toLowerCase().trim()
  const split = splitNegativeClauses(doc.description ?? '')
  const explicitPositive = [split.positive, doc.whenToUse ?? ''].filter(Boolean).join(' ').trim()
  const explicitNotToUse =
    doc.whenNotToUse === undefined
      ? ''
      : isReadonlyStringArray(doc.whenNotToUse)
        ? doc.whenNotToUse.join(' ')
        : doc.whenNotToUse
  const explicitExcludes = doc.excludes?.join(' ') ?? ''
  const combinedNegative = [split.negative, explicitNotToUse, explicitExcludes]
    .filter(Boolean)
    .join(' ')
    .trim()

  const siblingHints = [
    ...new Set([
      ...split.siblingHints,
      ...(explicitNotToUse ? extractSiblingHints(explicitNotToUse) : [])
    ])
  ]

  const nameSpans = tokenizeWithSpans(doc.name, false)
  const identifierText = (doc.identifiers ?? []).filter(Boolean).join(' ')
  const idSpans = tokenizeWithSpans(identifierText, false)
  const posSpans = tokenizeWithSpans(explicitPositive, false)

  const nameTokens = nameSpans.map((span) => span.token)
  const idTokens = idSpans.map((span) => span.token)
  const posTokens = posSpans.map((span) => span.token)

  const nameCounts = countTokens(nameTokens)
  const idCounts = countTokens(idTokens)
  const posCounts = countTokens(posTokens)

  const positiveVocab = new Set<string>([
    ...nameCounts.keys(),
    ...idCounts.keys(),
    ...posCounts.keys()
  ])
  const positiveRawToStem = new Map<string, string>()
  for (const span of [...nameSpans, ...idSpans, ...posSpans]) {
    if (!positiveRawToStem.has(span.raw)) positiveRawToStem.set(span.raw, span.token)
  }

  // Build negative-ONLY counts: tokens that also appear in positive fields do NOT trigger penalty.
  const negSpans = tokenizeWithSpans(combinedNegative, false)
  const negOnlyCounts = new Map<string, number>()
  const negOnlyRawToStem = new Map<string, string>()
  for (const span of negSpans) {
    if (positiveVocab.has(span.token)) continue
    negOnlyCounts.set(span.token, (negOnlyCounts.get(span.token) ?? 0) + 1)
    if (!negOnlyRawToStem.has(span.raw)) negOnlyRawToStem.set(span.raw, span.token)
  }

  // Record token positions in combined positive text for 40-char proximity check.
  const combinedPosText = [doc.name, identifierText, explicitPositive].filter(Boolean).join(' ')
  const combinedSpans = tokenizeWithSpans(combinedPosText, false)
  const positiveSpans = new Map<string, number[]>()
  for (const span of combinedSpans) {
    const existing = positiveSpans.get(span.token)
    if (existing) existing.push(span.start)
    else positiveSpans.set(span.token, [span.start])
  }

  return {
    doc,
    index,
    lowerId,
    lowerName,
    nameCounts,
    idCounts,
    posCounts,
    negOnlyCounts,
    nameLen: Math.max(1, nameTokens.length),
    idLen: Math.max(1, idTokens.length),
    posLen: Math.max(1, posTokens.length),
    negLen: Math.max(1, negSpans.length),
    positiveSpans,
    positiveVocab,
    positiveRawToStem,
    negOnlyVocab: new Set(negOnlyCounts.keys()),
    negOnlyRawToStem,
    siblingHints
  }
}

function bm25TermScore(
  tf: number,
  docLen: number,
  avgLen: number,
  df: number,
  n: number,
  k1: number,
  b: number
): number {
  if (tf <= 0) return 0
  const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5))
  const norm = 1 - b + b * (docLen / Math.max(1, avgLen))
  return idf * ((tf * (k1 + 1)) / (tf + k1 * norm))
}

function hasProximityCooccurrence(
  matchedTokens: readonly string[],
  spansByToken: Map<string, readonly number[]>
): boolean {
  if (matchedTokens.length < 2) return false
  const positionLists: Array<readonly number[]> = []
  for (const token of matchedTokens) {
    const positions = spansByToken.get(token)
    if (positions && positions.length > 0) positionLists.push(positions)
  }
  if (positionLists.length < 2) return false
  for (let i = 0; i < positionLists.length; i++) {
    for (let j = i + 1; j < positionLists.length; j++) {
      for (const posA of positionLists[i]) {
        for (const posB of positionLists[j]) {
          if (Math.abs(posA - posB) <= PROXIMITY_WINDOW_CHARS) return true
        }
      }
    }
  }
  return false
}

function isFuzzyCandidate(term: string): boolean {
  return term.length >= FUZZY_MIN_TOKEN_LENGTH && ASCII_ALNUM_PATTERN.test(term)
}

function resolveMatchingTerm(
  queryTerm: QueryTermEntry,
  vocab: Set<string>,
  rawToStem: Map<string, string>,
  fuzzyCache: Map<string, string | null>
): { matchedToken: string; weight: number } | undefined {
  if (vocab.has(queryTerm.stem)) return { matchedToken: queryTerm.stem, weight: 1 }
  if (!isFuzzyCandidate(queryTerm.stem) && !isFuzzyCandidate(queryTerm.raw)) return undefined
  let cached = fuzzyCache.get(queryTerm.stem)
  if (cached === undefined) {
    cached = null
    if (isFuzzyCandidate(queryTerm.stem)) {
      for (const candidate of vocab) {
        if (!isFuzzyCandidate(candidate)) continue
        if (damerauLevenshteinAtMostOne(queryTerm.stem, candidate)) {
          cached = candidate
          break
        }
      }
    }
    if (cached === null && isFuzzyCandidate(queryTerm.raw)) {
      for (const [rawCandidate, stemCandidate] of rawToStem.entries()) {
        if (!isFuzzyCandidate(rawCandidate)) continue
        if (damerauLevenshteinAtMostOne(queryTerm.raw, rawCandidate)) {
          cached = stemCandidate
          break
        }
      }
    }
    fuzzyCache.set(queryTerm.stem, cached)
  }
  if (cached === null) return undefined
  return { matchedToken: cached, weight: FUZZY_MATCH_WEIGHT }
}

/**
 * Precomputes tokenized document vectors, negative-trigger splits, proximity spans,
 * and corpus-wide document frequencies once so repeated queries run in O(queryTerms * docs)
 * without re-normalizing or re-tokenizing descriptions.
 */
function createHybridBm25Index<T>(docs: readonly HybridBm25Document<T>[]): PreparedBm25Index<T> {
  if (docs.length === 0) {
    return {
      size: 0,
      docs,
      search(query: string): HybridBm25Result<T> {
        const trimmed = normalizeText(query).trim()
        const terms = trimmed ? tokenizeQuery(trimmed) : []
        return {
          ranked: [],
          abstained: trimmed.length > 0,
          corpusMissing: trimmed.length > 0,
          unmatchedTerms: terms,
          disambiguationHints: []
        }
      }
    }
  }

  const prepared = docs.map((doc, index) => prepareDocument(doc, index))
  const n = prepared.length

  const dfName = new Map<string, number>()
  const dfId = new Map<string, number>()
  const dfPos = new Map<string, number>()
  const dfNeg = new Map<string, number>()
  let totalNameLen = 0
  let totalIdLen = 0
  let totalPosLen = 0
  let totalNegLen = 0

  for (const p of prepared) {
    totalNameLen += p.nameLen
    totalIdLen += p.idLen
    totalPosLen += p.posLen
    totalNegLen += p.negLen
    for (const token of p.nameCounts.keys()) dfName.set(token, (dfName.get(token) ?? 0) + 1)
    for (const token of p.idCounts.keys()) dfId.set(token, (dfId.get(token) ?? 0) + 1)
    for (const token of p.posCounts.keys()) dfPos.set(token, (dfPos.get(token) ?? 0) + 1)
    for (const token of p.negOnlyCounts.keys()) dfNeg.set(token, (dfNeg.get(token) ?? 0) + 1)
  }

  const avgNameLen = totalNameLen / n
  const avgIdLen = totalIdLen / n
  const avgPosLen = totalPosLen / n
  const avgNegLen = totalNegLen / n

  return {
    size: n,
    docs,
    search(query: string, options: HybridBm25Options = {}): HybridBm25Result<T> {
      const trimmed = normalizeText(query).trim()
      const lambda = options.lambda ?? DEFAULT_NEGATIVE_PENALTY_LAMBDA
      const k1 = options.k1 ?? DEFAULT_BM25_K1
      const b = options.b ?? DEFAULT_BM25_B
      const minScore = options.minScore ?? DEFAULT_MIN_SCORE
      const matchPolicy = options.matchPolicy ?? 'all-preferred'
      const nameWeight = options.nameWeight ?? 3.0
      const identifierWeight = options.identifierWeight ?? 2.0
      const positiveWeight = options.positiveWeight ?? 1.0

      if (!trimmed) {
        return {
          ranked: docs.map((doc) => ({
            item: doc.item,
            id: doc.id,
            score: 0,
            positiveScore: 0,
            negativePenalty: 0,
            exactMatch: false,
            proximityBoosted: false,
            matchedTerms: [],
            matchedFields: [],
            siblingHints: []
          })),
          abstained: false,
          corpusMissing: false,
          unmatchedTerms: [],
          disambiguationHints: []
        }
      }

      const lowerQuery = trimmed.toLowerCase()
      const singleTokenIdentifier = !/\s/.test(lowerQuery)
      const dollarMentionMatch = /\$([a-z0-9][a-z0-9._-]{0,63})/i.exec(lowerQuery)
      const mentionedName = dollarMentionMatch?.[1]
      const queryEntries = tokenizeQueryEntries(trimmed)
      const queryTerms = queryEntries.map((entry) => entry.stem)

      const matchedCorpusTerms = new Set<string>()
      const disambiguationHintSet = new Set<string>()

      type ScoredCandidate = {
        readonly hit: HybridBm25Hit<T>
        readonly index: number
        readonly matchedAllTerms: boolean
      }

      const candidates: ScoredCandidate[] = []

      for (const p of prepared) {
        const fuzzyPosCache = new Map<string, string | null>()
        const fuzzyNegCache = new Map<string, string | null>()
        const exactMatch =
          p.lowerName === lowerQuery ||
          p.lowerId === lowerQuery ||
          (mentionedName !== undefined && p.lowerName === mentionedName)
        const prefixMatch =
          !exactMatch &&
          singleTokenIdentifier &&
          lowerQuery.length >= 3 &&
          (p.lowerName.startsWith(lowerQuery) || p.lowerId.endsWith(`:${lowerQuery}`))

        let positiveScore = 0
        let negativePenalty = 0
        const matchedQueryTerms: string[] = []
        const matchedPosTokens: string[] = []
        const matchedFields = new Set<string>()
        let matchedNegativeTerm = false

        for (const qEntry of queryEntries) {
          const qTerm = qEntry.stem
          const posHit = resolveMatchingTerm(
            qEntry,
            p.positiveVocab,
            p.positiveRawToStem,
            fuzzyPosCache
          )
          if (posHit) {
            matchedCorpusTerms.add(qTerm)
            matchedQueryTerms.push(qTerm)
            matchedPosTokens.push(posHit.matchedToken)

            const nameTf = p.nameCounts.get(posHit.matchedToken) ?? 0
            if (nameTf > 0) {
              matchedFields.add('name')
              positiveScore +=
                nameWeight *
                posHit.weight *
                bm25TermScore(
                  nameTf,
                  p.nameLen,
                  avgNameLen,
                  dfName.get(posHit.matchedToken) ?? 1,
                  n,
                  k1,
                  b
                )
            }
            const idTf = p.idCounts.get(posHit.matchedToken) ?? 0
            if (idTf > 0) {
              matchedFields.add('identifiers')
              positiveScore +=
                identifierWeight *
                posHit.weight *
                bm25TermScore(idTf, p.idLen, avgIdLen, dfId.get(posHit.matchedToken) ?? 1, n, k1, b)
            }
            const posTf = p.posCounts.get(posHit.matchedToken) ?? 0
            if (posTf > 0) {
              matchedFields.add('description')
              positiveScore +=
                positiveWeight *
                posHit.weight *
                bm25TermScore(
                  posTf,
                  p.posLen,
                  avgPosLen,
                  dfPos.get(posHit.matchedToken) ?? 1,
                  n,
                  k1,
                  b
                )
            }
            continue
          }

          const negHit = resolveMatchingTerm(
            qEntry,
            p.negOnlyVocab,
            p.negOnlyRawToStem,
            fuzzyNegCache
          )
          if (negHit) {
            matchedNegativeTerm = true
            const negTf = p.negOnlyCounts.get(negHit.matchedToken) ?? 0
            negativePenalty +=
              negHit.weight *
              bm25TermScore(
                negTf,
                p.negLen,
                avgNegLen,
                dfNeg.get(negHit.matchedToken) ?? 1,
                n,
                k1,
                b
              )
          }
        }

        if (matchedNegativeTerm) {
          for (const hint of p.siblingHints) disambiguationHintSet.add(hint)
        }

        if (exactMatch) {
          matchedFields.add('exact')
          for (const qTerm of queryTerms) matchedCorpusTerms.add(qTerm)
        } else if (prefixMatch) {
          matchedFields.add('prefix')
          for (const qTerm of queryTerms) matchedCorpusTerms.add(qTerm)
        }

        const proximityBoosted = hasProximityCooccurrence(matchedPosTokens, p.positiveSpans)
        const exactIdBoost = exactMatch ? 12 : prefixMatch ? 4 : 0
        const rawPositive =
          positiveScore * (proximityBoosted ? PROXIMITY_BOOST_MULTIPLIER : 1) + exactIdBoost
        if (rawPositive <= 0) continue

        const netScore = rawPositive - lambda * negativePenalty
        if (netScore <= 0) continue

        const matchedAllTerms =
          exactMatch ||
          prefixMatch ||
          (queryTerms.length > 0 && matchedQueryTerms.length >= queryTerms.length)

        candidates.push({
          index: p.index,
          matchedAllTerms,
          hit: {
            item: p.doc.item,
            id: p.doc.id,
            score: netScore,
            positiveScore: rawPositive,
            negativePenalty: lambda * negativePenalty,
            exactMatch,
            proximityBoosted,
            matchedTerms: exactMatch || prefixMatch ? [...queryTerms] : matchedQueryTerms,
            matchedFields: [...matchedFields],
            siblingHints: p.siblingHints
          }
        })
      }

      let selected = candidates
      if (matchPolicy === 'all') {
        selected = candidates.filter((candidate) => candidate.matchedAllTerms)
      } else if (matchPolicy === 'all-preferred' && queryTerms.length > 1) {
        const fullMatches = candidates.filter((candidate) => candidate.matchedAllTerms)
        if (fullMatches.length > 0) selected = fullMatches
      }

      selected.sort((left, right) => {
        if (left.hit.exactMatch !== right.hit.exactMatch) return left.hit.exactMatch ? -1 : 1
        if (Math.abs(right.hit.score - left.hit.score) > 1e-9)
          return right.hit.score - left.hit.score
        return left.index - right.index
      })

      const ranked = selected.map((candidate) => candidate.hit)
      const unmatchedTerms = queryTerms.filter((term) => !matchedCorpusTerms.has(term))
      const corpusMissing =
        queryTerms.length > 0 && matchedCorpusTerms.size === 0 && ranked.length === 0
      const topScore = ranked[0]?.score ?? 0
      const abstained = ranked.length === 0 || topScore < minScore

      return {
        ranked: abstained && topScore < minScore ? [] : ranked,
        abstained,
        corpusMissing,
        unmatchedTerms,
        disambiguationHints: [...disambiguationHintSet]
      }
    }
  }
}

/**
 * Ranks documents with multilingual Hybrid BM25, negative-trigger suppression,
 * 40-char proximity boost, 1-edit typo tolerance, and evidence-first abstention.
 */
function searchHybridBm25<T>(
  docs: readonly HybridBm25Document<T>[],
  query: string,
  options: HybridBm25Options = {}
): HybridBm25Result<T> {
  return createHybridBm25Index(docs).search(query, options)
}

export {
  DEFAULT_NEGATIVE_PENALTY_LAMBDA,
  PROXIMITY_BOOST_MULTIPLIER,
  PROXIMITY_WINDOW_CHARS,
  TECH_TWO_CHAR_ALLOWLIST,
  createHybridBm25Index,
  damerauLevenshteinAtMostOne,
  searchHybridBm25,
  splitNegativeClauses,
  stemEnglishToken,
  tokenizeDocument,
  tokenizeQuery
}
export type {
  HybridBm25Document,
  HybridBm25Hit,
  HybridBm25Options,
  HybridBm25Result,
  NegativeClauseSplit,
  PreparedBm25Index
}
