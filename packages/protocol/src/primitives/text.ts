interface Utf8PrefixTruncationResult {
  readonly text: string
  readonly truncated: boolean
  readonly totalBytes: number
  readonly outputBytes: number
}

interface Utf8HeadTailOptions {
  readonly marker: string
  readonly headRatio?: number
  readonly tightBudgetFallback?: 'slice-text' | 'slice-marker'
}

interface Utf8HeadTailResult {
  readonly text: string
  readonly truncated: boolean
}

/**
 * Returns `true` when slicing `text` at UTF-16 index `index` would split a valid
 * UTF-16 surrogate pair (`[0xD800..0xDBFF]` followed by `[0xDC00..0xDFFF]`).
 */
function splitsSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false
  const before = text.charCodeAt(index - 1)
  const after = text.charCodeAt(index)
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
}

/**
 * Computes the exact UTF-8 byte length of a JavaScript string without Node `Buffer`
 * or `TextEncoder` allocations. Valid surrogate pairs count as 4 bytes and lone
 * surrogates count as 3 bytes (matching U+FFFD UTF-8 replacement).
 */
function utf8ByteLength(text: string): number {
  let bytes = 0
  const length = text.length
  for (let index = 0; index < length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < length) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

/**
 * Returns a prefix of `text` with at most `maxChars` UTF-16 code units without
 * splitting a valid surrogate pair. Clamps non-positive or NaN limits to `''`.
 */
function sliceUtf16Safe(text: string, maxChars: number): string {
  if (text.length === 0 || !(maxChars > 0)) return ''
  const limit = Number.isFinite(maxChars) ? Math.floor(maxChars) : text.length
  if (limit <= 0) return ''
  if (limit >= text.length) return text
  const end = splitsSurrogatePair(text, limit) ? limit - 1 : limit
  return text.slice(0, end)
}

/**
 * Returns the longest UTF-8 prefix of `text` whose byte length is `<= maxBytes`
 * without splitting a multi-byte UTF-8 sequence or UTF-16 surrogate pair, walking
 * at most `O(maxBytes)` code units with zero `Buffer` allocations.
 */
function sliceUtf8Start(text: string, maxBytes: number): string {
  if (text.length === 0 || !(maxBytes > 0)) return ''
  const budget = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : Infinity
  if (budget <= 0) return ''
  if (text.length * 3 <= budget) return text
  let index = 0
  let usedBytes = 0
  while (index < text.length) {
    const code = text.charCodeAt(index)
    let charBytes: number
    let charUnits = 1
    if (code < 0x80) {
      charBytes = 1
    } else if (code < 0x800) {
      charBytes = 2
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4
        charUnits = 2
      } else {
        charBytes = 3
      }
    } else {
      charBytes = 3
    }
    if (usedBytes + charBytes > budget) {
      return text.slice(0, index)
    }
    usedBytes += charBytes
    index += charUnits
  }
  return text
}

/**
 * Returns the longest UTF-8 suffix of `text` whose byte length is `<= maxBytes`
 * without splitting a multi-byte UTF-8 sequence or UTF-16 surrogate pair, walking
 * backward at most `O(maxBytes)` code units with zero `Buffer` allocations.
 */
function sliceUtf8End(text: string, maxBytes: number): string {
  if (text.length === 0 || !(maxBytes > 0)) return ''
  const budget = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : Infinity
  if (budget <= 0) return ''
  if (text.length * 3 <= budget) return text
  let index = text.length
  let usedBytes = 0
  while (index > 0) {
    const code = text.charCodeAt(index - 1)
    let charBytes: number
    let charUnits = 1
    if (code < 0x80) {
      charBytes = 1
    } else if (code < 0x800) {
      charBytes = 2
    } else if (code >= 0xdc00 && code <= 0xdfff && index - 2 >= 0) {
      const prev = text.charCodeAt(index - 2)
      if (prev >= 0xd800 && prev <= 0xdbff) {
        charBytes = 4
        charUnits = 2
      } else {
        charBytes = 3
      }
    } else {
      charBytes = 3
    }
    if (usedBytes + charBytes > budget) {
      return text.slice(index)
    }
    usedBytes += charBytes
    index -= charUnits
  }
  return text
}

/**
 * Truncates `text` to a UTF-8 prefix strictly within `maxBytes`, appending `marker`
 * inside the byte budget when truncated. Falls back to slicing `text` directly when
 * `maxBytes` is smaller than `marker` so `outputBytes <= maxBytes` always holds.
 */
