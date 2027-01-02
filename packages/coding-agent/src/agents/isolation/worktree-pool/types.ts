import * as z from 'zod'
import type { ActiveBashSandbox } from '../../../ports/tool-contract'
import type { HardenedLocalBashOperationsOptions } from '../../../tools/operations/bash'
import type { LocalBashSandboxMode } from '../../../tools/operations/types'
import type { FileLeaseRegistry } from '../file-leases'
import type { ExecutePatchTransactionInput } from '../patch-transaction/types'
import type { GitWorktreeMeta } from './hash'

const DEFAULT_MAX_ACTIVE_WORKTREES = 8
const DEFAULT_MAX_STANDBY_WORKTREES = 4
const META_FILE_SUFFIX = '.meta.json'
const STANDBY_META_FILE_SUFFIX = '.standby.json'

type WorktreeLeaseLifecycleState = 'active' | 'ready_for_merge'

const WorktreeMetadataSchema = z.strictObject({
  entryId: z.string().min(1),
  runId: z.string().min(1),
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
  /** Optional leased paths recorded alongside the worktree for manual merge validation. */
  readonly ownedPaths?: readonly string[]
  /** Optional denied read paths merged with pool defaults when processing `.worktreeinclude`. */
  readonly deniedReadPaths?: readonly string[]
}

interface WorktreeLease extends Readonly<WorktreeMetadata> {
  readonly baseFileHashes: ReadonlyMap<string, string>
  readonly state: WorktreeLeaseLifecycleState
  readonly ownedPaths?: readonly string[]
  readonly includedPaths?: readonly string[]
  /** Original host restrictions plus their workspace-relative counterparts. */
  readonly deniedReadPaths?: readonly string[]
  /** Workspace-relative paths synced from dirty main working tree or `.worktreeinclude` at acquisition. */
  readonly overlayPaths?: ReadonlySet<string>
  /** Git worktree metadata enabling O(|touched|) diff extraction without global registries. */
  readonly gitWorktreeMeta?: GitWorktreeMeta
  /** True when `deniedReadPaths` forced a filtered directory copy that must never enter warm standby. */
  readonly isRestrictedCopy?: boolean
}

type WorktreeMergeOptions = Omit<
  ExecutePatchTransactionInput,
  'mainCwd' | 'worktreePath' | 'baseFileHashes'
> & {
  /** Set false to let the caller release file leases and clean up after worker settlement. */
  readonly cleanupOnCommit?: boolean
  /** Release external file leases during automatic cleanup after a successful commit. */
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
  type WorktreeAcquireOptions,
  type WorktreeLease,
  type WorktreeLeaseLifecycleState,
  type WorktreeMergeOptions,
  type WorktreeMetadata,
  WorktreeMetadataSchema,
  type WorktreePoolOptions,
  type WorktreeProtectedPaths,
  type WorktreePruneReport,
  type WorktreeWorkerBashOperationsOptions,
  type WritableWorkerSandboxSupportOptions
}
