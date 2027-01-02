import { isAbsolute } from 'node:path'
import { normalizePolicySegment } from '../../../workspace/paths'

const PROTECTED_GIT_METADATA_SEGMENTS = new Set(['.git', '.gitconfig'])

/**
 * Returns true when any normalized path segment targets Git repository/worktree admin metadata
 * (`.git` pointer/directory or `.gitconfig`), including case/trailing-dot/NTFS-ADS variants.
 */
function isGitMetadataPath(relPath: string): boolean {
  const segments = relPath.split(/[\\/]/).filter(Boolean).map(normalizePolicySegment)
  return segments.some((segment) => PROTECTED_GIT_METADATA_SEGMENTS.has(segment))
}

interface CompiledLeasePattern {
  readonly raw: string
  readonly normalized: string
  readonly isGlob: boolean
  readonly isWholeWorkspace: boolean
  readonly segments: readonly string[]
  readonly segmentRegexes: readonly (RegExp | null)[]
  readonly staticPrefix: string
  readonly hasGlobstar: boolean
  readonly regex: RegExp
}

const MAX_COMPILED_LEASE_CACHE_SIZE = 256
const MAX_SEGMENT_REGEX_CACHE_SIZE = 256
const compiledLeasePatternCache = new Map<string, CompiledLeasePattern>()
const compiledSegmentRegexCache = new Map<string, RegExp>()

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function hasGlobWildcard(pattern: string): boolean {
  return /[*?[\]]/.test(pattern)
}

/**
 * Normalizes a workspace-relative file path or lease pattern into POSIX `/` form.
 * Rejects NUL bytes, absolute paths, and parent (`..`) traversal segments.
 */
function normalizeWorkspaceRelativePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    throw new Error('Lease path must be non-empty.')
  }
  if (trimmed.includes('\0')) {
    throw new Error('Lease path must not contain NUL bytes.')
  }
  const slashNormalized = trimmed.replaceAll('\\', '/')
  if (
    isAbsolute(trimmed) ||
    slashNormalized.startsWith('/') ||
    /^[A-Za-z]:/.test(slashNormalized)
  ) {
    throw new Error(`Lease path "${rawPath}" must be workspace-relative.`)
  }

  const rawSegments = slashNormalized.split('/')
  const cleaned: string[] = []
  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      throw new Error(`Lease path "${rawPath}" must not escape the workspace via "..".`)
    }
    cleaned.push(segment)
  }
  return cleaned.length === 0 ? '.' : cleaned.join('/')
}

/**
 * Compiles a glob segment (containing `*`, `?`, or `[...]`) into a regex matching within one path segment.
 */
function compileSegmentPattern(segment: string): string {
  let out = ''
  let index = 0
  while (index < segment.length) {
    const ch = segment[index]
    if (ch === '*') {
      out += '[^/]*'
      index += 1
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      index += 1
      continue
    }
    if (ch === '[') {
      const closeIndex = segment.indexOf(']', index + 1)
      if (closeIndex > index + 1) {
        const inner = segment.slice(index + 1, closeIndex)
        const negated = inner.startsWith('!') || inner.startsWith('^')
        const body = negated ? inner.slice(1) : inner
        out += `[${negated ? '^' : ''}${body.replaceAll('\\', '\\\\')}]`
        index = closeIndex + 1
        continue
      }
    }
    out += escapeRegexLiteral(ch)
    index += 1
  }
  return out
}

function compileGlobSegmentsBody(segments: readonly string[]): string {
  let source = ''
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    const isLast = index === segments.length - 1
    if (segment === '**') {
      if (index === 0 && isLast) {
        source += '.*'
      } else if (isLast) {
        source += '(?:/.*)?'
      } else if (index === 0) {
        source += '(?:.*/)?'
      } else {
        source += '(?:/.*)?/'
      }
      continue
    }
    const prefix = index > 0 && segments[index - 1] !== '**' ? '/' : ''
    source += prefix + compileSegmentPattern(segment)
  }
  return source
}

function compileGlobRegex(segments: readonly string[]): RegExp {
  return new RegExp(`^${compileGlobSegmentsBody(segments)}$`)
}

function getCachedSegmentRegex(segment: string): RegExp {
  const existing = compiledSegmentRegexCache.get(segment)
  if (existing !== undefined) {
    compiledSegmentRegexCache.delete(segment)
    compiledSegmentRegexCache.set(segment, existing)
    return existing
  }
  const compiled = new RegExp(`^${compileSegmentPattern(segment)}$`)
  compiledSegmentRegexCache.set(segment, compiled)
  if (compiledSegmentRegexCache.size > MAX_SEGMENT_REGEX_CACHE_SIZE) {
    const oldestKey = compiledSegmentRegexCache.keys().next().value
    if (oldestKey !== undefined) compiledSegmentRegexCache.delete(oldestKey)
  }
  return compiled
}

