const REDACTED_SECRET_PLACEHOLDER = '[REDACTED_SECRET]'
const MAX_KNOWN_SECRET_MATCHES = 4096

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

interface SecretRedactionResult {
  readonly text: string
  readonly redactedCount: number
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

const PEM_BEGIN_RE = /-----BEGIN ([A-Z0-9 ]{0,32}PRIVATE KEY(?: BLOCK)?)-----/g
const PEM_TRUNCATED_BODY_RE =
  /(?:(?:\r?\n|\\n)[ \t]*[A-Za-z][A-Za-z0-9-]{0,31}:[ \t]*[^\\\r\n]{1,120}){0,8}(?:(?:\r?\n|\\n)[ \t]*)?(?:(?:\r?\n|\\n)[ \t]*[A-Za-z0-9+/=]{8,})+(?:(?:\r?\n|\\n)[ \t]*=[A-Za-z0-9+/]{4})?/y

const PUTTY_HEADER_RE = /PuTTY-User-Key-File-[23]:[ \t]*[^\\\r\n]{1,64}/g
const PUTTY_PREAMBLE_TO_PRIVATE_RE =
  /(?:(?:\r?\n|\\n)[ \t]*(?:(?:Encryption|Comment|Public-Lines|Key-Derivation|Argon2-[A-Za-z]+):[ \t]*[^\\\r\n]{0,256}|[A-Za-z0-9+/=]{4,}))*(?:\r?\n|\\n)[ \t]*Private-Lines:[ \t]*([1-9][0-9]{0,3})/y
const PUTTY_BASE64_LINE_RE = /(?:\r?\n|\\n)[ \t]*([A-Za-z0-9+/=]{4,})(?=[ \t]*(?:\r?\n|\\n|$))/y
const PUTTY_PRIVATE_MAC_RE = /(?:\r?\n|\\n)[ \t]*Private-(?:MAC|Hash):[ \t]*[0-9a-fA-F]{16,128}/y

const TOKEN_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+[A-Za-z0-9._~+/=-]{16,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{6,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(?:sk|rk)_live_[A-Za-z0-9]{12,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])whsec_[A-Za-z0-9]{16,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])gh[pousr]_[A-Za-z0-9]{12,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{12,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])hf_[A-Za-z0-9]{20,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])gsk_[A-Za-z0-9]{20,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])xai-[A-Za-z0-9]{20,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])npm_[A-Za-z0-9]{12,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])pypi-[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9_-])/g
]

const BASIC_AUTH_HEADER_RE =
  /(?<![A-Za-z0-9_-])(?:Proxy-)?Authorization["']?[ \t]*[:=][ \t]*["']?([Bb][Aa][Ss][Ii][Cc][ \t]+[A-Za-z0-9+/]{16,}={0,2})(?![A-Za-z0-9+/=_-])/gi
const BASIC_AUTH_STANDALONE_RE =
  /(?<![A-Za-z0-9_-])Basic[ \t]+([A-Za-z0-9+/]{16,}={0,2})(?![A-Za-z0-9+/=_-])/g

const CONNECTION_URI_CREDENTIAL_RE =
  /(?<![A-Za-z0-9+.-])(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|https?|ftps?|sftp|ldaps?|wss?):\/\/([^/\s:@"'<>?#\\]{0,128}):([^/\s"'<>?#\\,;]{1,256})@(?=[A-Za-z0-9._[-])/gi

const NETRC_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])machine[ \t]+[^\s\\]+(?:(?:(?:\r?\n|\\n)[ \t]*|[ \t]+(?:(?:\r?\n|\\n)[ \t]*)?)(?:login|account|port)[ \t]+[^\s\\]+){1,3}(?:(?:\r?\n|\\n)[ \t]*|[ \t]+(?:(?:\r?\n|\\n)[ \t]*)?)password[ \t]+(?:(["'])([^"'\r\n]+)\1|((?:[^\s"'\\]|\\(?!n))+))/g,
  /(?<![A-Za-z0-9_-])machine[ \t]+(?:localhost|[A-Za-z0-9[\]_-]*[.:0-9-][A-Za-z0-9._:[\]-]*)(?:(?:\r?\n|\\n)[ \t]*|[ \t]+(?:(?:\r?\n|\\n)[ \t]*)?)password[ \t]+(?:(["'])([^"'\r\n]+)\1|((?:[^\s"'\\]|\\(?!n))+))/g
]

