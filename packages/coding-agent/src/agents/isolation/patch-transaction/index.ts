export { computeWorkspaceFileHashes, computeWorkspaceTreeHash } from '../worktree-pool'
export {
  createPatchVerifyCommandRunner,
  isProtectedRelativePath,
  withWorkspaceMergeLock
} from './security-gate'
export { executePatchTransaction } from './transaction'
export type {
  ExecutePatchTransactionInput,
  PatchTransactionFailureStage,
  PatchTransactionResult,
  PatchVerifyCommandResult
} from './types'
