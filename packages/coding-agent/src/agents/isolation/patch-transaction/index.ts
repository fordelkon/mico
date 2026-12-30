export { computeWorkspaceFileHashes, computeWorkspaceTreeHash } from '../worktree-pool/hash'
export {
  createPatchVerifyCommandRunner,
  isProtectedRelativePath,
  isTier1ExplicitlyLeased,
  runExtractAndSecurityGate,
  withWorkspaceMergeLock,
  type ExtractSecurityGateOutcome
} from './security-gate'
export { executePatchTransaction } from './transaction'
export {
  DEFAULT_VERIFY_TIMEOUT_MS,
  type ExecutePatchTransactionInput,
  type PatchTransactionFailureStage,
  type PatchTransactionResult,
  type PatchVerifyCommandResult
} from './types'
