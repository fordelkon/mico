import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import * as z from 'zod'
import type { ToolInterceptors } from '../tools/execution/interceptors'
import { normalizePolicySegment, resolveWorkspacePath } from '../tools/path-policy'

const DEFAULT_MUTATING_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit'])
const PROTECTED_GIT_METADATA_SEGMENTS = new Set(['.git', '.gitconfig'])
const FilePathInputSchema = z.object({
  file_path: z.string().trim().min(1).max(4_096)
})

/**
 * Returns true when any normalized path segment targets Git repository/worktree admin metadata
 * (`.git` pointer/directory or `.gitconfig`), including case/trailing-dot/NTFS-ADS variants.
 */
function isGitMetadataPath(relPath: string): boolean {
  const segments = relPath.split(/[\\/]/).filter(Boolean).map(normalizePolicySegment)
  return segments.some((segment) => PROTECTED_GIT_METADATA_SEGMENTS.has(segment))
}

interface FileLeaseConflict {
  readonly requestedPath: string
  readonly conflictingPath: string
  readonly ownerWorkerId: string
}

type FileLeaseAcquireResult =
  | { readonly acquired: true; readonly leases: readonly string[] }
  | {
      readonly acquired: false
      readonly conflicts: readonly FileLeaseConflict[]
      readonly reason: string
    }

class FileLeaseConflictError extends Error {
  readonly conflicts: readonly FileLeaseConflict[]

  constructor(message: string, conflicts: readonly FileLeaseConflict[]) {
    super(message)
    this.name = 'FileLeaseConflictError'
    this.conflicts = conflicts
  }
}

interface CompiledLeasePattern {
  readonly raw: string
  readonly normalized: string
  readonly isGlob: boolean
  readonly isWholeWorkspace: boolean
  readonly segments: readonly string[]
  readonly staticPrefix: string
  readonly hasGlobstar: boolean
  readonly regex: RegExp
}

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

function compileGlobRegex(segments: readonly string[]): RegExp {
  let source = '^'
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
  source += '$'
  return new RegExp(source)
}

function compileLeasePattern(raw: string): CompiledLeasePattern {
  const normalized = normalizeWorkspaceRelativePath(raw)
  if (normalized === '.' || normalized === '**' || normalized === '**/*') {
    return {
      raw,
      normalized,
      isGlob: normalized !== '.',
      isWholeWorkspace: true,
      segments: normalized === '.' ? [] : normalized.split('/'),
      staticPrefix: '',
      hasGlobstar: true,
      regex: /^.*$/
    }
  }

  const segments = normalized.split('/')
  const isGlob = hasGlobWildcard(normalized)
  const staticSegments: string[] = []
  for (const segment of segments) {
    if (hasGlobWildcard(segment)) break
    staticSegments.push(segment)
  }
  const hasGlobstar = segments.includes('**')

  if (!isGlob) {
    const escaped = escapeRegexLiteral(normalized)
    return {
      raw,
      normalized,
      isGlob: false,
      isWholeWorkspace: false,
      segments,
      staticPrefix: normalized,
      hasGlobstar: false,
      regex: new RegExp(`^${escaped}(?:/.*)?$`)
    }
  }

  return {
    raw,
    normalized,
    isGlob: true,
    isWholeWorkspace: false,
    segments,
    staticPrefix: staticSegments.join('/'),
    hasGlobstar,
    regex: compileGlobRegex(segments)
  }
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

function segmentsCanOverlap(left: string, right: string): boolean {
  if (left === right) return true
  if (left === '**' || right === '**') return true
  const leftWild = hasGlobWildcard(left)
  const rightWild = hasGlobWildcard(right)
  if (!leftWild && !rightWild) return left === right
  if (!leftWild && rightWild) {
    return new RegExp(`^${compileSegmentPattern(right)}$`).test(left)
  }
  if (leftWild && !rightWild) {
    return new RegExp(`^${compileSegmentPattern(left)}$`).test(right)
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
      if (!segmentsCanOverlap(left.segments[index], right.segments[index])) {
        return false
      }
    }
    return true
  }

  // Conservative fail-closed when globstar (`**`) patterns share a compatible prefix:
  // still allow disjoint leaf extensions when both end in a non-`**` segment (e.g. `**/*.ts` vs `**/*.md`).
  const leftLast = left.segments[left.segments.length - 1]
  const rightLast = right.segments[right.segments.length - 1]
  if (leftLast !== '**' && rightLast !== '**' && !segmentsCanOverlap(leftLast, rightLast)) {
    return false
  }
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
      if (!segmentsCanOverlap(exact.segments[index], glob.segments[index])) {
        return false
      }
    }
    return true
  }
  // Without `**`, `glob` can match a descendant of `exact` only if `glob` has strictly more segments
  // and every prefix segment matches `exact`.
  if (glob.segments.length <= exact.segments.length) return false
  for (let index = 0; index < exact.segments.length; index += 1) {
    if (!segmentsCanOverlap(exact.segments[index], glob.segments[index])) {
      return false
    }
  }
  return true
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

