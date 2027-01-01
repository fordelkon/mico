import type { SubagentIsolationMode, SubagentMergeMode } from '@mico/protocol'
import { MAX_OWNED_PATHS } from '@mico/protocol'
import { SubagentOwnedPathSchema } from '@mico/protocol/schemas'
import {
  type CompiledLeasePattern,
  compileLeasePattern,
  type FileLeaseRegistry,
  leasePatternsOverlap,
  normalizeWorkspaceRelativePath
} from '../../isolation/file-leases'
import type { SharedOrchestrationTreeState } from '../types'

function validateOwnedPaths(
  ownedPaths: readonly string[] | undefined,
  roleId: string
):
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: false; readonly message: string } {
  if (!ownedPaths || ownedPaths.length === 0) {
    return {
      ok: false,
      message: `Writable subagent role "${roleId}" requires non-empty ownedPaths (workspace-relative files, directories, or globs) to scope mutations.`
    }
  }
  if (ownedPaths.length > MAX_OWNED_PATHS) {
    return {
      ok: false,
      message: `Writable subagent role "${roleId}" cannot exceed ${MAX_OWNED_PATHS} ownedPaths entries.`
    }
  }
  const normalized: string[] = []
  for (const rawPath of ownedPaths) {
    const schemaCheck = SubagentOwnedPathSchema.safeParse(rawPath)
    if (!schemaCheck.success) {
      return {
        ok: false,
        message: `Invalid ownedPaths entry "${rawPath}" for role "${roleId}": ${schemaCheck.error.issues[0]?.message ?? 'must be workspace-relative'}`
      }
    }
    try {
      normalized.push(normalizeWorkspaceRelativePath(schemaCheck.data))
    } catch (error) {
      return {
        ok: false,
        message:
          error instanceof Error
            ? `Invalid ownedPaths entry "${rawPath}" for role "${roleId}": ${error.message}`
            : `Invalid ownedPaths entry "${rawPath}" for role "${roleId}".`
      }
    }
  }
  return { ok: true, paths: normalized }
}

function compileOwnedPatterns(ownedPaths: readonly string[]): CompiledLeasePattern[] {
  return ownedPaths.map((path) => compileLeasePattern(path))
}

function ownedPatternSetsOverlap(
  left: readonly CompiledLeasePattern[],
  right: readonly CompiledLeasePattern[]
): boolean {
  for (const l of left) {
    for (const r of right) {
      if (leasePatternsOverlap(l, r)) return true
    }
  }
  return false
}

function hasOtherActiveLeaseOverlap(
  leases: FileLeaseRegistry,
  excludeRunId: string,
  ownedPaths: readonly string[]
): boolean {
  const candidate = compileOwnedPatterns(ownedPaths)
  return leases
    .listActiveRunIds()
    .some(
      (runId) =>
        runId !== excludeRunId &&
        ownedPatternSetsOverlap(candidate, leases.getCompiledLeases(runId))
    )
}

interface WorkspaceRequest {
  readonly index: number
  readonly isWritable: boolean
  readonly explicitWorktree: boolean
  readonly ownedPaths?: readonly string[]
  readonly mergeMode: SubagentMergeMode
}

interface WorkspacePlan {
  readonly isolationMode: SubagentIsolationMode
  readonly mergeMode: SubagentMergeMode
  readonly allowOverlappingWorktree: boolean
}

/** Decide after all hooks resolve, using the same active leases for the entire batch. */
function planWorkspaces(
  staged: readonly WorkspaceRequest[],
  tree: SharedOrchestrationTreeState,
  poolAvailable: boolean
): WorkspacePlan[] {
  const writers = staged.filter((item) => item.isWritable)
  const leases = tree.fileLeases
  const leased = new Map(leases.listActiveRunIds().map((id) => [id, leases.getCompiledLeases(id)]))
  const active = [...tree.liveHandles.values()]
    .map((handle) => handle.getRecord())
    .filter((run) => run.isolationMode !== 'shared-readonly')
  const unscoped = active.some(
    (run) => run.isolationMode === 'shared-workspace' && !leased.has(run.runId)
  )
  const concurrent = writers.length > 1 || active.length > 0 || leased.size > 0
  const patterns = writers.map(({ index, ownedPaths }) => ({
    index,
    paths: ownedPaths?.length ? compileOwnedPatterns(ownedPaths) : undefined
  }))

  function conflicts(index: number): boolean {
    const own = patterns.find((entry) => entry.index === index)?.paths
    if (!own || unscoped) return true
    for (const existing of leased.values()) {
      if (ownedPatternSetsOverlap(own, existing)) return true
    }
    return patterns.some(
      (other) =>
        other.index !== index && (!other.paths || ownedPatternSetsOverlap(own, other.paths))
    )
  }

  return staged.map(({ index, isWritable, explicitWorktree, mergeMode }) => {
    if (!isWritable)
      return { isolationMode: 'shared-readonly', mergeMode, allowOverlappingWorktree: false }
    if (explicitWorktree)
      return { isolationMode: 'worktree', mergeMode, allowOverlappingWorktree: false }
    if (poolAvailable && concurrent && conflicts(index)) {
      // Each conflicting writer gets a private lease. The parent must review the resulting patch.
      return { isolationMode: 'worktree', mergeMode: 'manual', allowOverlappingWorktree: true }
    }
    return { isolationMode: 'shared-workspace', mergeMode, allowOverlappingWorktree: false }
  })
}

export { hasOtherActiveLeaseOverlap, planWorkspaces, validateOwnedPaths, type WorkspaceRequest }
