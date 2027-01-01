import { describe, expect, it } from 'vitest'
import {
  formatPreviewLine,
  sliceUtf16Safe,
  sliceUtf8End,
  sliceUtf8HeadTail,
  sliceUtf8Start,
  splitsSurrogatePair,
  truncateUtf8Prefix,
  utf8ByteLength
} from './text-truncation'

const encoder = new TextEncoder()

function referenceUtf8Bytes(text: string): number {
  return encoder.encode(text).byteLength
}

describe('text-truncation pure UTF-8/UTF-16 utilities', () => {
  it.each([
    ['empty string', ''],
    ['ASCII text', 'hello world 123!'],
    ['2-byte Latin/Greek', 'café résumé αβγ'],
    ['3-byte CJK', '你好世界，测试截断。'],
    ['4-byte emoji surrogate pairs', '😀🚀🎉👨‍👩‍👧'],
    ['mixed BMP and astral', 'aé中😀b'],
    ['lone high surrogate', 'a\uD800b'],
    ['lone low surrogate', 'a\uDC00b'],
    ['reversed surrogate pair', '\uDC00\uD800'],
    ['trailing lone high surrogate', 'abc\uD83D'],
    ['leading lone low surrogate', '\uDE00abc']
  ])(
    'user measures %s when computing UTF-8 length, then byte length matches TextEncoder',
    (_label, text) => {
      expect(utf8ByteLength(text)).toBe(referenceUtf8Bytes(text))
    }
  )

  it('user checks surrogate boundaries when slicing UTF-16, then valid pairs are never split', () => {
    const sample = 'a😀b'
    expect(splitsSurrogatePair(sample, 0)).toBe(false)
    expect(splitsSurrogatePair(sample, 1)).toBe(false)
    expect(splitsSurrogatePair(sample, 2)).toBe(true)
    expect(splitsSurrogatePair(sample, 3)).toBe(false)
    expect(splitsSurrogatePair(sample, 4)).toBe(false)
    expect(splitsSurrogatePair(sample, -1)).toBe(false)

    expect(sliceUtf16Safe(sample, 0)).toBe('')
    expect(sliceUtf16Safe(sample, -5)).toBe('')
    expect(sliceUtf16Safe(sample, Number.NaN)).toBe('')
    expect(sliceUtf16Safe(sample, 1)).toBe('a')
    expect(sliceUtf16Safe(sample, 2)).toBe('a')
    expect(sliceUtf16Safe(sample, 3)).toBe('a😀')
    expect(sliceUtf16Safe(sample, 10)).toBe(sample)
    expect(sliceUtf16Safe('😀', 1)).toBe('')
    expect(sliceUtf16Safe('\uD800a', 1)).toBe('\uD800')
  })

  it('user slices multi-byte prefixes and suffixes when bounding bytes, then outputs never exceed budget or split sequences', () => {
    const text = 'aé中😀b'
    // Byte widths: a(1), é(2), 中(3), 😀(4), b(1) => cumulative [1, 3, 6, 10, 11]
    expect(sliceUtf8Start(text, -1)).toBe('')
    expect(sliceUtf8Start(text, 0)).toBe('')
    expect(sliceUtf8Start(text, 1)).toBe('a')
    expect(sliceUtf8Start(text, 2)).toBe('a')
    expect(sliceUtf8Start(text, 3)).toBe('aé')
    expect(sliceUtf8Start(text, 5)).toBe('aé')
    expect(sliceUtf8Start(text, 6)).toBe('aé中')
    expect(sliceUtf8Start(text, 9)).toBe('aé中')
    expect(sliceUtf8Start(text, 10)).toBe('aé中😀')
    expect(sliceUtf8Start(text, 11)).toBe(text)
    expect(sliceUtf8Start(text, 100)).toBe(text)

    // Reverse cumulative: b(1), 😀(4->5), 中(3->8), é(2->10), a(1->11)
    expect(sliceUtf8End(text, -1)).toBe('')
    expect(sliceUtf8End(text, 0)).toBe('')
    expect(sliceUtf8End(text, 1)).toBe('b')
    expect(sliceUtf8End(text, 4)).toBe('b')
    expect(sliceUtf8End(text, 5)).toBe('😀b')
    expect(sliceUtf8End(text, 7)).toBe('😀b')
    expect(sliceUtf8End(text, 8)).toBe('中😀b')
    expect(sliceUtf8End(text, 10)).toBe('é中😀b')
    expect(sliceUtf8End(text, 11)).toBe(text)
    expect(sliceUtf8End(text, 100)).toBe(text)
  })

  it('user slices text with lone surrogates when bounding bytes, then lone code units account for 3 UTF-8 bytes', () => {
    const withLone = 'a\uD800b'
    expect(utf8ByteLength(withLone)).toBe(5)
    expect(sliceUtf8Start(withLone, 3)).toBe('a')
    expect(sliceUtf8Start(withLone, 4)).toBe('a\uD800')
    expect(sliceUtf8End(withLone, 3)).toBe('b')
    expect(sliceUtf8End(withLone, 4)).toBe('\uD800b')
  })

  it('user truncates a UTF-8 prefix when a marker is supplied, then total and output bytes stay accurate', () => {
    const text = '你好世界hello'
    const full = truncateUtf8Prefix(text, 64, '…')
    expect(full).toEqual({
      text,
      truncated: false,
      totalBytes: 17,
      outputBytes: 17
    })

    const capped = truncateUtf8Prefix(text, 10, '…')
    // '…' is 3 bytes => 7 bytes available => '你好' (6 bytes) + '…' (3 bytes) = 9 bytes
    expect(capped).toEqual({
      text: '你好…',
      truncated: true,
      totalBytes: 17,
      outputBytes: 9
    })
    expect(capped.outputBytes).toBeLessThanOrEqual(10)

    // Tight budget smaller than marker falls back to slicing text within budget.
    const tight = truncateUtf8Prefix('abcdef', 2, '[cut]')
    expect(tight).toEqual({
      text: 'ab',
      truncated: true,
      totalBytes: 6,
      outputBytes: 2
    })

    const zero = truncateUtf8Prefix('abcdef', 0, '...')
    expect(zero).toEqual({
      text: '',
      truncated: true,
      totalBytes: 6,
      outputBytes: 0
    })
  })

  it('user applies head-tail truncation when budgets vary, then ratio, surplus donation, and tight fallbacks work', () => {
    const text = 'HEAD-12345-MIDDLE-CONTENT-67890-TAIL'
    const untouched = sliceUtf8HeadTail(text, 100, { marker: '...' })
    expect(untouched).toEqual({ text, truncated: false })

    const zero = sliceUtf8HeadTail(text, 0, { marker: '...' })
    expect(zero).toEqual({ text: '', truncated: true })

    const balanced = sliceUtf8HeadTail(text, 15, { marker: '|...|', headRatio: 0.25 })
    // available = 10, headBudget = 2 ('HE'), tailBudget = 8 ('890-TAIL')
    expect(balanced).toEqual({ text: 'HE|...|890-TAIL', truncated: true })
    expect(utf8ByteLength(balanced.text)).toBeLessThanOrEqual(15)

    // Multi-byte head rounding donates unused byte to tail budget.
    const cjk = '你好世界甲乙丙丁'
    // 8 CJK chars = 24 bytes. maxBytes = 10, marker = '--' (2 bytes) => available = 8 bytes.
    // headRatio = 0.5 => headBudget = 4 => '你' (3 bytes), tailBudget = 5 => '丁' (3 bytes).
    const cjkCut = sliceUtf8HeadTail(cjk, 10, { marker: '--', headRatio: 0.5 })
    expect(cjkCut).toEqual({ text: '你--丁', truncated: true })
    expect(utf8ByteLength(cjkCut.text)).toBeLessThanOrEqual(10)

    // Tight budget <= markerBytes honors both fallback modes.
    const sliceText = sliceUtf8HeadTail('abcdef', 4, {
      marker: '[truncated]',
      tightBudgetFallback: 'slice-text'
    })
    expect(sliceText).toEqual({ text: 'abcd', truncated: true })

    const sliceMarker = sliceUtf8HeadTail('abcdef', 4, {
      marker: '[truncated]',
      tightBudgetFallback: 'slice-marker'
    })
    expect(sliceMarker).toEqual({ text: '[tru', truncated: true })
  })

  it('user formats single-line previews when bounds vary, then whitespace collapses and surrogates stay intact', () => {
    expect(formatPreviewLine('  hello \n\t  world  ', 20)).toBe('hello world')
    expect(formatPreviewLine('hello world', 11)).toBe('hello world')
    expect(formatPreviewLine('hello world', 10)).toBe('hello wor…')
    expect(formatPreviewLine('   \n\t  ', 10)).toBe('')
    expect(formatPreviewLine('hello', 0)).toBe('')
    expect(formatPreviewLine('hello', -3)).toBe('')
    expect(formatPreviewLine('hello', 0.5)).toBe('')
    expect(formatPreviewLine('hello', Number.NaN)).toBe('')
    expect(formatPreviewLine('a', 1)).toBe('a')
    expect(formatPreviewLine('ab', 1)).toBe('…')
    expect(formatPreviewLine('  hello \n world ', Number.POSITIVE_INFINITY)).toBe('hello world')

    // Surrogate pairs are never split when maxChars - 1 lands between high and low surrogates.
    const emojiText = 'a😀hello'
    expect(formatPreviewLine(emojiText, 2)).toBe('a…')
    expect(formatPreviewLine(emojiText, 3)).toBe('a…')
    expect(formatPreviewLine(emojiText, 4)).toBe('a😀…')
    expect(formatPreviewLine('😀hello', 2)).toBe('…')
  })
})
