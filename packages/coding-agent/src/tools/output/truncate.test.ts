import { describe, expect, it } from 'vitest'

import { truncateHeadTail, truncateLine } from './truncate'

describe('truncate utilities', () => {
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

    const untouched = truncateHeadTail('short\ntext', 128)
    expect(untouched).toEqual({
      content: 'short\ntext',
      truncated: false,
      truncatedBy: null,
      totalLines: 2,
      totalBytes: 10,
      outputLines: 2,
      outputBytes: 10
    })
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
})
