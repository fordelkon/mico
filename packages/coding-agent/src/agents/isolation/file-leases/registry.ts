import { realpath } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import * as z from 'zod'
import type { ToolInterceptors } from '../../../ports/tool-contract'
import { resolveWorkspacePath } from '../../../governance/path-policy'
import { normalizePolicySegment } from '../../../workspace/paths'
import {
  type CompiledLeasePattern,
  compileLeasePattern,
  isGitMetadataPath,
  leasePatternsOverlap,
  matchesCompiledLease,
  normalizeWorkspaceRelativePath,
  PROTECTED_GIT_METADATA_SEGMENTS
} from './patterns'

const DEFAULT_MUTATING_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit'])
const FilePathInputSchema = z.object({
  file_path: z.string().trim().min(1).max(4_096)
})

interface FileLeaseConflict {
  readonly requestedPath: string
  readonly conflictingPath: string
  readonly ownerRunId: string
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

/**
 * Exclusive workspace-relative file/directory/glob prefix lease registry per run.
 * Enforces disjoint write ownership across concurrent workers while keeping reads open.
 */
class FileLeaseRegistry {
  readonly #leasesByRun = new Map<string, readonly CompiledLeasePattern[]>()

  /**
   * Atomically acquires exclusive leases on `ownedPaths` for `runId`.
   * Rejects (throwing `FileLeaseConflictError`) if any path overlaps another active worker's lease.
   */
  acquire(runId: string, ownedPaths: readonly string[]): readonly string[] {
    const result = this.tryAcquire(runId, ownedPaths)
    if (!result.acquired) {
      throw new FileLeaseConflictError(result.reason, result.conflicts)
    }
    return result.leases
  }

  /**
   * Non-throwing variant of `acquire` returning structured conflict details on overlap.
   */
  tryAcquire(runId: string, ownedPaths: readonly string[]): FileLeaseAcquireResult {
    const trimmedRunId = runId.trim()
    if (!trimmedRunId) {
      return {
        acquired: false,
        conflicts: [],
        reason: 'Run ID must be non-empty when acquiring file leases.'
      }
    }
    if (ownedPaths.length === 0) {
      return {
        acquired: false,
        conflicts: [],
        reason: `Run "${trimmedRunId}" must request at least one owned path.`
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
    for (const [otherRunId, otherPatterns] of this.#leasesByRun.entries()) {
      if (otherRunId === trimmedRunId) continue
      for (const requested of compiled) {
        for (const existing of otherPatterns) {
          if (leasePatternsOverlap(requested, existing)) {
            conflicts.push({
              requestedPath: requested.normalized,
              conflictingPath: existing.normalized,
              ownerRunId: otherRunId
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
            `"${conflict.requestedPath}" overlaps "${conflict.conflictingPath}" (held by ${conflict.ownerRunId})`
        )
        .join('; ')
      return {
        acquired: false,
        conflicts,
        reason: `File lease conflict for run "${trimmedRunId}": ${summary}.`
      }
    }

    this.#leasesByRun.set(trimmedRunId, compiled)
    return {
      acquired: true,
      leases: compiled.map((entry) => entry.normalized)
    }
  }

  /** Releases all file leases held by `runId`. */
  release(runId: string): boolean {
    return this.#leasesByRun.delete(runId.trim())
  }

  /** Returns true iff `runId` holds an active lease covering `relPath`. Fail-closed. */
  canMutate(runId: string, relPath: string): boolean {
    const patterns = this.#leasesByRun.get(runId.trim())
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

  /** Returns normalized lease patterns currently held by `runId`. */
  getLeases(runId: string): readonly string[] {
    const patterns = this.#leasesByRun.get(runId.trim())
    if (!patterns) return []
    return patterns.map((entry) => entry.normalized)
  }

  /** Returns pre-compiled lease patterns currently held by `runId` without string round-tripping. */
  getCompiledLeases(runId: string): readonly CompiledLeasePattern[] {
    return this.#leasesByRun.get(runId.trim()) ?? []
  }

  /** Returns the owning run ID if any active run holds a lease covering `relPath`. */
  ownerOf(relPath: string): string | undefined {
    let normalizedPath: string
    try {
      normalizedPath = normalizeWorkspaceRelativePath(relPath)
    } catch {
      return undefined
    }
    for (const [runId, patterns] of this.#leasesByRun.entries()) {
      if (patterns.some((pattern) => matchesCompiledLease(pattern, normalizedPath))) {
        return runId
      }
    }
    return undefined
  }

  /** Lists all run IDs currently holding at least one file lease. */
  listActiveRunIds(): readonly string[] {
    return [...this.#leasesByRun.keys()]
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
  runId: string,
  cwd: string,
  options: FileLeaseInterceptorOptions = {}
): ToolInterceptors {
  const mutatingTools = options.mutatingTools ?? DEFAULT_MUTATING_TOOLS
  const lexicalWorkspace = resolve(cwd)
  let canonicalWorkspacePromise: Promise<string> | undefined
  const getCanonicalWorkspace = (): Promise<string> => {
    canonicalWorkspacePromise ??= realpath(lexicalWorkspace).catch(() => lexicalWorkspace)
    return canonicalWorkspacePromise
  }

  return {
    async beforeToolCall(context) {
      if (!mutatingTools.has(context.toolName)) {
        return { action: 'allow' }
      }
      const parsed = FilePathInputSchema.safeParse(context.input)
      if (!parsed.success) {
        return {
          action: 'block',
          reason: `File lease guard blocked ${context.toolName} for run "${runId}": missing or invalid file_path.`
        }
      }

      const rawTargetPath = parsed.data.file_path
      try {
        const [resolved, canonicalWorkspace] = await Promise.all([
          resolveWorkspacePath(lexicalWorkspace, rawTargetPath, {
            allowMissing: true
          }),
          getCanonicalWorkspace()
        ])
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
            reason: `File lease guard blocked ${context.toolName} for run "${runId}": target "${rawTargetPath}" escapes workspace "${cwd}".`
          }
        }

        if (isGitMetadataPath(relLexical) || isGitMetadataPath(relCanonical)) {
          return {
            action: 'block',
            reason: `File lease guard blocked ${context.toolName} for run "${runId}": "${relLexical}" targets protected Git metadata (.git/.gitconfig) and cannot be mutated by a worktree worker.`
          }
        }

        const lexicalAllowed = registry.canMutate(runId, relLexical)
        const canonicalAllowed = registry.canMutate(runId, relCanonical)
        if (!lexicalAllowed || !canonicalAllowed) {
          const leases = registry.getLeases(runId)
          const leaseSummary = leases.length > 0 ? leases.join(', ') : 'none'
          return {
            action: 'block',
            reason: `File lease violation for run "${runId}": "${relLexical}" is outside leased paths (${leaseSummary}). Read-only inspection remains allowed, but Write/Edit mutations are restricted to leased paths.`
          }
        }
        return { action: 'allow' }
      } catch (error) {
        return {
          action: 'block',
          reason:
            error instanceof Error
              ? `File lease guard blocked ${context.toolName} for run "${runId}": ${error.message}`
              : `File lease guard blocked ${context.toolName} for run "${runId}".`
        }
      }
    }
  }
}

export {
  createFileLeaseInterceptor,
  type FileLeaseAcquireResult,
  type FileLeaseConflict,
  FileLeaseConflictError,
  type FileLeaseInterceptorOptions,
  FileLeaseRegistry
}
