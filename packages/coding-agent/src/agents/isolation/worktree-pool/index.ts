export { createBulkheadGuardInterceptor, detectBulkheadBashHazard } from './bulkhead-guard'
export { computeWorkspaceFileHashes, computeWorkspaceTreeHash } from './hash'
export { WorktreePool } from './pool'
export {
  assertWritableWorkerSandboxSupported,
  createWorktreeWorkerBashOperations,
  resolveWorktreeProtectedPaths
} from './sandbox'
export type {
  WorktreeLease,
  WorktreePoolOptions,
  WorktreeProtectedPaths,
  WorktreePruneReport,
  WorktreeWorkerBashOperationsOptions,
  WritableWorkerSandboxSupportOptions
} from './types'
