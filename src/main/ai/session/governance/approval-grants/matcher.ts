import { posix } from 'node:path'

import {
  APPROVAL_GRANT_MATCHERS,
  APPROVAL_GRANT_SCOPES,
  type ApprovalGrantMatcherKind
} from '@mico/protocol'

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const WINDOWS_DRIVE_RE = /^[A-Za-z]:\//
const VALID_SCOPES = new Set<string>(APPROVAL_GRANT_SCOPES)
const VALID_MATCHERS = new Set<string>(APPROVAL_GRANT_MATCHERS)

/**
 * Parses a single simple shell command into normalized argv tokens.
 * Returns `null` (fail-closed) for compound operators, pipelines, redirections,
 * subshells, substitutions, newlines, unterminated quotes, or leading env overrides.
 */
function tokenizeBashPrefix(command: string): readonly string[] | null {
  const trimmed = command.trim()
  if (!trimmed) return null
  const tokens: string[] = []
  let index = 0

  while (index < trimmed.length) {
    while (index < trimmed.length && (trimmed[index] === ' ' || trimmed[index] === '\t')) {
      index += 1
    }
    if (index >= trimmed.length) break

    let word = ''
    let hadQuoted = false
    while (index < trimmed.length) {
      const ch = trimmed[index]
      if (ch === ' ' || ch === '\t') break
      if (
        ch === '|' ||
        ch === '&' ||
        ch === ';' ||
        ch === '(' ||
        ch === ')' ||
        ch === '<' ||
        ch === '>' ||
        ch === '\n' ||
        ch === '\r' ||
        ch === '`' ||
        ch === '$'
      ) {
        return null
      }
      if (ch === '\\') {
        if (index + 1 >= trimmed.length || trimmed[index + 1] === '\n') return null
        word += trimmed[index + 1]
        index += 2
        continue
      }
      if (ch === "'") {
        hadQuoted = true
        index += 1
        while (index < trimmed.length && trimmed[index] !== "'") {
          word += trimmed[index]
          index += 1
        }
        if (index >= trimmed.length) return null
        index += 1
        continue
      }
      if (ch === '"') {
        hadQuoted = true
        index += 1
        while (index < trimmed.length && trimmed[index] !== '"') {
          const inner = trimmed[index]
          if (inner === '`' || inner === '$') return null
          if (inner === '\\') {
            if (index + 1 >= trimmed.length) return null
            const next = trimmed[index + 1]
            if (next === '\n') return null
            if (next === '"' || next === '\\' || next === '$' || next === '`') {
              word += next
              index += 2
              continue
            }
            word += inner + next
            index += 2
            continue
          }
          word += inner
          index += 1
        }
        if (index >= trimmed.length) return null
        index += 1
        continue
      }
      word += ch
      index += 1
    }

    if (tokens.length === 0 && !hadQuoted && ENV_ASSIGNMENT_RE.test(word)) {
      return null
    }
    tokens.push(word)
  }

  return tokens.length > 0 ? tokens : null
}

/**
 * Formats an argv token into a shell-safe literal without unintended expansion.
 * Tokens containing both single quotes and `$` or backticks use POSIX single-quote
 * concatenation (`'...'\\''...'`) so both `@mico/coding-agent` and `tokenizeBashPrefix`
 * round-trip the literal byte-for-byte without triggering `$VAR` or backtick expansion.
 */
function formatBashToken(token: string): string {
  if (!/[\s"'\\|&;()<>$`]/.test(token)) return token
  if (!token.includes("'")) return `'${token}'`
  if (!token.includes('$') && !token.includes('`')) {
    return `"${token.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  }
  return `'${token.replaceAll("'", "'\\''")}'`
}

function normalizeCanonicalPath(raw: string): string {
  const unified = raw.trim().replaceAll('\\', '/')
  if (!unified) return ''
  const normalized = posix.normalize(unified)
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1)
  }
  return normalized
}

function isEscapingPath(normalizedPath: string): boolean {
  return normalizedPath === '..' || normalizedPath.startsWith('../')
}

function isNormalizedPathWithinDir(normalizedDir: string, normalizedTarget: string): boolean {
  if (!normalizedDir || !normalizedTarget || isEscapingPath(normalizedDir)) return false
  if (normalizedDir === '.') {
    return !normalizedTarget.startsWith('/') && !WINDOWS_DRIVE_RE.test(normalizedTarget)
  }
  if (normalizedDir === '/') {
    return normalizedTarget.startsWith('/')
  }
  return normalizedTarget === normalizedDir || normalizedTarget.startsWith(`${normalizedDir}/`)
}

function normalizeMatcherValue(kind: ApprovalGrantMatcherKind, rawValue: string): string {
  const trimmed = rawValue.trim()
  if (!trimmed) {
    throw new Error('Approval grant matcher value cannot be empty.')
  }
  if (kind === 'bash_prefix') {
    const tokens = tokenizeBashPrefix(trimmed)
    if (!tokens || tokens.length === 0) {
      throw new Error(
        'Bash prefix approval grant value must be a simple command prefix without shell operators.'
      )
    }
    return tokens.map(formatBashToken).join(' ')
  }
  if (kind === 'file_dir') {
    const normalized = normalizeCanonicalPath(trimmed)
    if (!normalized || isEscapingPath(normalized)) {
      throw new Error('File directory approval grant value must be a canonical non-escaping path.')
    }
    return normalized
  }
  if (kind === 'network_domain') {
    if (/\s/.test(trimmed)) {
      throw new Error('Network domain approval grant value cannot contain whitespace.')
    }
    return trimmed.toLowerCase()
  }
  return trimmed
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeOptionalTimestamp(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null
  if (!Number.isFinite(value)) {
    throw new Error('Approval grant expiration timestamp must be a finite integer.')
  }
  return Math.max(0, Math.trunc(value))
}

export {
  formatBashToken,
  isEscapingPath,
  isNormalizedPathWithinDir,
  normalizeCanonicalPath,
  normalizeMatcherValue,
  normalizeOptionalString,
  normalizeOptionalTimestamp,
  tokenizeBashPrefix,
  VALID_MATCHERS,
  VALID_SCOPES
}