function truncateUtf8Prefix(
  text: string,
  maxBytes: number,
  marker = ''
): Utf8PrefixTruncationResult {
  const safeMaxBytes =
    maxBytes > 0 ? (Number.isFinite(maxBytes) ? Math.floor(maxBytes) : Infinity) : 0
  const totalBytes = utf8ByteLength(text)
  if (totalBytes <= safeMaxBytes) {
    return {
      text,
      truncated: false,
      totalBytes,
      outputBytes: totalBytes
    }
  }
  if (safeMaxBytes === 0) {
    return {
      text: '',
      truncated: true,
      totalBytes,
      outputBytes: 0
    }
  }
  if (marker.length === 0) {
    const sliced = sliceUtf8Start(text, safeMaxBytes)
    return {
      text: sliced,
      truncated: true,
      totalBytes,
      outputBytes: utf8ByteLength(sliced)
    }
  }
  const markerBytes = utf8ByteLength(marker)
  if (markerBytes > safeMaxBytes) {
    const sliced = sliceUtf8Start(text, safeMaxBytes)
    return {
      text: sliced,
      truncated: true,
      totalBytes,
      outputBytes: utf8ByteLength(sliced)
    }
  }
  const prefix = sliceUtf8Start(text, safeMaxBytes - markerBytes)
  const output = `${prefix}${marker}`
  return {
    text: output,
    truncated: true,
    totalBytes,
    outputBytes: utf8ByteLength(prefix) + markerBytes
  }
}

/**
 * Keeps a UTF-8-safe head and tail slice separated by `options.marker` within `maxBytes`.
 * Any unused bytes from multi-byte head rounding are donated to the tail budget.
 */
function sliceUtf8HeadTail(
  text: string,
  maxBytes: number,
  options: Utf8HeadTailOptions
): Utf8HeadTailResult {
  const safeMaxBytes =
    maxBytes > 0 ? (Number.isFinite(maxBytes) ? Math.floor(maxBytes) : Infinity) : 0
  const totalBytes = utf8ByteLength(text)
  if (totalBytes <= safeMaxBytes) {
    return { text, truncated: false }
  }
  if (safeMaxBytes === 0) {
    return { text: '', truncated: true }
  }
  const markerBytes = utf8ByteLength(options.marker)
  if (safeMaxBytes <= markerBytes) {
    const fallback = options.tightBudgetFallback ?? 'slice-text'
    const sliced =
      fallback === 'slice-marker'
        ? sliceUtf8Start(options.marker, safeMaxBytes)
        : sliceUtf8Start(text, safeMaxBytes)
    return { text: sliced, truncated: true }
  }
  const available = safeMaxBytes - markerBytes
  const rawRatio = options.headRatio ?? 0.5
  const ratio = Number.isFinite(rawRatio) ? Math.min(1, Math.max(0, rawRatio)) : 0.5
  const headBudget = Math.floor(available * ratio)
  const head = sliceUtf8Start(text, headBudget)
  const tailBudget = available - utf8ByteLength(head)
  const tail = sliceUtf8End(text, tailBudget)
  return {
    text: `${head}${options.marker}${tail}`,
    truncated: true
  }
}

/**
 * Collapses whitespace runs into single spaces, trims edges, and bounds the result
 * to at most `maxChars` UTF-16 code units with a trailing `'…'` without splitting a
 * valid surrogate pair. Clamps non-positive or NaN limits to `''`.
 */
function formatPreviewLine(text: string, maxChars: number): string {
  if (!(maxChars > 0)) return ''
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length === 0) return ''
  const limit = Number.isFinite(maxChars) ? Math.floor(maxChars) : collapsed.length
  if (limit <= 0) return ''
  if (collapsed.length <= limit) return collapsed
  if (limit === 1) return '…'
  return `${sliceUtf16Safe(collapsed, limit - 1)}…`
}

export type { Utf8HeadTailOptions, Utf8HeadTailResult, Utf8PrefixTruncationResult }
export {
  formatPreviewLine,
  sliceUtf8End,
  sliceUtf8HeadTail,
  sliceUtf8Start,
  sliceUtf16Safe,
  splitsSurrogatePair,
  truncateUtf8Prefix,
  utf8ByteLength
}
