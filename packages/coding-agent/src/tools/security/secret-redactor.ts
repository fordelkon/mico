const REDACTED_SECRET_PLACEHOLDER = '[REDACTED_SECRET]'

type SourceSpan = {
  readonly start: number
  readonly end: number
}

type DecodedSafetyView = {
  readonly text: string
  readonly spans: readonly SourceSpan[] | null
  readonly hasDecodedTransforms: boolean
}

type SecretRedactionResult = {
  readonly text: string
  readonly redactedCount: number
}

const INVISIBLE_CONTROL_RE = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u
const PERCENT_HEX_RE = /%[0-9A-Fa-f]{2}/
const JSON_UNICODE_ESCAPE_RE = /\\u[0-9A-Fa-f]{4}/

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/g
const PEM_END_RE = /-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g
const PEM_TRUNCATED_BODY_RE = /(?:(?:\r?\n|\\n)[ \t]*[A-Za-z0-9+/=]{8,})+/y

const TOKEN_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+[A-Za-z0-9._~+/=-]{16,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{6,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(?:sk|rk)_live_[A-Za-z0-9]{12,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])gh[pousr]_[A-Za-z0-9]{12,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{12,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])npm_[A-Za-z0-9]{12,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])pypi-[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9_-])/g
]

// Word-boundary guarded assignment matchers prevent false redaction of words like
// "Secretary", "secretarial", "tokenize", or "tokenizer".
const ASSIGNMENT_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9])(?:[A-Za-z0-9_-]*[_-])?(?:api[_-]?key|secret(?:[_-]?key)?|token|password|passwd)(?![A-Za-z])["']?[ \t]*[:=][ \t]*(?:(["'])([^"'\r\n]{8,})\1|([^\s'",;)}\]&]{8,}))/gi,
  /(?<![A-Za-z0-9])[a-z][a-z0-9]*(?:ApiKey|Secret|SecretKey|Token|Password)(?![A-Za-z])["']?[ \t]*[:=][ \t]*(?:(["'])([^"'\r\n]{8,})\1|([^\s'",;)}\]&]{8,}))/g
]

const PLACEHOLDER_VALUE_RE =
  /^(?:\[REDACTED(?:_SECRET)?\]|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|process\.env\.[A-Za-z_][A-Za-z0-9_]*|<[^>]{1,64}>|(?:your|example|dummy|sample|placeholder|changeme|replace)[_-].*|(?:changeme|placeholder|redacted|undefined|null|true|false))$/i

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

function tryDecodePercentUnit(
  text: string,
  index: number
): { value: string; nextIndex: number } | null {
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

function tryDecodeJsonUnicodeEscape(
  text: string,
  index: number
): { value: string; nextIndex: number } | null {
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
 * NFKD normalization + invisible control stripping) with exact source-span back-mapping.
 */
function buildDecodedSafetyView(text: string): DecodedSafetyView {
  if (
    !PERCENT_HEX_RE.test(text) &&
    !JSON_UNICODE_ESCAPE_RE.test(text) &&
    !INVISIBLE_CONTROL_RE.test(text) &&
    text.normalize('NFKD') === text
  ) {
    return { text, spans: null, hasDecodedTransforms: false }
  }

  const chars: string[] = []
  const spans: SourceSpan[] = []
  let index = 0

  const appendNormalized = (rawUnit: string, start: number, end: number): void => {
    const normalized = rawUnit.normalize('NFKD')
    for (let i = 0; i < normalized.length; i += 1) {
      const code = normalized.charCodeAt(i)
      if (isInvisibleCodeUnit(code)) continue
      chars.push(normalized[i])
      spans.push({ start, end })
    }
  }

  while (index < text.length) {
    const code = text.charCodeAt(index)
    if (isInvisibleCodeUnit(code)) {
      index += 1
      continue
    }
    if (code === 0x25) {
      const decoded = tryDecodePercentUnit(text, index)
      if (decoded) {
        appendNormalized(decoded.value, index, decoded.nextIndex)
        index = decoded.nextIndex
        continue
      }
    }
    if (code === 0x5c) {
      const decoded = tryDecodeJsonUnicodeEscape(text, index)
      if (decoded) {
        appendNormalized(decoded.value, index, decoded.nextIndex)
        index = decoded.nextIndex
        continue
      }
    }
    // Preserve astral surrogate pairs as one unit during NFKD normalization.
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const low = text.charCodeAt(index + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        appendNormalized(text.slice(index, index + 2), index, index + 2)
        index += 2
        continue
      }
    }
    if (code < 0x80) {
      chars.push(text[index])
      spans.push({ start: index, end: index + 1 })
      index += 1
      continue
    }
    appendNormalized(text[index], index, index + 1)
    index += 1
  }

  return {
    text: chars.join(''),
    spans,
    hasDecodedTransforms: true
  }
}

function shannonEntropy(value: string): number {
  if (value.length === 0) return 0
  const counts = new Map<string, number>()
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    counts.set(ch, (counts.get(ch) ?? 0) + 1)
  }
  let entropy = 0
  for (const count of counts.values()) {
    const p = count / value.length
    entropy -= p * Math.log2(p)
  }
  return entropy
}

function isHighEntropySecretValue(value: string): boolean {
  if (value.length < 8) return false
  if (PLACEHOLDER_VALUE_RE.test(value)) return false
  let hasLower = false
  let hasUpper = false
  let hasDigit = false
  let hasSymbol = false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0x61 && code <= 0x7a) hasLower = true
    else if (code >= 0x41 && code <= 0x5a) hasUpper = true
    else if (code >= 0x30 && code <= 0x39) hasDigit = true
    else if (code !== 0x5f && code !== 0x2d) hasSymbol = true
  }
  const classes = (hasLower ? 1 : 0) + (hasUpper ? 1 : 0) + (hasDigit ? 1 : 0) + (hasSymbol ? 1 : 0)
  const entropy = shannonEntropy(value)
  if (classes >= 2 && entropy >= 2.7) return true
  return value.length >= 20 && entropy >= 3.5
}

