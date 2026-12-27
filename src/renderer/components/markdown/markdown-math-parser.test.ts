import katex from 'katex'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createMarkdownMathParserCache,
  decodeMarkdownMath,
  loadMarkdownMathRenderer,
  prepareMarkdownMath,
  renderMarkdownMath
} from './markdown-math-parser'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('renderMarkdownMath', () => {
  it('user repeats formulas when the cache fills, then recent renders are reused and stale ones are recomputed', async () => {
    await loadMarkdownMathRenderer()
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

  it('user streams trailing unclosed display math when tokens arrive, then draft math is protected until closed', () => {
    const cache = createMarkdownMathParserCache()
    const dollarSource = 'Intro\n\n$$a_1 + b_2 * c_3'
    const streamingDollar = prepareMarkdownMath(dollarSource, cache, { isStreaming: true })
    const dollarMatches = Array.from(streamingDollar.matchAll(/\[([^\]]+)\]\(#mico-math\)/g))
    expect(dollarMatches.map((match) => decodeMarkdownMath(match[1]))).toEqual([
      { display: true, draft: true, formula: '$$a_1 + b_2 * c_3' }
    ])

    // Transitioning out of streaming invalidates the cache even when source text is unchanged.
    expect(prepareMarkdownMath(dollarSource, cache, { isStreaming: false })).toBe(dollarSource)

    const bracketSource = 'Intro\n\n\\[\\sum_{i=1}^n x_i * y_i'
    const streamingBracket = prepareMarkdownMath(bracketSource, cache, { isStreaming: true })
    const bracketMatches = Array.from(streamingBracket.matchAll(/\[([^\]]+)\]\(#mico-math\)/g))
    expect(bracketMatches.map((match) => decodeMarkdownMath(match[1]))).toEqual([
      { display: true, draft: true, formula: '\\[\\sum_{i=1}^n x_i * y_i' }
    ])
  })

  it('user streams plain and multi-paragraph math text when chunks append, then fast-path and incremental prefix caching match full scans', () => {
    const cache = createMarkdownMathParserCache()
    const plain = 'No formulas or backslashes here.'
    expect(prepareMarkdownMath(plain, cache, { isStreaming: true })).toBe(plain)

    const chunks = [
      'First paragraph with $a^2 + b^2$.\n\nSecond paragraph ',
      'with $$E = mc^2',
      '$$\n\nThird paragraph with \\(x_1 + x_2\\).'
    ]
    let accumulated = ''
    for (const chunk of chunks) {
      accumulated += chunk
      const incremental = prepareMarkdownMath(accumulated, cache, { isStreaming: true })
      const fresh = prepareMarkdownMath(accumulated, createMarkdownMathParserCache(), {
        isStreaming: true
      })
      expect(incremental).toBe(fresh)
    }

    const settledIncremental = prepareMarkdownMath(accumulated, cache, { isStreaming: false })
    const settledFresh = prepareMarkdownMath(accumulated, createMarkdownMathParserCache(), {
      isStreaming: false
    })
    expect(settledIncremental).toBe(settledFresh)
  })
})
