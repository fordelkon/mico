import {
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
  PUTTY_PRIVATE_MAC_RE
} from './secret-patterns'
import {
  buildDecodedSafetyView,
  type DecodedSafetyView,
  mapViewRangeToSource,
  type SourceSpan
} from './secret-safety-view'

const REDACTED_SECRET_PLACEHOLDER = '[REDACTED_SECRET]'
const MAX_KNOWN_SECRET_MATCHES = 4096

interface SecretRedactionResult {
  readonly text: string
  readonly redactedCount: number
}

interface SecretScanOptions {
  readonly includeHeuristicAssignments?: boolean
  readonly includeConnectionUriCredentials?: boolean
}

const STRUCTURED_SECRET_SCAN_OPTIONS: SecretScanOptions = {
  includeHeuristicAssignments: false,
  includeConnectionUriCredentials: false
}

function collectSecretSpansInView(
  viewText: string,
  spanStarts: Int32Array | null,
  spanEnds: Int32Array | null,
  out: SourceSpan[],
  knownSecrets?: readonly string[],
  options?: SecretScanOptions
): void {
  const includeConnectionUriCredentials = options?.includeConnectionUriCredentials ?? true
  const includeHeuristicAssignments = options?.includeHeuristicAssignments ?? true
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

  if (!FAST_SECRET_CANDIDATE_RE.test(viewText)) {
    return
  }

  // 1. PEM & PGP private keys (full blocks and truncated headers with base64 lines).
  if (viewText.includes('-----BEGIN ')) {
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
  }

  // 2. PuTTY private keys (PPK v2/v3 Private-Lines and Private-MAC/Hash).
  if (viewText.includes('PuTTY-User-Key-File-')) {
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
  }

  // 3. Prefix tokens, raw JWTs, & Bearer headers (single combined DFA/Irregexp pass).
  COMBINED_TOKEN_RE.lastIndex = 0
  let tokenMatch = COMBINED_TOKEN_RE.exec(viewText)
  while (tokenMatch !== null) {
    pushMapped(tokenMatch.index, tokenMatch.index + tokenMatch[0].length)
    tokenMatch = COMBINED_TOKEN_RE.exec(viewText)
  }

  // 4. HTTP Basic Auth (header-contextual and validated standalone credentials).
  if (BASIC_AUTH_CANDIDATE_RE.test(viewText)) {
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

    if (viewText.includes('Basic')) {
      BASIC_AUTH_STANDALONE_RE.lastIndex = 0
      let basicMatch = BASIC_AUTH_STANDALONE_RE.exec(viewText)
      while (basicMatch !== null) {
        const token = basicMatch[1]
        if (token && isLikelyBasicAuthToken(token)) {
          pushMapped(basicMatch.index, basicMatch.index + basicMatch[0].length)
        }
        basicMatch = BASIC_AUTH_STANDALONE_RE.exec(viewText)
      }
    }
  }

  // 5. Connection URI credentials (scheme://user:password@host and scheme://:password@host).
  if (includeConnectionUriCredentials && viewText.includes('://') && viewText.includes('@')) {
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
  }

  // 6. .netrc credentials (machine ... password ...).
  if (viewText.includes('machine') && viewText.includes('password')) {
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
  }

  // 7. Word-boundary guarded high-entropy key/value assignments (line-windowed by keyword hit).
  if (includeHeuristicAssignments && (viewText.includes('=') || viewText.includes(':'))) {
    ASSIGNMENT_KEYWORD_GLOBAL_RE.lastIndex = 0
    let keywordMatch = ASSIGNMENT_KEYWORD_GLOBAL_RE.exec(viewText)
    while (keywordMatch !== null) {
      const hitIndex = keywordMatch.index
      const prevNewline = hitIndex > 0 ? viewText.lastIndexOf('\n', hitIndex - 1) : -1
      const lineStart = prevNewline + 1
      const nextNewline = viewText.indexOf('\n', hitIndex)
      const rawLineEnd = nextNewline === -1 ? viewText.length : nextNewline
      const lineEnd =
        rawLineEnd > lineStart && viewText.charCodeAt(rawLineEnd - 1) === 0x0d
          ? rawLineEnd - 1
          : rawLineEnd
      const line = viewText.slice(lineStart, lineEnd)

      if (line.includes('=') || line.includes(':')) {
        for (const pattern of ASSIGNMENT_PATTERNS) {
          pattern.lastIndex = 0
          let match = pattern.exec(line)
          while (match !== null) {
            const keyName = match[1]
            if (keyName && isNonSecretMetadataKey(keyName)) {
              // Resume after the key so secrets nested inside a metadata value (e.g. URL query) are scanned.
              pattern.lastIndex = match.index + keyName.length
              match = pattern.exec(line)
              continue
            }
            const quotedValue = match[3]
            const bareValue = match[4]
            const secretValue = quotedValue ?? bareValue
            if (secretValue && isHighEntropySecretValue(secretValue)) {
              const valueStart = lineStart + match.index + match[0].lastIndexOf(secretValue)
              pushMapped(valueStart, valueStart + secretValue.length)
            }
            match = pattern.exec(line)
          }
        }
      }

      if (nextNewline === -1 || nextNewline + 1 >= viewText.length) {
        break
      }
      ASSIGNMENT_KEYWORD_GLOBAL_RE.lastIndex = nextNewline + 1
      keywordMatch = ASSIGNMENT_KEYWORD_GLOBAL_RE.exec(viewText)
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

/**
 * Returns true when raw or single-layer decoded text contains structured secret material
 * (PEM/PGP keys, PuTTY keys, provider tokens, JWTs, Bearer/Basic auth, or .netrc entries),
 * excluding heuristic key/value assignments and connection URI credentials.
 */
function hasStructuredSecretMaterial(text: string, normalizedDecodedText?: string): boolean {
  if (!text && !normalizedDecodedText) return false
  const found: SourceSpan[] = []

  if (normalizedDecodedText !== undefined) {
    if (normalizedDecodedText) {
      collectSecretSpansInView(
        normalizedDecodedText,
        null,
        null,
        found,
        undefined,
        STRUCTURED_SECRET_SCAN_OPTIONS
      )
    }
    if (found.length === 0 && normalizedDecodedText !== text && text) {
      collectSecretSpansInView(text, null, null, found, undefined, STRUCTURED_SECRET_SCAN_OPTIONS)
    }
    return found.length > 0
  }

  const view = buildDecodedSafetyView(text)
  collectSecretSpansInView(view.text, null, null, found, undefined, STRUCTURED_SECRET_SCAN_OPTIONS)
  if (found.length === 0 && view.hasDecodedTransforms) {
    collectSecretSpansInView(text, null, null, found, undefined, STRUCTURED_SECRET_SCAN_OPTIONS)
  }
  return found.length > 0
}

export type { DecodedSafetyView, SecretRedactionResult, SourceSpan }
export {
  buildDecodedSafetyView,
  hasEncodedSecretMaterial,
  hasStructuredSecretMaterial,
  REDACTED_SECRET_PLACEHOLDER,
  redactSecrets
}
