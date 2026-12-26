import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  FileLeaseRegistry,
  inspectWorktreeDiff,
  type PatchTransactionResult,
  redactSecrets,
  type WorktreeDiffResult,
  type WorktreeMergeOptions,
  WorktreePool,
  type WorktreePoolOptions
} from '@mico/coding-agent'

const DEFAULT_STALE_WORKTREE_MAX_AGE_MS = 24 * 60 * 60 * 1_000

interface WorktreeManagerOptions {
  readonly poolRootDir?: string
  readonly gitExecutable?: string
  readonly maxActiveWorktrees?: number
  readonly deniedReadPaths?: readonly string[]
  readonly staleWorktreeMaxAgeMs?: number
  readonly now?: () => number
}

interface WorkspaceIsolationResources {
  readonly canonicalCwd: string
  readonly worktreePool: WorktreePool
  readonly fileLeases: FileLeaseRegistry
}

function canonicalizeWorkspaceCwd(cwd: string): string {
  const resolved = resolve(cwd)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function resolveWorkspacePoolRootDir(
  basePoolRootDir: string | undefined,
  canonicalCwd: string
): string | undefined {
  if (!basePoolRootDir) return undefined
  const hash = createHash('sha256').update(canonicalCwd).digest('hex').slice(0, 16)
  return join(resolve(basePoolRootDir), hash)
}

/**
 * Owns per-canonical-workspace `WorktreePool` and `FileLeaseRegistry` instances for
 * isolated writable subagents, redacting secrets on diff inspection and cleaning up
 * all active worktrees on host shutdown.
 */
class WorktreeManager {
  readonly #options: WorktreeManagerOptions
  readonly #staleWorktreeMaxAgeMs: number
  readonly #workspaces = new Map<string, WorkspaceIsolationResources>()

  constructor(options: WorktreeManagerOptions = {}) {
    this.#options = options
    this.#staleWorktreeMaxAgeMs = options.staleWorktreeMaxAgeMs ?? DEFAULT_STALE_WORKTREE_MAX_AGE_MS
  }

  forWorkspace(cwd: string): WorkspaceIsolationResources {
    const canonicalCwd = canonicalizeWorkspaceCwd(cwd)
    const existing = this.#workspaces.get(canonicalCwd)
    if (existing) return existing

    const fileLeases = new FileLeaseRegistry()
    const poolOptions: WorktreePoolOptions = {
      mainCwd: canonicalCwd,
      fileLeases,
      poolRootDir: resolveWorkspacePoolRootDir(this.#options.poolRootDir, canonicalCwd),
      gitExecutable: this.#options.gitExecutable,
      maxActiveWorktrees: this.#options.maxActiveWorktrees,
      deniedReadPaths: this.#options.deniedReadPaths,
      now: this.#options.now
    }
    const worktreePool = new WorktreePool(poolOptions)
    const resources: WorkspaceIsolationResources = {
      canonicalCwd,
      worktreePool,
      fileLeases
    }
    this.#workspaces.set(canonicalCwd, resources)
    return resources
  }

  async pruneStaleForWorkspace(cwd: string, maxAgeMs = this.#staleWorktreeMaxAgeMs): Promise<void> {
    const { worktreePool } = this.forWorkspace(cwd)
    await worktreePool.pruneStaleWorktrees(maxAgeMs)
  }

  async diff(
    cwd: string,
    workerId: string,
    filePath?: string,
    maxDiffBytes?: number
  ): Promise<WorktreeDiffResult> {
    const { worktreePool } = this.forWorkspace(cwd)
    let raw: WorktreeDiffResult
    if (maxDiffBytes !== undefined) {
      const trimmedWorkerId = workerId.trim()
      const lease = worktreePool.get(trimmedWorkerId)
      if (!lease) {
        throw new Error(`No active worktree found for worker "${trimmedWorkerId}".`)
      }
      raw = await inspectWorktreeDiff(lease, { filePath, maxDiffBytes })
    } else {
      raw = await worktreePool.diff(workerId, filePath)
    }
    return {
      ...raw,
      diffText: redactSecrets(raw.diffText).text
    }
  }

  async merge(
    cwd: string,
    workerId: string,
    options?: WorktreeMergeOptions
  ): Promise<PatchTransactionResult> {
    const { worktreePool } = this.forWorkspace(cwd)
    return worktreePool.merge(workerId, options)
  }

  async discard(cwd: string, workerId: string): Promise<boolean> {
    const { worktreePool } = this.forWorkspace(cwd)
    return worktreePool.discard(workerId)
  }

  async cleanupAll(): Promise<void> {
    const entries = [...this.#workspaces.values()]
    this.#workspaces.clear()
    const results = await Promise.allSettled(
      entries.map(async (entry) => {
        try {
          await entry.worktreePool.cleanupAll()
        } finally {
          for (const workerId of entry.fileLeases.listActiveWorkers()) {
            entry.fileLeases.release(workerId)
          }
        }
      })
    )
    const firstRejected = results.find((item) => item.status === 'rejected')
    if (firstRejected?.status === 'rejected') {
      throw firstRejected.reason
    }
  }
}

export {
  canonicalizeWorkspaceCwd,
  DEFAULT_STALE_WORKTREE_MAX_AGE_MS,
  WorktreeManager,
  type WorkspaceIsolationResources,
  type WorktreeManagerOptions
}