function cacheCompiledLeasePattern(key: string, value: CompiledLeasePattern): CompiledLeasePattern {
  compiledLeasePatternCache.set(key, value)
  if (compiledLeasePatternCache.size > MAX_COMPILED_LEASE_CACHE_SIZE) {
    const oldestKey = compiledLeasePatternCache.keys().next().value
    if (oldestKey !== undefined) compiledLeasePatternCache.delete(oldestKey)
  }
  return value
}

function compileLeasePattern(raw: string): CompiledLeasePattern {
  const cached = compiledLeasePatternCache.get(raw)
  if (cached !== undefined) {
    compiledLeasePatternCache.delete(raw)
    compiledLeasePatternCache.set(raw, cached)
    return cached
  }

  const normalized = normalizeWorkspaceRelativePath(raw)
  if (normalized === '.' || normalized === '**' || normalized === '**/*') {
    const segments = normalized === '.' ? [] : normalized.split('/')
    return cacheCompiledLeasePattern(raw, {
      raw,
      normalized,
      isGlob: normalized !== '.',
      isWholeWorkspace: true,
      segments,
      segmentRegexes: segments.map(() => null),
      staticPrefix: '',
      hasGlobstar: true,
      regex: /^.*$/
    })
  }

  const segments = normalized.split('/')
  const isGlob = hasGlobWildcard(normalized)
  const staticSegments: string[] = []
  for (const segment of segments) {
    if (hasGlobWildcard(segment)) break
    staticSegments.push(segment)
  }
  const hasGlobstar = segments.includes('**')
  const segmentRegexes = segments.map((segment) =>
    segment !== '**' && hasGlobWildcard(segment) ? getCachedSegmentRegex(segment) : null
  )

  if (!isGlob) {
    const escaped = escapeRegexLiteral(normalized)
    return cacheCompiledLeasePattern(raw, {
      raw,
      normalized,
      isGlob: false,
      isWholeWorkspace: false,
      segments,
      segmentRegexes,
      staticPrefix: normalized,
      hasGlobstar: false,
      regex: new RegExp(`^${escaped}(?:/.*)?$`)
    })
  }

  return cacheCompiledLeasePattern(raw, {
    raw,
    normalized,
    isGlob: true,
    isWholeWorkspace: false,
    segments,
    segmentRegexes,
    staticPrefix: staticSegments.join('/'),
    hasGlobstar,
    regex: compileGlobRegex(segments)
  })
}

function isPathWithinPrefix(prefix: string, candidate: string): boolean {
  if (prefix === '' || prefix === '.') return true
  return candidate === prefix || candidate.startsWith(`${prefix}/`)
}

function matchesCompiledLease(pattern: CompiledLeasePattern, relPath: string): boolean {
  if (pattern.isWholeWorkspace) return true
  if (!pattern.isGlob) {
    return isPathWithinPrefix(pattern.normalized, relPath)
  }
  return pattern.regex.test(relPath)
}

function segmentsCanOverlap(
  left: string,
  right: string,
  leftRegex?: RegExp | null,
  rightRegex?: RegExp | null
): boolean {
  if (left === right) return true
  if (left === '**' || right === '**') return true
  const leftWild = leftRegex !== undefined ? leftRegex !== null : hasGlobWildcard(left)
  const rightWild = rightRegex !== undefined ? rightRegex !== null : hasGlobWildcard(right)
  if (!leftWild && !rightWild) return left === right
  if (!leftWild && rightWild) {
    return (rightRegex ?? getCachedSegmentRegex(right)).test(left)
  }
  if (leftWild && !rightWild) {
    return (leftRegex ?? getCachedSegmentRegex(left)).test(right)
  }
  // Both segments contain wildcards: check literal prefix/suffix incompatibility (e.g. `*.ts` vs `*.md`).
  const leftParts = left.split('*')
  const rightParts = right.split('*')
  if (!left.includes('?') && !left.includes('[') && !right.includes('?') && !right.includes('[')) {
    const leftPrefix = leftParts[0]
    const rightPrefix = rightParts[0]
    if (
      leftPrefix.length > 0 &&
      rightPrefix.length > 0 &&
      !leftPrefix.startsWith(rightPrefix) &&
      !rightPrefix.startsWith(leftPrefix)
    ) {
      return false
    }
    const leftSuffix = leftParts[leftParts.length - 1]
    const rightSuffix = rightParts[rightParts.length - 1]
    if (
      leftSuffix.length > 0 &&
      rightSuffix.length > 0 &&
      !leftSuffix.endsWith(rightSuffix) &&
      !rightSuffix.endsWith(leftSuffix)
    ) {
      return false
    }
  }
  // Fail closed when two wildcard segments could plausibly match a common filename.
  return true
}

