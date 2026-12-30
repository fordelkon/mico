import type { BashOperations, LocalBashSandboxMode } from '@mico/coding-agent/primitives'

const DEFAULT_VERIFY_TIMEOUT_MS = 300_000

interface PatchAntiCheatViolation {
  readonly rule: string
  readonly file: string
  readonly line: number
  readonly addedSnippet: string
  readonly allowedFix: string
}

type PatchAntiCheatScanner = (
  beforeText: string | null,
  afterText: string,
  filePath: string
) => readonly PatchAntiCheatViolation[]

type PatchVerdictOutcome = 'PASS' | 'FAIL' | 'UNMEASURABLE'

type PatchVerdictCheckStatus = 'pass' | 'fail' | 'skipped' | 'missing' | 'unmeasurable'

interface PatchReceiptCheck {
  readonly name: string
  readonly status: PatchVerdictCheckStatus
  readonly command?: string
  readonly exitCode?: number | null
  readonly detail?: string
}

interface PatchVerdictReceipt {
  readonly schemaVersion: 1
  readonly scenarioId: string
  readonly verdict: PatchVerdictOutcome
  readonly claimedTreeSha: string
  readonly testedTreeSha: string
  readonly requiredChecks: readonly string[]
  readonly observedChecks: readonly PatchReceiptCheck[]
  readonly tamperedFiles: readonly string[]
  readonly strayFiles: readonly string[]
  readonly issuedAt: string
  readonly receiptSha256: string
}

interface BuildPatchVerdictReceiptInput {
  readonly scenarioId: string
  readonly verdict: PatchVerdictOutcome
  readonly claimedTreeSha: string
  readonly testedTreeSha: string
  readonly requiredChecks: readonly string[]
  readonly observedChecks: readonly PatchReceiptCheck[]
  readonly tamperedFiles: readonly string[]
  readonly strayFiles: readonly string[]
  readonly issuedAt?: string
}

interface PatchReceiptVerification {
  readonly valid: boolean
  readonly reasons: readonly string[]
}

interface PatchReceiptCodec {
  readonly build: (input: BuildPatchVerdictReceiptInput) => PatchVerdictReceipt
  readonly verify: (
    receipt: PatchVerdictReceipt,
    expectedRequiredChecks: readonly string[]
  ) => PatchReceiptVerification
}

interface PatchBashOperationsOptions {
  readonly sandbox: LocalBashSandboxMode
  readonly failClosed: boolean
  readonly denyNetwork: boolean
  readonly inheritEnv: false
}

type PatchBashOperationsFactory = (options: PatchBashOperationsOptions) => BashOperations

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
  readonly verifyCommand?: string
  readonly verifyTimeoutMs?: number
  readonly verifySandboxMode?: LocalBashSandboxMode
  readonly verifySandboxFailClosed?: boolean
  readonly verifyDenyNetwork?: boolean
  readonly requiredChecks?: readonly string[]
  readonly scenarioId?: string
  /** Persist the verified decision while the workspace lock and rollback snapshot are still held. */
  readonly persistMerge?: () => Promise<void>
  readonly gitExecutable?: string
  readonly now?: () => number
  readonly runVerifyCommand?: (
    command: string,
    cwd: string,
    timeoutMs: number
  ) => Promise<PatchVerifyCommandResult>
  /** Optional incremental added-line anti-cheat scanner injected by host/composition layer. */
  readonly antiCheatScanner?: PatchAntiCheatScanner
  /** Optional verdict receipt builder/verifier injected by host/composition layer. */
  readonly receiptCodec?: PatchReceiptCodec
  /** Optional hardened OS-sandbox Bash operations factory injected by host/composition layer. */
  readonly bashOperationsFactory?: PatchBashOperationsFactory
}

type PatchTransactionFailureStage =
  | 'extract_security_gate'
  | 'base_currency_check'
  | 'backup_snapshot'
  | 'apply_failed'
  | 'verify_failed'
  | 'receipt_invalid'

type PatchTransactionResult =
  | {
      readonly committed: true
      readonly rolledBack: false
      readonly stage: 'committed'
      readonly appliedFiles: readonly string[]
      readonly addedFiles: readonly string[]
      readonly modifiedFiles: readonly string[]
      readonly deletedFiles: readonly string[]
      readonly receipt: PatchVerdictReceipt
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
      readonly antiCheatViolations?: readonly PatchAntiCheatViolation[]
      readonly verifyResult?: PatchVerifyCommandResult
      readonly worktreePreserved: true
    }

export {
  DEFAULT_VERIFY_TIMEOUT_MS,
  type BuildPatchVerdictReceiptInput,
  type ExecutePatchTransactionInput,
  type PatchAntiCheatScanner,
  type PatchAntiCheatViolation,
  type PatchBashOperationsFactory,
  type PatchBashOperationsOptions,
  type PatchReceiptCheck,
  type PatchReceiptCodec,
  type PatchReceiptVerification,
  type PatchTransactionFailureStage,
  type PatchTransactionResult,
  type PatchVerdictCheckStatus,
  type PatchVerdictOutcome,
  type PatchVerdictReceipt,
  type PatchVerifyCommandResult
}