function mapViewRangeToSource(
  start: number,
  end: number,
  spans: readonly SourceSpan[] | null
): SourceSpan | null {
  if (start >= end) return null
  if (!spans) return { start, end }
  const first = spans[start]
  const last = spans[end - 1]
  if (!first || !last) return null
  return { start: first.start, end: last.end }
}

function collectSecretSpansInView(
  viewText: string,
  spans: readonly SourceSpan[] | null,
  out: SourceSpan[]
): void {
  const pushMapped = (start: number, end: number): void => {
    const mapped = mapViewRangeToSource(start, end, spans)
    if (mapped) out.push(mapped)
  }

  // 1. PEM private keys (full blocks and truncated headers with base64 lines).
  PEM_BEGIN_RE.lastIndex = 0
  let beginMatch = PEM_BEGIN_RE.exec(viewText)
  while (beginMatch !== null) {
    const beginStart = beginMatch.index
    const beginEnd = beginStart + beginMatch[0].length
    PEM_END_RE.lastIndex = beginEnd
    const endMatch = PEM_END_RE.exec(viewText)
    if (endMatch !== null) {
      const endEnd = endMatch.index + endMatch[0].length
      pushMapped(beginStart, endEnd)
      PEM_BEGIN_RE.lastIndex = endEnd
    } else {
      PEM_TRUNCATED_BODY_RE.lastIndex = beginEnd
      const bodyMatch = PEM_TRUNCATED_BODY_RE.exec(viewText)
      const truncatedEnd = bodyMatch ? beginEnd + bodyMatch[0].length : beginEnd
      pushMapped(beginStart, truncatedEnd)
      PEM_BEGIN_RE.lastIndex = truncatedEnd
    }
    beginMatch = PEM_BEGIN_RE.exec(viewText)
  }

  // 2. Prefix tokens & Bearer headers.
  for (const pattern of TOKEN_PATTERNS) {
    pattern.lastIndex = 0
    let match = pattern.exec(viewText)
    while (match !== null) {
      pushMapped(match.index, match.index + match[0].length)
      match = pattern.exec(viewText)
    }
  }

  // 3. Word-boundary guarded high-entropy key/value assignments.
  for (const pattern of ASSIGNMENT_PATTERNS) {
    pattern.lastIndex = 0
    let match = pattern.exec(viewText)
    while (match !== null) {
      const quotedValue = match[2]
      const bareValue = match[3]
      const secretValue = quotedValue ?? bareValue
      if (secretValue && isHighEntropySecretValue(secretValue)) {
        const valueStart = match.index + match[0].lastIndexOf(secretValue)
        pushMapped(valueStart, valueStart + secretValue.length)
      }
      match = pattern.exec(viewText)
    }
  }
}

function mergeSpans(spans: readonly SourceSpan[]): SourceSpan[] {
  if (spans.length <= 1) return [...spans]
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: SourceSpan[] = [sorted[0]]
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i]
    const prev = merged[merged.length - 1]
    if (next.start <= prev.end) {
      if (next.end > prev.end) {
        merged[merged.length - 1] = { start: prev.start, end: next.end }
      }
    } else {
      merged.push(next)
    }
  }
  return merged
}

/**
 * Redacts raw and single-layer encoded/obfuscated secret material (NFKD, zero-width/bidi,
 * URL percent-encoding, JSON `\uXXXX` escapes) back to original source spans.
 */
function redactSecrets(text: string): SecretRedactionResult {
  if (!text) return { text, redactedCount: 0 }
  const found: SourceSpan[] = []
  const view = buildDecodedSafetyView(text)
  collectSecretSpansInView(view.text, view.spans, found)
  if (view.hasDecodedTransforms) {
    // Also scan the raw view directly in case a raw token contains literal `%` bytes.
    collectSecretSpansInView(text, null, found)
  }
  if (found.length === 0) return { text, redactedCount: 0 }

  const merged = mergeSpans(found)
  let cursor = 0
  let output = ''
  for (const span of merged) {
    output += text.slice(cursor, span.start) + REDACTED_SECRET_PLACEHOLDER
    cursor = span.end
  }
  output += text.slice(cursor)
  return { text: output, redactedCount: merged.length }
}

/** Returns true when raw or single-layer encoded/obfuscated secret material is detected. */
function hasEncodedSecretMaterial(text: string): boolean {
  return redactSecrets(text).redactedCount > 0
}

export {
  buildDecodedSafetyView,
  hasEncodedSecretMaterial,
  REDACTED_SECRET_PLACEHOLDER,
  redactSecrets
}
export type { DecodedSafetyView, SecretRedactionResult, SourceSpan }
