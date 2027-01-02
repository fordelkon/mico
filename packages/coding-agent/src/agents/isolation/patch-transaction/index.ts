export { computeWorkspaceFileHashes, computeWorkspaceTreeHash } from '../worktree-pool/hash'
export {
  createPatchVerifyCommandRunner,
  type ExtractSecurityGateOutcome,
  isProtectedRelativePath,
  isTier1ExplicitlyLeased,
  runExtractAndSecurityGate,
  withWorkspaceMergeLock
} from './security-gate'
export { executePatchTransaction } from './transaction'
export {
  DEFAULT_VERIFY_TIMEOUT_MS,
  type ExecutePatchTransactionInput,
  type PatchTransactionFailureStage,
  type PatchTransactionResult,
  type PatchVerifyCommandResult
} from './types'
