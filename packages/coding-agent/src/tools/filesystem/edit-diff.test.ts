import { describe, expect, it } from 'vitest'

import {
  applyEditHunks,
  detectLineEnding,
  findEditMatches,
  generateWindowedDiff,
  normalizeForFuzzyMatch,
  splitBom
} from './edit-diff'

describe('edit-diff utilities', () => {
  it('user splits BOM and detects line endings when reading files, then original formatting metadata is preserved', () => {
    expect(splitBom('\uFEFFhello')).toEqual({ bom: '\uFEFF', content: 'hello' })
    expect(splitBom('hello')).toEqual({ bom: '', content: 'hello' })
    expect(detectLineEnding('a\r\nb\r\n')).toBe('\r\n')
    expect(detectLineEnding('a\nb\n')).toBe('\n')
    expect(detectLineEnding('single line')).toBe('\n')
  })

  it('user normalizes fuzzy match text when typographic punctuation exists, then ASCII equivalents are produced', () => {
    const input = 'say \u201Chello\u201D \u2014 \u2018world\u2019\u00A0  \nsecond\u2013line\t '
    expect(normalizeForFuzzyMatch(input)).toBe('say "hello" - \'world\'\nsecond-line')
  })

  it('user searches for an exact edit target when exact text exists, then fuzzy fallback does not run', () => {
    const source = 'const a = "exact"\nconst b = \u201Cexact\u201D'
    const match = findEditMatches(source, '"exact"')
    expect(match.mode).toBe('exact')
    expect(match.spans).toEqual([{ start: 10, end: 17 }])
  })

  it('user searches with ASCII quotes or dashes when the file uses Unicode variants, then fuzzy matching maps exact spans', () => {
    const source = [
      'const untouched = \u201Ckeep\u201D',
      'const greeting = \u201Chello \u2014 world\u201D   ',
      'const tail = \u2018stay\u2019'
    ].join('\n')

    const match = findEditMatches(source, 'const greeting = "hello - world"')
    expect(match.mode).toBe('fuzzy')
    expect(match.spans).toHaveLength(1)

    const [{ start, end }] = match.spans
    const replaced = `${source.slice(0, start)}const greeting = "updated"${source.slice(end)}`
    expect(replaced).toBe(
      [
        'const untouched = \u201Ckeep\u201D',
        'const greeting = "updated"   ',
        'const tail = \u2018stay\u2019'
      ].join('\n')
    )
  })

  it('user fuzzy-matches a single line with trailing whitespace when target omits spaces, then trailing whitespace is preserved', () => {
    const source = 'const msg = \u201Chello\u201D   \nconst next = 1'

    const withoutTrailing = findEditMatches(source, 'const msg = "hello"')
    expect(withoutTrailing.mode).toBe('fuzzy')
    expect(withoutTrailing.spans).toHaveLength(1)
    const [spanKeep] = withoutTrailing.spans
    expect(`${source.slice(0, spanKeep.start)}const msg = "bye"${source.slice(spanKeep.end)}`).toBe(
      'const msg = "bye"   \nconst next = 1'
    )

    const withTrailing = findEditMatches(source, 'const msg = "hello" ')
    expect(withTrailing.mode).toBe('fuzzy')
    expect(withTrailing.spans).toHaveLength(1)
    const [spanConsume] = withTrailing.spans
    expect(
      `${source.slice(0, spanConsume.start)}const msg = "bye"${source.slice(spanConsume.end)}`
    ).toBe('const msg = "bye"\nconst next = 1')
  })

  it('user searches for an ambiguous fuzzy pattern when multiple normalized matches exist, then all spans are reported', () => {
    const source = 'item \u201Cone\u201D\nitem \u201Cone\u201D\n'
    const match = findEditMatches(source, 'item "one"')
    expect(match.mode).toBe('fuzzy')
    expect(match.spans).toHaveLength(2)

    const whitespaceOnly = findEditMatches('   \n   ', '  ')
    expect(whitespaceOnly.mode).toBe('exact')
    const missingWhitespace = findEditMatches('text', '   ')
    expect(missingWhitespace.spans).toEqual([])
  })

  it('user generates a windowed diff when editing a large file, then compact unified hunks reflect exact lines', () => {
    const beforeLines = Array.from({ length: 5_000 }, (_, index) => `line ${index + 1}`)
    const afterLines = [...beforeLines]
    afterLines[9] = 'line 10 updated'
    afterLines[4_990] = 'line 4991 updated'

    const result = generateWindowedDiff(beforeLines.join('\n'), afterLines.join('\n'), 2)
    expect(result.firstChangedLine).toBe(10)
    expect(result.addedLines).toBe(2)
    expect(result.removedLines).toBe(2)
    expect(result.diff).toContain('@@ -8,5 +8,5 @@')
    expect(result.diff).toContain('- line 10')
    expect(result.diff).toContain('+ line 10 updated')
    expect(result.diff).toContain('@@ -4989,5 +4989,5 @@')
    expect(result.diff).toContain('- line 4991')
    expect(result.diff).toContain('+ line 4991 updated')
    expect(result.diff.split('\n').length).toBeLessThan(20)

    const identical = generateWindowedDiff('same\nlines', 'same\nlines')
    expect(identical).toEqual({ diff: '', firstChangedLine: 0, addedLines: 0, removedLines: 0 })
  })

  it('user applies multiple hunks anchored to original source when replacements swap or appear out of order, then positions never drift', () => {
    const source = ['const first = "alpha"', 'const second = "beta"', 'const third = "gamma"'].join(
      '\n'
    )

    // Hunk 0 introduces text matching hunk 1 and targets a later line than hunk 1;
    // original-file anchoring prevents both drift and false ambiguity.
    const applied = applyEditHunks(source, [
      { old_string: 'const third = "gamma"', new_string: 'const third = "alpha"' },
      { old_string: 'const first = "alpha"', new_string: 'const first = "beta"' },
      { old_string: 'const second = "beta"', new_string: 'const second = "gamma"' }
    ])

    expect(applied.matchMode).toBe('exact')
    expect(applied.totalReplacements).toBe(3)
    expect(applied.nextLf).toBe(
      ['const first = "beta"', 'const second = "gamma"', 'const third = "alpha"'].join('\n')
    )

    // Adjacent touching spans without overlap are accepted cleanly.
    const touching = applyEditHunks('foobar', [
      { old_string: 'foo', new_string: 'FOO' },
      { old_string: 'bar', new_string: 'BAR' }
    ])
    expect(touching.nextLf).toBe('FOOBAR')
  })

  it('user submits overlapping or nested multi-hunk edits when patching a file, then applyEditHunks rejects them with hunk diagnostics', () => {
    const source = ['line one', 'const value = alpha + beta', 'line three'].join('\n')

    expect(() =>
      applyEditHunks(source, [
        { old_string: 'const value = alpha + beta', new_string: 'const value = 1' },
        { old_string: 'alpha + beta', new_string: '2' }
      ])
    ).toThrow(/Edit\[0\] and Edit\[1\].*overlapping or nested spans near line 2/)

    expect(() =>
      applyEditHunks(source, [
        { old_string: 'value = alpha', new_string: 'x = 1' },
        { old_string: 'alpha + beta', new_string: 'y + z' }
      ])
    ).toThrow(/Edit\[0\] and Edit\[1\].*overlapping or nested spans near line 2/)
  })
})
