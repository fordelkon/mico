import type {
  ActiveBashSandbox,
  BashOperations,
  LocalBashOperationsOptions,
  LocalBashSandboxMode
} from '@mico/coding-agent/primitives'
import * as z from 'zod'
import type { FileLeaseRegistry } from '../file-leases'
import type {
  ExecutePatchTransactionInput,
  PatchAntiCheatScanner,
  PatchBashOperationsFactory,
  PatchReceiptCodec
} from '../patch-transaction/types'

const DEFAULT_MAX_ACTIVE_WORKTREES = 8
const DEFAULT_MAX_STANDBY_WORKTREES = 4
const META_FILE_SUFFIX = '.meta.json'
const STANDBY_META_FILE_SUFFIX = '.standby.json'

type WorktreeLeaseLifecycleState = 'active' | 'ready_for_merge'

const WorktreeMetadataSchema = z.strictObject({
  entryId: z.string().min(1),
  workerId: z.string().min(1),
  backend: z.enum(['git-worktree', 'copy']),
  mainCwd: z.string().min(1),
  repoRoot: z.string().min(1).nullable(),
  worktreeRoot: z.string().min(1),
  worktreePath: z.string().min(1),
  headSha: z.string().nullable(),
  createdAt: z.number().int().nonnegative()
})
type WorktreeMetadata = z.infer<typeof WorktreeMetadataSchema>

interface WorktreeAcquireOptions {
  /** Retain worktree in `ready_for_merge` after worker completion (used by `mergeMode: 'manual'`). */
  readonly keepAliveOnComplete?: boolean
  /** Optional leased paths recorded alongside the worktree for manual merge validation. */
  readonly ownedPaths?: readonly string[]
  /** Optional denied read paths merged with pool defaults when processing `.worktreeinclude`. */
  readonly deniedReadPaths?: readonly string[]
}

interface WorktreeLease {
  readonly workerId: string
  readonly entryId: string
  readonly backend: 'git-worktree' | 'copy'
  readonly mainCwd: string
  readonly repoRoot: string | null
  readonly worktreeRoot: string
  readonly worktreePath: string
  readonly headSha: string | null
  readonly createdAt: number
  readonly baseFileHashes: ReadonlyMap<string, string>
  readonly keepAliveOnComplete: boolean
  readonly state: WorktreeLeaseLifecycleState
  readonly ownedPaths?: readonly string[]
  readonly includedPaths?: readonly string[]
  /** Original host restrictions plus their workspace-relative counterparts. */
  readonly deniedReadPaths?: readonly string[]
  /** Workspace-relative paths synced from dirty main working tree or `.worktreeinclude` at acquisition. */
  readonly overlayPaths?: ReadonlySet<string>
  /** True when `deniedReadPaths` forced a filtered directory copy that must never enter warm standby. */
  readonly isRestrictedCopy?: boolean
}

type WorktreeMergeOptions = Omit<
  ExecutePatchTransactionInput,
  'mainCwd' | 'worktreePath' | 'baseFileHashes'
> & {
  /** Clean up worktree automatically after a committed patch transaction (default `true`). */
  readonly cleanupOnCommit?: boolean
  /** Optional callback to release external file leases upon commit. */
  readonly releaseLeases?: () => void
}

interface WorktreePoolOptions {
  readonly mainCwd: string
  readonly poolRootDir?: string
  readonly gitExecutable?: string
  readonly maxActiveWorktrees?: number
  readonly maxStandbyWorktrees?: number
  readonly deniedReadPaths?: readonly string[]
  readonly fileLeases?: FileLeaseRegistry
  readonly now?: () => number
  /** Optional default anti-cheat scanner forwarded to `merge()` unless overridden per call. */
  readonly antiCheatScanner?: PatchAntiCheatScanner
  /** Optional default receipt codec forwarded to `merge()` unless overridden per call. */
  readonly receiptCodec?: PatchReceiptCodec
  /** Optional default hardened Bash operations factory forwarded to `merge()` unless overridden per call. */
  readonly bashOperationsFactory?: PatchBashOperationsFactory
}

interface WorktreePruneReport {
  readonly prunedCount: number
  readonly prunedPaths: readonly string[]
  readonly errors: readonly string[]
}

interface WorktreeProtectedPaths {
  readonly worktreeGitFile: string | null
  readonly gitDir: string | null
  readonly commonGitDir: string | null
  readonly protectedPaths: readonly string[]
}

type WorktreeHardenedBashOptions = LocalBashOperationsOptions & {
  /** Preserve a failed resolution when rebuilding local operations from a posture. */
  unavailableBackend?: Exclude<ActiveBashSandbox, 'none'> | 'auto'
  /**
   * When true (default), active OS sandboxes block reads of standard host credential
   * paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.netrc`, `~/.pypirc`,
   * `~/.config/gh`, `~/.docker/config.json`). Set to false to disable.
   */
  denyHostCredentialReads?: boolean
  /**
   * When true (default), Linux `bwrap` masks missing top-level Tier-0 protected files with
   * read-only `/dev/null` stubs and cleans up any created empty mountpoints after exit.
   */
  maskMissingProtectedFiles?: boolean
}

type WorktreeBashOperationsFactory = (options: WorktreeHardenedBashOptions) => BashOperations

interface WorktreeSandboxBackend {
  readonly resolveActiveSandbox: (
    mode: LocalBashSandboxMode,
    hasCustomSpawner?: boolean
  ) => ActiveBashSandbox
  readonly createHardenedBashOperations: WorktreeBashOperationsFactory
}

interface WritableWorkerSandboxSupportOptions {
  readonly sandbox?: LocalBashSandboxMode
  readonly allowUnsandboxed?: boolean
  readonly platform?: NodeJS.Platform
  readonly activeSandbox?: ActiveBashSandbox
  /** Optional OS sandbox backend (e.g., from `@mico/plugin-governance`) for live sandbox detection. */
  readonly sandboxBackend?: Pick<WorktreeSandboxBackend, 'resolveActiveSandbox'>
}

type WorktreeWorkerBashOperationsOptions = Omit<WorktreeHardenedBashOptions, 'inheritEnv'> & {
  /** Optional default timeout in milliseconds for worker Bash tool calls when `timeout` is omitted. */
  readonly defaultTimeoutMs?: number
  /** Optional OS sandbox backend providing sandbox detection and hardened Bash operations. */
  readonly sandboxBackend?: WorktreeSandboxBackend
}

export {
  DEFAULT_MAX_ACTIVE_WORKTREES,
  DEFAULT_MAX_STANDBY_WORKTREES,
  META_FILE_SUFFIX,
  STANDBY_META_FILE_SUFFIX,
  WorktreeMetadataSchema,
  type WorktreeAcquireOptions,
  type WorktreeBashOperationsFactory,
  type WorktreeHardenedBashOptions,
  type WorktreeLease,
  type WorktreeLeaseLifecycleState,
  type WorktreeMergeOptions,
  type WorktreeMetadata,
  type WorktreePoolOptions,
  type WorktreeProtectedPaths,
  type WorktreePruneReport,
  type WorktreeSandboxBackend,
  type WorktreeWorkerBashOperationsOptions,
  type WritableWorkerSandboxSupportOptions
}