// Word-boundary guarded assignment matchers support compound suffixes (e.g.
// AWS_SECRET_ACCESS_KEY, STRIPE_SECRET_LIVE, APP_TOKEN_V2) while preventing false
// redaction of words like "Secretary", "secretarial", "tokenize", or "tokenizer".
const ASSIGNMENT_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])((?:(?:[A-Za-z0-9_-]{0,64}[_-])?(?:api[_-]?key|secret(?:key)?|private[_-]?key|signing[_-]?key|access[_-]?key|auth[_-]?key|encryption[_-]?key|token|password|passwd|passphrase|credentials?)|[A-Za-z0-9_-]{1,64}[_-]pass)[0-9]{0,4}(?:[_-][A-Za-z0-9]{1,32}){0,6})(?![A-Za-z0-9_-])["']?[ \t]*[:=][ \t]*(?:(["'])([^"'\r\n]{8,})\2|(\[REDACTED(?:_SECRET)?\]|[^\s'",;)}\]&]{8,}))/gi,
  /(?<![A-Za-z0-9_-])((?:[A-Za-z][a-z0-9]{0,24}(?:[A-Z][a-z0-9]{0,24}){0,4}(?:ApiKey|Secret|SecretKey|PrivateKey|SigningKey|AccessKey|AuthKey|EncryptionKey|Token|Password|Passwd|Passphrase|Pass|Credentials?)|(?:[Aa]piKey|[Ss]ecretKey|[Pp]rivateKey|[Ss]igningKey|[Aa]ccessKey|[Aa]uthKey|[Ee]ncryptionKey)|(?:[Ss]ecret|[Tt]oken|[Pp]assword|[Pp]asswd|[Pp]assphrase|[Cc]redentials?)(?=[A-Z]))(?:[0-9]{0,4}(?:[A-Z][a-z0-9]{0,24}){0,6}))(?![A-Za-z0-9_-])["']?[ \t]*[:=][ \t]*(?:(["'])([^"'\r\n]{8,})\2|(\[REDACTED(?:_SECRET)?\]|[^\s'",;)}\]&]{8,}))/g
]

const NON_SECRET_METADATA_SUFFIXES = new Set([
  'path',
  'file',
  'dir',
  'url',
  'uri',
  'endpoint',
  'header',
  'name',
  'type',
  'ttl',
  'timeout',
  'count',
  'length',
  'size',
  'enabled',
  'mode'
])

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

function isPuttyPrivateBase64Line(lineContent: string): boolean {
  if (lineContent.length < 4) return false
  if (lineContent.length < 8) return lineContent.endsWith('=')
  if (lineContent.length >= 32) return true
  let hasLower = false
  let hasUpper = false
  let hasDigit = false
  let hasSymbol = false
  for (let i = 0; i < lineContent.length; i += 1) {
    const code = lineContent.charCodeAt(i)
    if (code >= 0x61 && code <= 0x7a) hasLower = true
    else if (code >= 0x41 && code <= 0x5a) hasUpper = true
    else if (code >= 0x30 && code <= 0x39) hasDigit = true
    else hasSymbol = true
  }
  const classes = (hasLower ? 1 : 0) + (hasUpper ? 1 : 0) + (hasDigit ? 1 : 0) + (hasSymbol ? 1 : 0)
  return classes >= 2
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

function isNonSecretMetadataKey(keyName: string): boolean {
  const sepIndex = Math.max(keyName.lastIndexOf('_'), keyName.lastIndexOf('-'))
  if (sepIndex !== -1) {
    return NON_SECRET_METADATA_SUFFIXES.has(keyName.slice(sepIndex + 1).toLowerCase())
  }
  const lastCode = keyName.charCodeAt(keyName.length - 1)
  if (lastCode >= 0x41 && lastCode <= 0x5a) {
    let start = keyName.length - 1
    while (start > 0) {
      const prev = keyName.charCodeAt(start - 1)
      if (prev < 0x41 || prev > 0x5a) break
      start -= 1
    }
    if (start === 0) return false
    return NON_SECRET_METADATA_SUFFIXES.has(keyName.slice(start).toLowerCase())
  }
  for (let i = keyName.length - 1; i >= 1; i -= 1) {
    const code = keyName.charCodeAt(i)
    if (code >= 0x41 && code <= 0x5a) {
      return NON_SECRET_METADATA_SUFFIXES.has(keyName.slice(i).toLowerCase())
    }
  }
  return false
}

function base64CharValue(code: number): number {
  if (code >= 0x41 && code <= 0x5a) return code - 0x41
  if (code >= 0x61 && code <= 0x7a) return code - 0x61 + 26
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 52
  if (code === 0x2b) return 62
  if (code === 0x2f) return 63
  return -1
}

function decodesToPrintableBasicCredential(token: string): boolean {
  let end = token.length
  while (end > 0 && token.charCodeAt(end - 1) === 0x3d) end -= 1
  if (end % 4 === 1) return false

  let sawColon = false
  let decodedBytes = 0
  let i = 0
  while (i < end) {
    const c0 = base64CharValue(token.charCodeAt(i))
    const c1 = i + 1 < end ? base64CharValue(token.charCodeAt(i + 1)) : -1
    if (c0 < 0 || c1 < 0) return false
    const b0 = (c0 << 2) | (c1 >> 4)
    if (b0 < 0x20 || b0 > 0x7e) return false
    if (b0 === 0x3a) sawColon = true
    decodedBytes += 1

    if (i + 2 < end) {
      const c2 = base64CharValue(token.charCodeAt(i + 2))
      if (c2 < 0) return false
      const b1 = ((c1 & 0x0f) << 4) | (c2 >> 2)
      if (b1 < 0x20 || b1 > 0x7e) return false
      if (b1 === 0x3a) sawColon = true
      decodedBytes += 1

      if (i + 3 < end) {
        const c3 = base64CharValue(token.charCodeAt(i + 3))
        if (c3 < 0) return false
        const b2 = ((c2 & 0x03) << 6) | c3
        if (b2 < 0x20 || b2 > 0x7e) return false
        if (b2 === 0x3a) sawColon = true
        decodedBytes += 1
      }
    }
    i += 4
  }

  return sawColon && decodedBytes >= 3
}

function isLikelyBasicAuthToken(token: string): boolean {
  if (decodesToPrintableBasicCredential(token)) return true
  let hasLower = false
  let hasUpper = false
  let hasDigit = false
  let hasBase64Symbol = false
  let hasPadding = false
  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i)
    if (code >= 0x61 && code <= 0x7a) hasLower = true
    else if (code >= 0x41 && code <= 0x5a) hasUpper = true
    else if (code >= 0x30 && code <= 0x39) hasDigit = true
    else if (code === 0x2b || code === 0x2f) hasBase64Symbol = true
    else if (code === 0x3d) hasPadding = true
  }
  if ((hasPadding || hasBase64Symbol) && isHighEntropySecretValue(token)) return true
  return hasDigit && hasLower && hasUpper && shannonEntropy(token) >= 3.0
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

function collectSecretSpansInView(
  viewText: string,
  spanStarts: Int32Array | null,
  spanEnds: Int32Array | null,
  out: SourceSpan[],
  knownSecrets?: readonly string[]
): void {
  const pushMapped = (start: number, end: number): void => {
    const mapped = mapViewRangeToSource(start, end, spanStarts, spanEnds)
    if (mapped) out.push(mapped)
  }

  // Match bindings on the same unmodified view as token patterns. Sequential
  // replacement could otherwise hide a token prefix while exposing its suffix.
  if (knownSecrets) {
    let matches = 0
    for (const secret of knownSecrets) {
      if (!secret) continue
      let start = viewText.indexOf(secret)
      while (start !== -1) {
        // Repeated short bindings must not amplify untrusted output without bound.
        if (++matches > MAX_KNOWN_SECRET_MATCHES) {
          pushMapped(0, viewText.length)
          return
        }
        pushMapped(start, start + secret.length)
        start = viewText.indexOf(secret, start + 1)
      }
    }
  }

  // 1. PEM & PGP private keys (full blocks and truncated headers with base64 lines).
  PEM_BEGIN_RE.lastIndex = 0
  let beginMatch = PEM_BEGIN_RE.exec(viewText)
  while (beginMatch !== null) {
    const beginStart = beginMatch.index
    const beginEnd = beginStart + beginMatch[0].length
    const expectedEnd = `-----END ${beginMatch[1]}-----`
    const endIndex = viewText.indexOf(expectedEnd, beginEnd)
    const nextBeginIndex = viewText.indexOf('-----BEGIN ', beginEnd)
    if (endIndex !== -1 && (nextBeginIndex === -1 || endIndex < nextBeginIndex)) {
      const endEnd = endIndex + expectedEnd.length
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

  // 2. PuTTY private keys (PPK v2/v3 Private-Lines and Private-MAC/Hash).
  PUTTY_HEADER_RE.lastIndex = 0
  let puttyMatch = PUTTY_HEADER_RE.exec(viewText)
  while (puttyMatch !== null) {
    const headerEnd = puttyMatch.index + puttyMatch[0].length
    PUTTY_PREAMBLE_TO_PRIVATE_RE.lastIndex = headerEnd
    const privateHeaderMatch = PUTTY_PREAMBLE_TO_PRIVATE_RE.exec(viewText)
    if (privateHeaderMatch !== null) {
      const expectedLines = Number.parseInt(privateHeaderMatch[1], 10)
      let cursor = headerEnd + privateHeaderMatch[0].length
      let privateStart = -1
      let linesMatched = 0
      while (linesMatched < expectedLines) {
        PUTTY_BASE64_LINE_RE.lastIndex = cursor
        const lineMatch = PUTTY_BASE64_LINE_RE.exec(viewText)
        if (lineMatch === null || !isPuttyPrivateBase64Line(lineMatch[1])) break
        if (privateStart === -1) {
          const lineBreakLen =
            viewText.startsWith('\\n', cursor) || viewText.startsWith('\r\n', cursor) ? 2 : 1
          privateStart = cursor + lineBreakLen
        }
        cursor += lineMatch[0].length
        linesMatched += 1
      }
      if (privateStart !== -1) {
        PUTTY_PRIVATE_MAC_RE.lastIndex = cursor
        const macMatch = PUTTY_PRIVATE_MAC_RE.exec(viewText)
        if (macMatch !== null) {
          cursor += macMatch[0].length
        }
        pushMapped(privateStart, cursor)
        PUTTY_HEADER_RE.lastIndex = cursor
      }
    }
    puttyMatch = PUTTY_HEADER_RE.exec(viewText)
  }

  // 3. Prefix tokens, raw JWTs, & Bearer headers.
  for (const pattern of TOKEN_PATTERNS) {
    pattern.lastIndex = 0
    let match = pattern.exec(viewText)
    while (match !== null) {
      pushMapped(match.index, match.index + match[0].length)
      match = pattern.exec(viewText)
    }
  }

  // 4. HTTP Basic Auth (header-contextual and validated standalone credentials).
  BASIC_AUTH_HEADER_RE.lastIndex = 0
  let basicHeaderMatch = BASIC_AUTH_HEADER_RE.exec(viewText)
  while (basicHeaderMatch !== null) {
    const basicSegment = basicHeaderMatch[1]
    if (basicSegment) {
      const segStart = basicHeaderMatch.index + basicHeaderMatch[0].length - basicSegment.length
      pushMapped(segStart, segStart + basicSegment.length)
    }
    basicHeaderMatch = BASIC_AUTH_HEADER_RE.exec(viewText)
  }

  BASIC_AUTH_STANDALONE_RE.lastIndex = 0
  let basicMatch = BASIC_AUTH_STANDALONE_RE.exec(viewText)
  while (basicMatch !== null) {
    const token = basicMatch[1]
    if (token && isLikelyBasicAuthToken(token)) {
      pushMapped(basicMatch.index, basicMatch.index + basicMatch[0].length)
    }
    basicMatch = BASIC_AUTH_STANDALONE_RE.exec(viewText)
  }

  // 5. Connection URI credentials (scheme://user:password@host and scheme://:password@host).
  CONNECTION_URI_CREDENTIAL_RE.lastIndex = 0
  let uriMatch = CONNECTION_URI_CREDENTIAL_RE.exec(viewText)
  while (uriMatch !== null) {
    const password = uriMatch[2]
    if (password && !PLACEHOLDER_VALUE_RE.test(password)) {
      const passwordStart = uriMatch.index + uriMatch[0].length - password.length - 1
      pushMapped(passwordStart, passwordStart + password.length)
    }
    uriMatch = CONNECTION_URI_CREDENTIAL_RE.exec(viewText)
  }

  // 6. .netrc credentials (machine ... password ...).
  for (const pattern of NETRC_PATTERNS) {
    pattern.lastIndex = 0
    let match = pattern.exec(viewText)
    while (match !== null) {
      const quotedPassword = match[2]
      const barePassword = match[3]
      const password = quotedPassword ?? barePassword
      if (password && !PLACEHOLDER_VALUE_RE.test(password)) {
        const trailingQuoteLen = quotedPassword !== undefined ? 1 : 0
        const passwordStart = match.index + match[0].length - password.length - trailingQuoteLen
        pushMapped(passwordStart, passwordStart + password.length)
      }
      match = pattern.exec(viewText)
    }
  }

  // 7. Word-boundary guarded high-entropy key/value assignments.
  for (const pattern of ASSIGNMENT_PATTERNS) {
    pattern.lastIndex = 0
    let match = pattern.exec(viewText)
    while (match !== null) {
      const keyName = match[1]
      if (keyName && isNonSecretMetadataKey(keyName)) {
        // Resume after the key so secrets nested inside a metadata value (e.g. URL query) are scanned.
        pattern.lastIndex = match.index + keyName.length
        match = pattern.exec(viewText)
        continue
      }
      const quotedValue = match[3]
      const bareValue = match[4]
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
function redactSecrets(text: string, knownSecrets?: readonly string[]): SecretRedactionResult {
  if (!text) return { text, redactedCount: 0 }
  const found: SourceSpan[] = []
  const view = buildDecodedSafetyView(text)
  collectSecretSpansInView(view.text, view.spanStarts, view.spanEnds, found, knownSecrets)
  if (view.hasDecodedTransforms) {
    // Also scan the raw view directly in case a raw token contains literal `%` bytes.
    collectSecretSpansInView(text, null, null, found, knownSecrets)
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

export type { DecodedSafetyView, SecretRedactionResult, SourceSpan }
export {
  buildDecodedSafetyView,
  hasEncodedSecretMaterial,
  REDACTED_SECRET_PLACEHOLDER,
  redactSecrets
}
