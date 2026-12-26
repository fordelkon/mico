interface SourceSpan {
  readonly start: number
  readonly end: number
}

interface DecodedSafetyView {
  readonly text: string
  readonly spanStarts: Int32Array | null
  readonly spanEnds: Int32Array | null
  readonly hasDecodedTransforms: boolean
}

interface DecodedUnit {
  readonly value: string
  readonly nextIndex: number
}

const NON_ASCII_RE = /[\u0080-\uffff]/
const INVISIBLE_CONTROL_RE = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u
const PERCENT_HEX_RE = /%[0-9A-Fa-f]{2}/
const JSON_UNICODE_ESCAPE_RE = /\\u[0-9A-Fa-f]{4}/
// Triggers NFKD normalization only for characters that can obfuscate ASCII secret tokens
// (combining marks, superscripts/subscripts, letterlike/enclosed/math compatibility letters,
// Latin ligatures, and fullwidth ASCII token chars) while keeping benign ellipsis (U+2026),
// dashes, CJK punctuation (\u3000-\u303F, ，：；（）！？), Hangul, and kana on the fast path.
const NFKD_OBFUSCATION_RE =
  /[\u0300-\u036F\u00B2\u00B3\u00B9\u2070-\u209F\u2100-\u214F\u2460-\u24FF\uFB00-\uFB06\uFF0B\uFF0D-\uFF19\uFF1D\uFF20-\uFF3A\uFF3F\uFF41-\uFF5A\u{1D400}-\u{1D7FF}]/u

function isHexCharCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  )
}

function isInvisibleCodeUnit(code: number): boolean {
  return (
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    code === 0x2060 ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  )
}

function isIgnoredSafetyViewCodeUnit(code: number): boolean {
  return isInvisibleCodeUnit(code) || (code >= 0x0300 && code <= 0x036f)
}

function isNfkdObfuscationBmpCodeUnit(code: number): boolean {
  return (
    code === 0x00b2 ||
    code === 0x00b3 ||
    code === 0x00b9 ||
    (code >= 0x2070 && code <= 0x209f) ||
    (code >= 0x2100 && code <= 0x214f) ||
    (code >= 0x2460 && code <= 0x24ff) ||
    (code >= 0xfb00 && code <= 0xfb06) ||
    code === 0xff0b ||
    (code >= 0xff0d && code <= 0xff19) ||
    code === 0xff1d ||
    (code >= 0xff20 && code <= 0xff3a) ||
    code === 0xff3f ||
    (code >= 0xff41 && code <= 0xff5a)
  )
}

function needsDecodedSafetyView(text: string): boolean {
  if (PERCENT_HEX_RE.test(text) || JSON_UNICODE_ESCAPE_RE.test(text)) {
    return true
  }
  if (!NON_ASCII_RE.test(text)) {
    return false
  }
  return INVISIBLE_CONTROL_RE.test(text) || NFKD_OBFUSCATION_RE.test(text)
}

function parseHexByte(text: string, offset: number): number | null {
  if (offset + 2 > text.length) return null
  if (!isHexCharCode(text.charCodeAt(offset)) || !isHexCharCode(text.charCodeAt(offset + 1))) {
    return null
  }
  return Number.parseInt(text.slice(offset, offset + 2), 16)
}

function parseHex4(text: string, offset: number): number | null {
  if (offset + 4 > text.length) return null
  for (let i = 0; i < 4; i += 1) {
    if (!isHexCharCode(text.charCodeAt(offset + i))) return null
  }
  return Number.parseInt(text.slice(offset, offset + 4), 16)
}

function tryDecodePercentUnit(text: string, index: number): DecodedUnit | null {
  const firstByte = parseHexByte(text, index + 1)
  if (firstByte === null) return null
  if (firstByte < 0x80) {
    return { value: String.fromCharCode(firstByte), nextIndex: index + 3 }
  }
  let byteCount: number
  if ((firstByte & 0xe0) === 0xc0) byteCount = 2
  else if ((firstByte & 0xf0) === 0xe0) byteCount = 3
  else if ((firstByte & 0xf8) === 0xf0) byteCount = 4
  else return null

  const end = index + byteCount * 3
  if (end > text.length) return null
  for (let step = 1; step < byteCount; step += 1) {
    const pos = index + step * 3
    if (text.charCodeAt(pos) !== 0x25) return null
    const nextByte = parseHexByte(text, pos + 1)
    if (nextByte === null || (nextByte & 0xc0) !== 0x80) return null
  }
  try {
    return { value: decodeURIComponent(text.slice(index, end)), nextIndex: end }
  } catch {
    return null
  }
}

function tryDecodeJsonUnicodeEscape(text: string, index: number): DecodedUnit | null {
  if (text.charCodeAt(index) !== 0x5c || text.charCodeAt(index + 1) !== 0x75) return null
  const firstUnit = parseHex4(text, index + 2)
  if (firstUnit === null) return null
  if (firstUnit >= 0xd800 && firstUnit <= 0xdbff) {
    if (text.charCodeAt(index + 6) === 0x5c && text.charCodeAt(index + 7) === 0x75) {
      const lowUnit = parseHex4(text, index + 8)
      if (lowUnit !== null && lowUnit >= 0xdc00 && lowUnit <= 0xdfff) {
        return { value: String.fromCharCode(firstUnit, lowUnit), nextIndex: index + 12 }
      }
    }
  }
  return { value: String.fromCharCode(firstUnit), nextIndex: index + 6 }
}

