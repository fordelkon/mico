import { describe, expect, it } from 'vitest'

import {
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
} from './text-primitives'

describe('search text primitives', () => {
  it('user normalizes identifiers and fullwidth text when splitting camelCase, then NFKC and acronym boundaries match', () => {
    expect(BM25_K1).toBe(1.2)
    expect(BM25_B).toBe(0.75)
    expect(PROXIMITY_WINDOW_CHARS).toBe(40)
    expect(PROXIMITY_BOOST_MULTIPLIER).toBe(1.25)
    expect(FUZZY_MIN_TOKEN_LENGTH).toBe(5)

    expect(ASCII_ALPHA_PATTERN.test('abc')).toBe(true)
    expect(ASCII_ALPHA_PATTERN.test('abc1')).toBe(false)
    expect(ASCII_ALNUM_PATTERN.test('k8s2')).toBe(true)
    expect(ASCII_ALNUM_PATTERN.test('k8s_2')).toBe(false)

    expect(normalizeNfkc('ＨＴＴＰServer')).toBe('HTTPServer')
    expect(splitCamelAndCaseText('HTTPServer')).toBe('http server')
    expect(splitCamelAndCaseText('MCPClient')).toBe('mcp client')
    expect(splitCamelAndCaseText('v2ConfigLoader')).toBe('v2 config loader')
    expect(splitCamelAndCaseText('ＨＴＴＰServer 数据库')).toBe('http server 数据库')

    expect(splitCamelAndCaseSegments('getHTTPResponse_v2-beta.json')).toEqual([
      'get',
      'HTTP',
      'Response',
      'v2',
      'beta',
      'json'
    ])
    expect(splitCamelAndCaseSegments('deployK8sCluster')).toEqual(['deploy', 'K8s', 'Cluster'])
    expect(splitCamelAndCaseSegments('___---...')).toEqual([])
  })

  it('user extracts Han runs and bigrams when tokenizing CJK text, then spans track exact UTF-16 offsets', () => {
    // Verify extractHanRuns resets regex state even if HAN_RUN_PATTERN.lastIndex was modified externally.
    HAN_RUN_PATTERN.lastIndex = 5
    expect(extractHanRuns('check 数据库迁移 and 索引优化!')).toEqual(['数据库迁移', '索引优化'])
    expect(extractHanRuns('ascii only 123')).toEqual([])

    expect(HAN_BIGRAM_PATTERN.test('数据')).toBe(true)
    expect(HAN_BIGRAM_PATTERN.test('数')).toBe(false)
    expect(HAN_BIGRAM_PATTERN.test('数据库')).toBe(false)
    expect(HAN_BIGRAM_PATTERN.test('ab')).toBe(false)

    expect(extractHanBigramSpans('', 10)).toEqual([])
    expect(extractHanBigramSpans('库', 4)).toEqual([{ token: '库', raw: '库', start: 4, end: 5 }])
    expect(extractHanBigramSpans('数据库迁', 10)).toEqual([
      { token: '数据', raw: '数据', start: 10, end: 12 },
      { token: '据库', raw: '据库', start: 11, end: 13 },
      { token: '库迁', raw: '库迁', start: 12, end: 14 }
    ])
    // Surrogate-pair CJK Extension B character (U+20000, UTF-16 length 2).
    const extB = '\u{20000}'
    expect(extractHanBigramSpans(`${extB}测`, 2)).toEqual([
      { token: `${extB}测`, raw: `${extB}测`, start: 2, end: 5 }
    ])
  })

  it('user compares terms with single-edit typos when checking fuzzy matches, then Damerau-Levenshtein accepts at most one edit', () => {
    expect(damerauLevenshteinAtMostOne('cache', 'cache')).toBe(true)
    expect(damerauLevenshteinAtMostOne('', '')).toBe(true)
    expect(damerauLevenshteinAtMostOne('a', '')).toBe(true)
    // Substitution
    expect(damerauLevenshteinAtMostOne('migration', 'migrotion')).toBe(true)
    // Insertion / deletion
    expect(damerauLevenshteinAtMostOne('database', 'databse')).toBe(true)
    expect(damerauLevenshteinAtMostOne('invoice', 'invoicex')).toBe(true)
    // Adjacent transposition
    expect(damerauLevenshteinAtMostOne('migration', 'migartion')).toBe(true)
    expect(damerauLevenshteinAtMostOne('ab', 'ba')).toBe(true)

    // Distance >= 2 rejected
    expect(damerauLevenshteinAtMostOne('abcd', 'badc')).toBe(false)
    expect(damerauLevenshteinAtMostOne('migration', 'migariton')).toBe(false)
    expect(damerauLevenshteinAtMostOne('invoice', 'invoicexy')).toBe(false)
    expect(damerauLevenshteinAtMostOne('abc', 'cba')).toBe(false)
    expect(damerauLevenshteinAtMostOne('abc', 'axby')).toBe(false)
  })

  it('user scores term frequencies with BM25 primitives when ranking fields, then IDF and length normalization match formula', () => {
    const rareIdf = bm25Idf(100, 1)
    const commonIdf = bm25Idf(100, 50)
    expect(rareIdf).toBeGreaterThan(commonIdf)
    expect(rareIdf).toBeCloseTo(Math.log(1 + (100 - 1 + 0.5) / (1 + 0.5)), 12)

    // Higher TF yields strictly higher score with sublinear saturation.
    const tf1 = bm25TfNorm(1, 10, 10)
    const tf2 = bm25TfNorm(2, 10, 10)
    const tf4 = bm25TfNorm(4, 10, 10)
    expect(tf2).toBeGreaterThan(tf1)
    expect(tf4 - tf2).toBeLessThan(tf2 - tf1)

    // Shorter field outscores longer field at identical TF.
    expect(bm25TfNorm(1, 4, 10)).toBeGreaterThan(bm25TfNorm(1, 20, 10))
    // avgFieldLength < 1 clamps to 1 without dividing by zero.
    expect(bm25TfNorm(1, 2, 0)).toBeCloseTo(bm25TfNorm(1, 2, 1), 12)

    expect(bm25TermScore(0, 10, 10, 1, 100)).toBe(0)
    expect(bm25TermScore(-2, 10, 10, 1, 100)).toBe(0)
    expect(bm25TermScore(3, 8, 12, 5, 50, 1.5, 0.5)).toBeCloseTo(
      bm25Idf(50, 5) * bm25TfNorm(3, 8, 12, 1.5, 0.5),
      12
    )
  })

  it('user checks term positions across groups when testing proximity, then sweep-line requires two distinct groups within window', () => {
    expect(hasProximityCooccurrence([])).toBe(false)
    expect(hasProximityCooccurrence([[5, 10, 12]])).toBe(false)
    expect(hasProximityCooccurrence([[5, 10], []])).toBe(false)

    // Exact 40-char boundary passes; 41 chars fails.
    expect(hasProximityCooccurrence([[10], [50]])).toBe(true)
    expect(hasProximityCooccurrence([[10], [51]])).toBe(false)
    // Distance 0 across distinct groups passes.
    expect(hasProximityCooccurrence([[25], [25]])).toBe(true)

    // Unsorted positions and 3 groups where only groups 1 and 2 co-occur.
    expect(
      hasProximityCooccurrence([
        [500, 10],
        [300, 120],
        [145, 900]
      ])
    ).toBe(true)

    // Custom window size and generic Iterable (Map.values()).
    const offsetsByTerm = new Map<string, readonly number[]>([
      ['alpha', [100, 400]],
      ['beta', [115, 600]]
    ])
    expect(hasProximityCooccurrence(offsetsByTerm.values(), 15)).toBe(true)
    expect(hasProximityCooccurrence(offsetsByTerm.values(), 14)).toBe(false)
  })
})
