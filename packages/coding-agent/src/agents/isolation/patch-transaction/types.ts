import type { AntiCheatViolation } from '../../../governance/verification/anti-cheat'
import type { LocalBashSandboxMode } from '../../../tools/operations/types'
import type { WorkspaceSnapshotStore } from '../../../workspace/snapshot'
import type { GitWorktreeMeta } from '../worktree-pool/hash'

const DEFAULT_VERIFY_TIMEOUT_MS = 300_000

interface PatchVerifyCommandResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut?: boolean
}

interface ExecutePatchTransactionInput {
  readonly mainCwd: string
  readonly worktreePath: string
  readonly baseFileHashes: ReadonlyMap<string, string>
  readonly ownedPaths?: readonly string[]
  /** Optional git-worktree metadata for O(|touched|) diff extraction. */
  readonly gitWorktreeMeta?: GitWorktreeMeta
  /** Optional shared shadow-git backup store owned by the caller (e.g. WorktreePool). */
  readonly snapshotStore?: WorkspaceSnapshotStore
  readonly verifyCommand?: string
  readonly verifyTimeoutMs?: number
  readonly verifySandboxMode?: LocalBashSandboxMode
  readonly verifySandboxFailClosed?: boolean
  readonly verifyDenyNetwork?: boolean
  /** Persist the verified decision while the workspace lock and rollback snapshot are still held. */
  readonly persistMerge?: (appliedFiles: readonly string[]) => Promise<void>
  readonly gitExecutable?: string
  readonly runVerifyCommand?: (
    command: string,
    cwd: string,
    timeoutMs: number
  ) => Promise<PatchVerifyCommandResult>
}

type PatchTransactionFailureStage =
  | 'extract_security_gate'
  | 'base_currency_check'
  | 'backup_snapshot'
  | 'apply_failed'
  | 'verify_failed'

type PatchTransactionResult =
  | {
      readonly committed: true
      readonly rolledBack: false
      readonly stage: 'committed'
      readonly appliedFiles: readonly string[]
      readonly addedFiles: readonly string[]
      readonly modifiedFiles: readonly string[]
      readonly deletedFiles: readonly string[]
      readonly verifyResult?: PatchVerifyCommandResult
    }
  | {
      readonly committed: false
      readonly rolledBack: boolean
      readonly stage: PatchTransactionFailureStage
      readonly reason: string
      readonly appliedFiles: readonly string[]
      readonly conflicts?: readonly string[]
      readonly protectedPaths?: readonly string[]
      readonly outOfLeasePaths?: readonly string[]
      readonly antiCheatViolations?: readonly AntiCheatViolation[]
      readonly verifyResult?: PatchVerifyCommandResult
      readonly worktreePreserved: true
    }

export {
  DEFAULT_VERIFY_TIMEOUT_MS,
  type ExecutePatchTransactionInput,
  type PatchTransactionFailureStage,
  type PatchTransactionResult,
  type PatchVerifyCommandResult
}
