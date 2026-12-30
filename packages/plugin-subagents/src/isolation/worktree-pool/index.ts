export { createBulkheadGuardInterceptor, detectBulkheadBashHazard } from './bulkhead-guard'
export {
  DEFAULT_MAX_DIFF_BYTES,
  inspectWorktreeDiff,
  type InspectWorktreeDiffOptions,
  type WorktreeDiffFileEntry,
  type WorktreeDiffFileStatus,
  type WorktreeDiffResult
} from './diff'
export { computeWorkspaceFileHashes, computeWorkspaceTreeHash } from './hash'
export { WorktreePool, type WorktreeDecision } from './pool'
export {
  assertWritableWorkerSandboxSupported,
  createWorktreeWorkerBashOperations,
  resolveWorktreeProtectedPaths
} from './sandbox'
export type {
  WorktreeAcquireOptions,
  WorktreeBashOperationsFactory,
  WorktreeHardenedBashOptions,
  WorktreeLease,
  WorktreeLeaseLifecycleState,
  WorktreeMergeOptions,
  WorktreePoolOptions,
  WorktreeProtectedPaths,
  WorktreePruneReport,
  WorktreeSandboxBackend,
  WorktreeWorkerBashOperationsOptions,
  WritableWorkerSandboxSupportOptions
} from './types'
export {
  WORKTREE_INCLUDE_FILENAME,
  applyWorktreeInclude,
  matchesWorktreeInclude,
  parseWorktreeIncludeLines,
  type ApplyWorktreeIncludeOptions,
  type WorktreeIncludeResult,
  type WorktreeIncludeRule,
  type WorktreeIncludeSkippedEntry
} from './worktree-include'
