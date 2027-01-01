import * as z from 'zod'
import type { ActiveBashSandbox } from '../../../ports/tool-contract'
import type { HardenedLocalBashOperationsOptions } from '../../../tools/operations/process/bash'
import type { LocalBashSandboxMode } from '../../../tools/operations/types'
import type { FileLeaseRegistry } from '../file-leases'
import type { ExecutePatchTransactionInput } from '../patch-transaction/types'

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

interface WritableWorkerSandboxSupportOptions {
  readonly sandbox?: LocalBashSandboxMode
  readonly allowUnsandboxed?: boolean
  readonly platform?: NodeJS.Platform
  readonly activeSandbox?: ActiveBashSandbox
}

type WorktreeWorkerBashOperationsOptions = Omit<
  HardenedLocalBashOperationsOptions,
  'inheritEnv'
> & {
  /** Optional default timeout in milliseconds for worker Bash tool calls when `timeout` is omitted. */
  readonly defaultTimeoutMs?: number
}

export {
  DEFAULT_MAX_ACTIVE_WORKTREES,
  DEFAULT_MAX_STANDBY_WORKTREES,
  META_FILE_SUFFIX,
  STANDBY_META_FILE_SUFFIX,
  WorktreeMetadataSchema,
  type WorktreeAcquireOptions,
  type WorktreeLease,
  type WorktreeLeaseLifecycleState,
  type WorktreeMergeOptions,
  type WorktreeMetadata,
  type WorktreePoolOptions,
  type WorktreeProtectedPaths,
  type WorktreePruneReport,
  type WorktreeWorkerBashOperationsOptions,
  type WritableWorkerSandboxSupportOptions
}
