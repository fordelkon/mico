const PEM_BEGIN_RE = /-----BEGIN ([A-Z0-9 ]{0,32}PRIVATE KEY(?: BLOCK)?)-----/g
const PEM_TRUNCATED_BODY_RE =
  /(?:(?:\r?\n|\\n)[ \t]*[A-Za-z][A-Za-z0-9-]{0,31}:[ \t]*[^\\\r\n]{1,120}){0,8}(?:(?:\r?\n|\\n)[ \t]*)?(?:(?:\r?\n|\\n)[ \t]*[A-Za-z0-9+/=]{8,})+(?:(?:\r?\n|\\n)[ \t]*=[A-Za-z0-9+/]{4})?/y

const PUTTY_HEADER_RE = /PuTTY-User-Key-File-[23]:[ \t]*[^\\\r\n]{1,64}/g
const PUTTY_PREAMBLE_TO_PRIVATE_RE =
  /(?:(?:\r?\n|\\n)[ \t]*(?:(?:Encryption|Comment|Public-Lines|Key-Derivation|Argon2-[A-Za-z]+):[ \t]*[^\\\r\n]{0,256}|[A-Za-z0-9+/=]{4,}))*(?:\r?\n|\\n)[ \t]*Private-Lines:[ \t]*([1-9][0-9]{0,3})/y
const PUTTY_BASE64_LINE_RE = /(?:\r?\n|\\n)[ \t]*([A-Za-z0-9+/=]{4,})(?=[ \t]*(?:\r?\n|\\n|$))/y
const PUTTY_PRIVATE_MAC_RE = /(?:\r?\n|\\n)[ \t]*Private-(?:MAC|Hash):[ \t]*[0-9a-fA-F]{16,128}/y

const TOKEN_ALTERNATION_BRANCHES = [
  '[Bb][Ee][Aa][Rr][Ee][Rr][ \\t]+[A-Za-z0-9._~+/=-]{16,}',
  'eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}',
  'AIza[0-9A-Za-z_-]{35}',
  'sk-ant-[A-Za-z0-9_-]{6,}',
  'sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{12,}',
  '(?:sk|rk)_live_[A-Za-z0-9]{12,}',
  'whsec_[A-Za-z0-9]{16,}',
  'gh[pousr]_[A-Za-z0-9]{12,}',
  'github_pat_[A-Za-z0-9_]{12,}',
  'glpat-[A-Za-z0-9_-]{20,}',
  'hf_[A-Za-z0-9]{20,}',
  'gsk_[A-Za-z0-9]{20,}',
  'xai-[A-Za-z0-9]{20,}',
  'SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}',
  '(?:AKIA|ASIA)[0-9A-Z]{16}',
  'npm_[A-Za-z0-9]{12,}',
  'pypi-[A-Za-z0-9_-]{12,}',
  'xox[baprs]-[A-Za-z0-9-]{10,}'
] as const

const COMBINED_TOKEN_RE = new RegExp(
  `(?<![A-Za-z0-9_-])(?:${TOKEN_ALTERNATION_BRANCHES.join('|')})(?![A-Za-z0-9_-])`,
  'g'
)

/**
 * Single-pass literal/prefix candidate prefilter covering 100% of built-in secret families
 * (PEM, PuTTY, all 18 token prefixes, HTTP Basic Auth, URI credentials, .netrc, and
 * key/secret/token/pass/credential assignments).
 */
const FAST_SECRET_CANDIDATE_RE =
  /-----BEGIN |PuTTY-User-Key-File-|bearer[ \t]|eyJ|AIza|sk-|sk_live_|rk_live_|whsec_|gh[pousr]_|github_pat_|glpat-|hf_|gsk_|xai-|SG\.|AKIA|ASIA|npm_|pypi-|xox[baprs]-|basic[ \t]|:\/\/|key|secret|token|pass|credential/i

const BASIC_AUTH_CANDIDATE_RE = /basic[ \t]/i
const ASSIGNMENT_KEYWORD_GLOBAL_RE = /key|secret|token|pass|credential/gi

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

export {
  ASSIGNMENT_KEYWORD_GLOBAL_RE,
  ASSIGNMENT_PATTERNS,
  BASIC_AUTH_CANDIDATE_RE,
  BASIC_AUTH_HEADER_RE,
  BASIC_AUTH_STANDALONE_RE,
  COMBINED_TOKEN_RE,
  CONNECTION_URI_CREDENTIAL_RE,
  FAST_SECRET_CANDIDATE_RE,
  isHighEntropySecretValue,
  isLikelyBasicAuthToken,
  isNonSecretMetadataKey,
  isPuttyPrivateBase64Line,
  NETRC_PATTERNS,
  PEM_BEGIN_RE,
  PEM_TRUNCATED_BODY_RE,
  PLACEHOLDER_VALUE_RE,
  PUTTY_BASE64_LINE_RE,
  PUTTY_HEADER_RE,
  PUTTY_PREAMBLE_TO_PRIVATE_RE,
  PUTTY_PRIVATE_MAC_RE,
  TOKEN_PATTERNS
}