/**
 * Exclusive workspace-relative file/directory/glob prefix lease registry per worker.
 * Enforces disjoint write ownership across concurrent workers while keeping reads open.
 */
class FileLeaseRegistry {
  readonly #leasesByWorker = new Map<string, readonly CompiledLeasePattern[]>()

  /**
   * Atomically acquires exclusive leases on `ownedPaths` for `workerId`.
   * Rejects (throwing `FileLeaseConflictError`) if any path overlaps another active worker's lease.
   */
  acquire(workerId: string, ownedPaths: readonly string[]): readonly string[] {
    const result = this.tryAcquire(workerId, ownedPaths)
    if (!result.acquired) {
      throw new FileLeaseConflictError(result.reason, result.conflicts)
    }
    return result.leases
  }

  /**
   * Non-throwing variant of `acquire` returning structured conflict details on overlap.
   */
  tryAcquire(workerId: string, ownedPaths: readonly string[]): FileLeaseAcquireResult {
    const trimmedWorkerId = workerId.trim()
    if (!trimmedWorkerId) {
      return {
        acquired: false,
        conflicts: [],
        reason: 'Worker ID must be non-empty when acquiring file leases.'
      }
    }
    if (ownedPaths.length === 0) {
      return {
        acquired: false,
        conflicts: [],
        reason: `Worker "${trimmedWorkerId}" must request at least one owned path.`
      }
    }

    const compiled: CompiledLeasePattern[] = []
    const seen = new Set<string>()
    for (const rawPath of ownedPaths) {
      let pattern: CompiledLeasePattern
      try {
        pattern = compileLeasePattern(rawPath)
      } catch (error) {
        return {
          acquired: false,
          conflicts: [],
          reason: error instanceof Error ? error.message : 'Invalid file lease path.'
        }
      }
      if (
        pattern.segments.some((segment) =>
          PROTECTED_GIT_METADATA_SEGMENTS.has(normalizePolicySegment(segment))
        )
      ) {
        return {
          acquired: false,
          conflicts: [],
          reason: `File lease cannot target protected Git metadata path "${rawPath}".`
        }
      }
      if (!seen.has(pattern.normalized)) {
        seen.add(pattern.normalized)
        compiled.push(pattern)
      }
    }

    const conflicts: FileLeaseConflict[] = []
    for (const [otherWorkerId, otherPatterns] of this.#leasesByWorker.entries()) {
      if (otherWorkerId === trimmedWorkerId) continue
      for (const requested of compiled) {
        for (const existing of otherPatterns) {
          if (leasePatternsOverlap(requested, existing)) {
            conflicts.push({
              requestedPath: requested.normalized,
              conflictingPath: existing.normalized,
              ownerWorkerId: otherWorkerId
            })
          }
        }
      }
    }

    if (conflicts.length > 0) {
      const summary = conflicts
        .slice(0, 4)
        .map(
          (conflict) =>
            `"${conflict.requestedPath}" overlaps "${conflict.conflictingPath}" (held by ${conflict.ownerWorkerId})`
        )
        .join('; ')
      return {
        acquired: false,
        conflicts,
        reason: `File lease conflict for worker "${trimmedWorkerId}": ${summary}.`
      }
    }

    this.#leasesByWorker.set(trimmedWorkerId, compiled)
    return {
      acquired: true,
      leases: compiled.map((entry) => entry.normalized)
    }
  }

  /** Releases all file leases held by `workerId`. */
  release(workerId: string): boolean {
    return this.#leasesByWorker.delete(workerId.trim())
  }

  /** Returns true iff `workerId` holds an active lease covering `relPath`. Fail-closed. */
  canMutate(workerId: string, relPath: string): boolean {
    const patterns = this.#leasesByWorker.get(workerId.trim())
    if (!patterns || patterns.length === 0) return false
    let normalizedPath: string
    try {
      normalizedPath = normalizeWorkspaceRelativePath(relPath)
    } catch {
      return false
    }
    if (isGitMetadataPath(normalizedPath)) return false
    return patterns.some((pattern) => matchesCompiledLease(pattern, normalizedPath))
  }