function exactAndGlobOverlap(exact: CompiledLeasePattern, glob: CompiledLeasePattern): boolean {
  if (matchesCompiledLease(glob, exact.normalized)) return true
  if (glob.staticPrefix !== '' && isPathWithinPrefix(exact.normalized, glob.staticPrefix)) {
    return true
  }
  if (glob.staticPrefix !== '' && !isPathWithinPrefix(glob.staticPrefix, exact.normalized)) {
    return false
  }
  // `exact` could be a directory containing files matched by `glob` (e.g., `src/sub` vs `src/**/*.ts` or `src/sub/*.ts`).
  if (glob.hasGlobstar) {
    const globstarIndex = glob.segments.indexOf('**')
    const compareLen = Math.min(globstarIndex, exact.segments.length)
    for (let index = 0; index < compareLen; index += 1) {
      if (
        !segmentsCanOverlap(
          exact.segments[index],
          glob.segments[index],
          exact.segmentRegexes[index],
          glob.segmentRegexes[index]
        )
      ) {
        return false
      }
    }
    return true
  }
  // Without `**`, `glob` can match a descendant of `exact` only if `glob` has strictly more segments
  // and every prefix segment matches `exact`.
  if (glob.segments.length <= exact.segments.length) return false
  for (let index = 0; index < exact.segments.length; index += 1) {
    if (
      !segmentsCanOverlap(
        exact.segments[index],
        glob.segments[index],
        exact.segmentRegexes[index],
        glob.segmentRegexes[index]
      )
    ) {
      return false
    }
  }
  return true
}

function leasePatternsOverlap(left: CompiledLeasePattern, right: CompiledLeasePattern): boolean {
  if (left.isWholeWorkspace || right.isWholeWorkspace) return true

  if (!left.isGlob && !right.isGlob) {
    return (
      isPathWithinPrefix(left.normalized, right.normalized) ||
      isPathWithinPrefix(right.normalized, left.normalized)
    )
  }

  // Exact/directory prefix vs glob pattern
  if (!left.isGlob && right.isGlob) {
    return exactAndGlobOverlap(left, right)
  }
  if (left.isGlob && !right.isGlob) {
    return exactAndGlobOverlap(right, left)
  }

  // Glob vs Glob: disjoint non-empty static directory prefixes prove disjointness.
  if (
    left.staticPrefix !== '' &&
    right.staticPrefix !== '' &&
    !isPathWithinPrefix(left.staticPrefix, right.staticPrefix) &&
    !isPathWithinPrefix(right.staticPrefix, left.staticPrefix)
  ) {
    return false
  }

  // If neither uses `**`, compare segment-by-segment at fixed depth.
  if (!left.hasGlobstar && !right.hasGlobstar) {
    if (left.segments.length !== right.segments.length) return false
    for (let index = 0; index < left.segments.length; index += 1) {
      if (
        !segmentsCanOverlap(
          left.segments[index],
          right.segments[index],
          left.segmentRegexes[index],
          right.segmentRegexes[index]
        )
      ) {
        return false
      }
    }
    return true
  }

  // Conservative fail-closed when globstar (`**`) patterns share a compatible prefix:
  // still allow disjoint leaf extensions when both end in a non-`**` segment (e.g. `**/*.ts` vs `**/*.md`).
  const leftLastIdx = left.segments.length - 1
  const rightLastIdx = right.segments.length - 1
  const leftLast = left.segments[leftLastIdx]
  const rightLast = right.segments[rightLastIdx]
  if (
    leftLast !== '**' &&
    rightLast !== '**' &&
    !segmentsCanOverlap(
      leftLast,
      rightLast,
      left.segmentRegexes[leftLastIdx],
      right.segmentRegexes[rightLastIdx]
    )
  ) {
    return false
  }
  return true
}

/**
 * Checks whether a normalized workspace-relative path matches at least one precompiled lease pattern.
 */
function matchesAnyCompiledLeasePattern(
  relPath: string,
  patterns: readonly CompiledLeasePattern[]
): boolean {
  if (patterns.length === 0) return false
  let normalizedPath: string
  try {
    normalizedPath = normalizeWorkspaceRelativePath(relPath)
  } catch {
    return false
  }
  for (const compiled of patterns) {
    if (matchesCompiledLease(compiled, normalizedPath)) return true
  }
  return false
}

/**
 * Checks whether a normalized workspace-relative path matches at least one lease pattern.
 */
function matchesAnyLeasePattern(relPath: string, patterns: readonly string[]): boolean {
  let normalizedPath: string
  try {
    normalizedPath = normalizeWorkspaceRelativePath(relPath)
  } catch {
    return false
  }
  for (const rawPattern of patterns) {
    try {
      const compiled = compileLeasePattern(rawPattern)
      if (matchesCompiledLease(compiled, normalizedPath)) return true
    } catch {
      // Ignore invalid pattern entries fail-closed.
    }
  }
  return false
}

export {
  type CompiledLeasePattern,
  compileGlobSegmentsBody,
  compileLeasePattern,
  isGitMetadataPath,
  leasePatternsOverlap,
  matchesAnyCompiledLeasePattern,
  matchesAnyLeasePattern,
  matchesCompiledLease,
  normalizeWorkspaceRelativePath,
  PROTECTED_GIT_METADATA_SEGMENTS
}
