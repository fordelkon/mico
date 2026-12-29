import { realpath } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import * as z from 'zod'
import type { ToolInterceptors } from '../../../tools/execution/interceptors'
import { normalizePolicySegment, resolveWorkspacePath } from '../../../workspace/fs/path-policy'
import {
  PROTECTED_GIT_METADATA_SEGMENTS,
  compileLeasePattern,
  isGitMetadataPath,
  leasePatternsOverlap,
  matchesCompiledLease,
  normalizeWorkspaceRelativePath,
  type CompiledLeasePattern
} from './patterns'

const DEFAULT_MUTATING_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit'])
const FilePathInputSchema = z.object({
  file_path: z.string().trim().min(1).max(4_096)
})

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

  /** Returns pre-compiled lease patterns currently held by `workerId` without string round-tripping. */
  getCompiledLeases(workerId: string): readonly CompiledLeasePattern[] {
    return this.#leasesByWorker.get(workerId.trim()) ?? []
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
          reason: `File lease guard blocked ${context.toolName} for worker "${workerId}": missing or invalid file_path.`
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
  type FileLeaseAcquireResult,
  type FileLeaseConflict,
  type FileLeaseInterceptorOptions
}
