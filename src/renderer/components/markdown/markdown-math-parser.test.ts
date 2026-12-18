import katex from 'katex'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createMarkdownMathParserCache,
  decodeMarkdownMath,
  prepareMarkdownMath,
  renderMarkdownMath
} from './markdown-math-parser'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('renderMarkdownMath', () => {
  it('user repeats formulas when the cache fills, then recent renders are reused and stale ones are recomputed', () => {
    // Observe calls to the real renderer: equal HTML alone cannot prove work was avoided.
    const renderToString = vi.spyOn(katex, 'renderToString')

    for (let index = 0; index < 129; index += 1) {
      renderMarkdownMath(`x_{bounded-cache-${index}}`, false)
    }

    renderToString.mockClear()
    renderMarkdownMath('x_{bounded-cache-128}', false)
    expect(renderToString).not.toHaveBeenCalled()

    // One more formula overflows the cache and drops the least recent one (bounded-cache-1).
    renderMarkdownMath('x_{bounded-cache-129}', false)
    renderToString.mockClear()

    renderMarkdownMath('x_{bounded-cache-1}', false)

    expect(renderToString).toHaveBeenCalledTimes(1)

    renderMarkdownMath('x_{bounded-cache-128}', false)

    // The recent formula was still cached, so no re-render was added for it.
    expect(renderToString).toHaveBeenCalledTimes(1)
  })
})

describe('prepareMarkdownMath', () => {
  it('user writes formulas alongside fenced code when preparing markdown math, then only formulas outside code are encoded', () => {
    const cache = createMarkdownMathParserCache()
    const source = [
      'Inline $x^2 + 1$ costs $5 and uses `\\(raw\\)`.',
      '```tex',
      '$$not_math$$',
      '\\begin{align}a&=b\\end{align}',
      '```',
      '\\(a + b\\) and \\[c + d\\] and $$e + f$$',
      '\\begin{equation}',
      'E = mc^2',
      '\\end{equation}'
    ].join('\n')

    const prepared = prepareMarkdownMath(source, cache)

    expect(prepared).toContain('costs $5')
    expect(prepared).toContain('`\\(raw\\)`')
    expect(prepared).toContain('$$not_math$$')
    expect(prepared).toContain('\\begin{align}a&=b\\end{align}')

    const encodedMatches = Array.from(prepared.matchAll(/\[([^\]]+)\]\(#mico-math\)/g))
    const decoded = encodedMatches.map((match) => decodeMarkdownMath(match[1]))
    expect(decoded).toEqual([
      { display: false, formula: 'x^2 + 1' },
      { display: false, formula: 'a + b' },
      { display: true, formula: 'c + d' },
      { display: true, formula: 'e + f' },
      { display: true, formula: '\\begin{equation}\nE = mc^2\n\\end{equation}' }
    ])
    // Repeating identical source returns the cached string reference.
    expect(prepareMarkdownMath(source, cache)).toBe(prepared)
  })
})