  /** Returns normalized lease patterns currently held by `workerId`. */
  getLeases(workerId: string): readonly string[] {
    const patterns = this.#leasesByWorker.get(workerId.trim())
    if (!patterns) return []
    return patterns.map((entry) => entry.normalized)
  }

  /** Returns the owning worker ID if any active worker holds a lease covering `relPath`. */
  ownerOf(relPath: string): string | undefined {
    let normalizedPath: string
    try {
      normalizedPath = normalizeWorkspaceRelativePath(relPath)
    } catch {
      return undefined
    }
    for (const [workerId, patterns] of this.#leasesByWorker.entries()) {
      if (patterns.some((pattern) => matchesCompiledLease(pattern, normalizedPath))) {
        return workerId
      }
    }
    return undefined
  }

  /** Lists all worker IDs currently holding at least one file lease. */
  listActiveWorkers(): readonly string[] {
    return [...this.#leasesByWorker.keys()]
  }
}

interface FileLeaseInterceptorOptions {
  readonly mutatingTools?: ReadonlySet<string>
}

/**
 * Fail-closed `beforeToolCall` interceptor restricting `Write`/`Edit` mutations to the
 * worker's leased paths while keeping read-only inspection tools unrestricted.
 */
function createFileLeaseInterceptor(
  registry: FileLeaseRegistry,
  workerId: string,
  cwd: string,
  options: FileLeaseInterceptorOptions = {}
): ToolInterceptors {
  const mutatingTools = options.mutatingTools ?? DEFAULT_MUTATING_TOOLS
  const lexicalWorkspace = resolve(cwd)

  return {
    async beforeToolCall(context) {
      if (!mutatingTools.has(context.toolName)) {
        return { action: 'allow' }
      }
      const parsed = FilePathInputSchema.safeParse(context.input)
      if (!parsed.success) {
        return {
          action: 'block',
          reason: `File lease guard blocked ${context.toolName} for worker "${workerId}": missing or invalid file_path.`
        }
      }

      const rawTargetPath = parsed.data.file_path
      try {
        const resolved = await resolveWorkspacePath(lexicalWorkspace, rawTargetPath, {
          allowMissing: true
        })
        let canonicalWorkspace = lexicalWorkspace
        try {
          canonicalWorkspace = await realpath(lexicalWorkspace)
        } catch {
          // Fall back to lexical workspace when cwd cannot be canonicalized.
        }
        const relLexical = relative(lexicalWorkspace, resolved.path).replaceAll('\\', '/')
        const relCanonical = relative(canonicalWorkspace, resolved.canonical).replaceAll('\\', '/')
        if (
          !relLexical ||
          relLexical.startsWith('..') ||
          !relCanonical ||
          relCanonical.startsWith('..')
        ) {
          return {
            action: 'block',
            reason: `File lease guard blocked ${context.toolName} for worker "${workerId}": target "${rawTargetPath}" escapes workspace "${cwd}".`
          }
        }

        if (isGitMetadataPath(relLexical) || isGitMetadataPath(relCanonical)) {
          return {
            action: 'block',
            reason: `File lease guard blocked ${context.toolName} for worker "${workerId}": "${relLexical}" targets protected Git metadata (.git/.gitconfig) and cannot be mutated by a worktree worker.`
          }
        }

        const lexicalAllowed = registry.canMutate(workerId, relLexical)
        const canonicalAllowed = registry.canMutate(workerId, relCanonical)
        if (!lexicalAllowed || !canonicalAllowed) {
          const leases = registry.getLeases(workerId)
          const leaseSummary = leases.length > 0 ? leases.join(', ') : 'none'
          return {
            action: 'block',
            reason: `File lease violation for worker "${workerId}": "${relLexical}" is outside leased paths (${leaseSummary}). Read-only inspection remains allowed, but Write/Edit mutations are restricted to leased paths.`
          }
        }
        return { action: 'allow' }
      } catch (error) {
        return {
          action: 'block',
          reason:
            error instanceof Error
              ? `File lease guard blocked ${context.toolName} for worker "${workerId}": ${error.message}`
              : `File lease guard blocked ${context.toolName} for worker "${workerId}".`
        }
      }
    }
  }
}

export {
  FileLeaseConflictError,
  FileLeaseRegistry,
  createFileLeaseInterceptor,
  isGitMetadataPath,
  matchesAnyLeasePattern,
  normalizeWorkspaceRelativePath,
  type FileLeaseAcquireResult,
  type FileLeaseConflict,
  type FileLeaseInterceptorOptions
}
