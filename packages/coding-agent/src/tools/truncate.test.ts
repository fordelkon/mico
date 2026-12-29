import { describe, expect, it } from 'vitest'

import {
  sliceUtf8End,
  sliceUtf8Start,
  truncateHead,
  truncateHeadTail,
  truncateLine,
  truncateTail
} from './truncate'

describe('truncate utilities', () => {
  it('user truncates head when lines or bytes exceed limits, then boundaries stay intact', () => {
    const text = 'line-1\nline-2\nline-3\nline-4'
    const byLines = truncateHead(text, { maxLines: 2, maxBytes: 1_024 })
    expect(byLines).toEqual({
      content: 'line-1\nline-2',
      truncated: true,
      truncatedBy: 'lines',
      totalLines: 4,
      totalBytes: Buffer.byteLength(text, 'utf8'),
      outputLines: 2,
      outputBytes: Buffer.byteLength('line-1\nline-2', 'utf8')
    })

    const byBytes = truncateHead(text, { maxLines: 10, maxBytes: 13 })
    expect(byBytes.content).toBe('line-1\nline-2')
    expect(byBytes.truncated).toBe(true)
    expect(byBytes.truncatedBy).toBe('bytes')
    expect(byBytes.outputLines).toBe(2)

    const untouched = truncateHead(text, { maxLines: 10, maxBytes: 1_024 })
    expect(untouched.truncated).toBe(false)
    expect(untouched.truncatedBy).toBeNull()
    expect(untouched.content).toBe(text)
  })

  it('user truncates head when the first line alone overflows bytes, then firstLineExceedsLimit is reported', () => {
    const result = truncateHead('abcdefghij\nsecond', { maxLines: 10, maxBytes: 5 })
    expect(result.content).toBe('')
    expect(result.truncated).toBe(true)
    expect(result.truncatedBy).toBe('bytes')
    expect(result.outputLines).toBe(0)
    expect(result.firstLineExceedsLimit).toBe(true)
  })

  it('user truncates tail when multi-byte lines overflow bytes, then trailing UTF-8 stays valid', () => {
    const multiLine = 'alpha\nbeta\ngamma\ndelta'
    const byLines = truncateTail(multiLine, { maxLines: 2, maxBytes: 1_024 })
    expect(byLines.content).toBe('gamma\ndelta')
    expect(byLines.truncated).toBe(true)
    expect(byLines.truncatedBy).toBe('lines')

    const emojiLine = '😀'.repeat(10)
    const partial = truncateTail(emojiLine, { maxLines: 5, maxBytes: 10 })
    expect(partial.truncated).toBe(true)
    expect(partial.truncatedBy).toBe('bytes')
    expect(partial.lastLinePartial).toBe(true)
    expect(partial.content).toBe('😀😀')
    expect(partial.outputBytes).toBe(8)
    expect(partial.content).not.toContain('\uFFFD')
  })

  it('user truncates head and tail when multi-byte output overflows, then both ends survive without corrupting UTF-8', () => {
    const payload = `head:${'汉😀'.repeat(200)}:tail`
    const result = truncateHeadTail(payload, 128, '\n[cut]\n')
    expect(result.truncated).toBe(true)
    expect(result.truncatedBy).toBe('bytes')
    expect(result.outputBytes).toBeLessThanOrEqual(128)
    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(128)
    expect(result.content.startsWith('head:')).toBe(true)
    expect(result.content.endsWith(':tail')).toBe(true)
    expect(result.content).toContain('\n[cut]\n')
    expect(result.content).not.toContain('\uFFFD')

    const tiny = truncateHeadTail('😀😀😀', 5, '\n[very-long-marker]\n')
    expect(tiny.outputBytes).toBeLessThanOrEqual(5)
    expect(tiny.content).toBe('😀')
    expect(tiny.content).not.toContain('\uFFFD')
  })

  it('user truncates a single line when surrogate pairs cross the boundary, then no broken surrogate is produced', () => {
    expect(truncateLine('short', 10)).toBe('short')
    expect(truncateLine('hello world', 8)).toBe('hello...')
    const emoji = '😀😀😀😀'
    const truncated = truncateLine(emoji, 6)
    expect(truncated.length).toBeLessThanOrEqual(6)
    expect(truncated).toBe('😀...')
    expect(truncated.isWellFormed()).toBe(true)
    expect(truncateLine('abcdef', 3)).toBe('abc')
  })

  it('user slices multi-byte text when byte budgets vary, then UTF-8 boundaries match Buffer', () => {
    const referenceStart = (text: string, maxBytes: number): string => {
      if (maxBytes <= 0 || text.length === 0) return ''
      const bytes = Buffer.from(text, 'utf8')
      if (bytes.length <= maxBytes) return text
      let end = maxBytes
      while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1
      return bytes.subarray(0, end).toString('utf8')
    }
    const referenceEnd = (text: string, maxBytes: number): string => {
      if (maxBytes <= 0 || text.length === 0) return ''
      const bytes = Buffer.from(text, 'utf8')
      if (bytes.length <= maxBytes) return text
      let start = bytes.length - maxBytes
      while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1
      return bytes.subarray(start).toString('utf8')
    }

    const sample = 'aé汉😀Ж€🚀z'
    const totalBytes = Buffer.byteLength(sample, 'utf8')
    for (let budget = -1; budget <= totalBytes + 4; budget += 1) {
      expect(sliceUtf8Start(sample, budget)).toBe(referenceStart(sample, budget))
      expect(sliceUtf8End(sample, budget)).toBe(referenceEnd(sample, budget))
    }
  })
})