/**
 * Produces a single-layer decoded view (URL percent-decode + JSON `\uXXXX` decode +
 * NFKD normalization + invisible/combining mark stripping) with compact typed-array
 * source-span back-mapping.
 */
function buildDecodedSafetyView(text: string): DecodedSafetyView {
  if (!needsDecodedSafetyView(text)) {
    return { text, spanStarts: null, spanEnds: null, hasDecodedTransforms: false }
  }

  const chunks: string[] = []
  let spanStarts = new Int32Array(Math.max(text.length, 16))
  let spanEnds = new Int32Array(spanStarts.length)
  let spanLength = 0
  let transformed = false
  let passthroughRunStart = -1
  let index = 0

  const appendSpan = (start: number, end: number): void => {
    if (spanLength >= spanStarts.length) {
      const nextCapacity = spanStarts.length * 2
      const nextStarts = new Int32Array(nextCapacity)
      const nextEnds = new Int32Array(nextCapacity)
      nextStarts.set(spanStarts)
      nextEnds.set(spanEnds)
      spanStarts = nextStarts
      spanEnds = nextEnds
    }
    spanStarts[spanLength] = start
    spanEnds[spanLength] = end
    spanLength += 1
  }

  const flushPassthroughRun = (runEnd: number): void => {
    if (passthroughRunStart !== -1) {
      chunks.push(text.slice(passthroughRunStart, runEnd))
      passthroughRunStart = -1
    }
  }

  const appendNormalized = (
    rawUnit: string,
    start: number,
    end: number,
    fromDecode: boolean
  ): void => {
    if (fromDecode) transformed = true
    if (rawUnit.length === 1 && rawUnit.charCodeAt(0) < 0x80) {
      chunks.push(rawUnit)
      appendSpan(start, end)
      return
    }
    const normalized = rawUnit.normalize('NFKD')
    if (normalized !== rawUnit) transformed = true
    let clean = ''
    for (let i = 0; i < normalized.length; i += 1) {
      const code = normalized.charCodeAt(i)
      if (isIgnoredSafetyViewCodeUnit(code)) {
        transformed = true
        continue
      }
      clean += normalized[i]
      appendSpan(start, end)
    }
    if (clean.length > 0) {
      chunks.push(clean)
    }
  }

  while (index < text.length) {
    const code = text.charCodeAt(index)
    if (isIgnoredSafetyViewCodeUnit(code)) {
      flushPassthroughRun(index)
      transformed = true
      index += 1
      continue
    }
    if (code === 0x25) {
      const decoded = tryDecodePercentUnit(text, index)
      if (decoded) {
        flushPassthroughRun(index)
        appendNormalized(decoded.value, index, decoded.nextIndex, true)
        index = decoded.nextIndex
        continue
      }
    }
    if (code === 0x5c) {
      const decoded = tryDecodeJsonUnicodeEscape(text, index)
      if (decoded) {
        flushPassthroughRun(index)
        appendNormalized(decoded.value, index, decoded.nextIndex, true)
        index = decoded.nextIndex
        continue
      }
    }
    if (code >= 0x80) {
      // Mathematical Alphanumeric Symbols (U+1D400..U+1D7FF) all share high surrogate 0xD835.
      if (code === 0xd835 && index + 1 < text.length) {
        const low = text.charCodeAt(index + 1)
        if (low >= 0xdc00 && low <= 0xdfff) {
          flushPassthroughRun(index)
          appendNormalized(text.slice(index, index + 2), index, index + 2, false)
          index += 2
          continue
        }
      }
      if (isNfkdObfuscationBmpCodeUnit(code)) {
        flushPassthroughRun(index)
        appendNormalized(text[index], index, index + 1, false)
        index += 1
        continue
      }
    }
    if (passthroughRunStart === -1) passthroughRunStart = index
    appendSpan(index, index + 1)
    index += 1
  }

  flushPassthroughRun(text.length)

  if (!transformed) {
    return { text, spanStarts: null, spanEnds: null, hasDecodedTransforms: false }
  }

  return {
    text: chunks.length === 1 ? chunks[0] : chunks.join(''),
    spanStarts: spanStarts.subarray(0, spanLength),
    spanEnds: spanEnds.subarray(0, spanLength),
    hasDecodedTransforms: true
  }
}

function mapViewRangeToSource(
  start: number,
  end: number,
  spanStarts: Int32Array | null,
  spanEnds: Int32Array | null
): SourceSpan | null {
  if (start >= end) return null
  if (!spanStarts || !spanEnds) return { start, end }
  if (start < 0 || end > spanStarts.length) return null
  return { start: spanStarts[start], end: spanEnds[end - 1] }
}

export { buildDecodedSafetyView, mapViewRangeToSource, type DecodedSafetyView, type SourceSpan }
