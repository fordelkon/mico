import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import {
  buildHardenedGitEnv,
  isSensitiveCredentialPath,
  prepareWorkspaceReadDenials,
  runGit,
  WorkspaceSnapshotStore
} from '@mico/coding-agent/primitives'
import type { FileLeaseRegistry } from '../file-leases'
import {
  executePatchTransaction,
  registerWorkspaceSnapshotStore,
  unregisterWorkspaceSnapshotStore
} from '../patch-transaction/transaction'
import type {
  ExecutePatchTransactionInput,
  PatchAntiCheatScanner,
  PatchBashOperationsFactory,
  PatchReceiptCodec,
  PatchTransactionResult
} from '../patch-transaction/types'
import { inspectWorktreeDiff, type WorktreeDiffResult } from './diff'
import {
  computeWorkspaceFileHashes,
  copyWorkspaceEntry,
  copyWorkspaceTree,
  DEFAULT_IO_CONCURRENCY,
  hashEntry,
  hasIgnoredSegment,
  mapConcurrent,
  registerGitWorktreeMetadata,
  sanitizeSegment,
  toSubpathRelative,
  unregisterGitWorktreeMetadata,
  walkWorkspaceFiles
} from './hash'
import {
  DEFAULT_MAX_ACTIVE_WORKTREES,
  DEFAULT_MAX_STANDBY_WORKTREES,
  META_FILE_SUFFIX,
  STANDBY_META_FILE_SUFFIX,
  type WorktreeAcquireOptions,
  type WorktreeLease,
  type WorktreeMergeOptions,
  type WorktreeMetadata,
  WorktreeMetadataSchema,
  type WorktreePoolOptions,
  type WorktreePruneReport
} from './types'
import {
  applyWorktreeInclude,
  discoverGitignoredCandidates,
  parseWorktreeIncludeLines,
  rulesReferenceNodeModules,
  WORKTREE_INCLUDE_FILENAME
} from './worktree-include'

const MAX_CLEAN_HEAD_CACHE_ENTRIES = 8

const repoGitAdminLocks = new Map<string, Promise<void>>()
const cleanHeadHashesCache = new Map<string, ReadonlyMap<string, string>>()
const inflightCleanHeadHashes = new Map<string, Promise<ReadonlyMap<string, string>>>()

function normalizeRepoLockKey(repoRoot: string): string {
  const resolved = resolve(repoRoot)
  return process.platform === 'darwin' || process.platform === 'win32'
    ? resolved.toLowerCase()
    : resolved
}

/**
 * Serializes Git worktree administrative operations (`worktree add/move/remove/prune`)
 * per canonical `repoRoot` so concurrent batch acquisitions never race on `.git/config.lock`
 * or silently degrade to full-directory copies.
 */
async function withRepoGitAdminLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizeRepoLockKey(repoRoot)
  const previous = repoGitAdminLocks.get(key) ?? Promise.resolve()
  const current = Promise.withResolvers<void>()
  repoGitAdminLocks.set(key, current.promise)
  await previous
  try {
    return await fn()
  } finally {
    current.resolve()
    if (repoGitAdminLocks.get(key) === current.promise) {
      repoGitAdminLocks.delete(key)
    }
  }
}

function getCleanHeadCacheKey(repoRoot: string, headSha: string, subpath: string): string {
  return `${normalizeRepoLockKey(repoRoot)}\0${headSha}\0${subpath}`
}

function rememberCleanHeadHashes(key: string, hashes: ReadonlyMap<string, string>): void {
  cleanHeadHashesCache.delete(key)
  cleanHeadHashesCache.set(key, hashes)
  if (cleanHeadHashesCache.size > MAX_CLEAN_HEAD_CACHE_ENTRIES) {
    const oldest = cleanHeadHashesCache.keys().next().value
    if (oldest !== undefined) cleanHeadHashesCache.delete(oldest)
  }
}

interface StandbyWorktreeEntry {
  readonly standbyId: string
  readonly repoRoot: string
  readonly worktreeRoot: string
  readonly headSha: string | null
  readonly createdAt: number
}

interface SharedMainWorkspaceInspection {
  readonly gitInfo: GitRepoInfo | null
  readonly dirtyPaths: PorcelainDirtyPaths | null
  readonly gitignoredCandidatesNoNodeModules: readonly string[] | null
}

interface PorcelainDirtyPaths {
  readonly syncPaths: readonly string[]
  readonly deletePaths: readonly string[]
}

interface WorktreeDecision {
  readonly lease: WorktreeLease
  readonly merge: (options: WorktreeMergeOptions) => Promise<PatchTransactionResult>
  readonly discard: (
    releaseLeases?: () => void,
    persistDiscard?: () => Promise<void>
  ) => Promise<boolean>
}

function parsePorcelainV1Z(output: string): PorcelainDirtyPaths {
  const syncSet = new Set<string>()
  const deleteSet = new Set<string>()
  const tokens = output.split('\0')
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]
    index += 1
    if (token.length < 4) continue
    const x = token[0]
    const y = token[1]
    const path = token.slice(3)
    if (!path) continue
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const oldPath = tokens[index]
      index += 1
      if (oldPath && !hasIgnoredSegment(oldPath)) {
        deleteSet.add(oldPath)
      }
      if (!hasIgnoredSegment(path)) {
        syncSet.add(path)
      }
      continue
    }
    if (hasIgnoredSegment(path)) continue
    if (y === 'D' || x === 'D') {
      deleteSet.add(path)
    } else {
      syncSet.add(path)
    }
  }
  return {
    syncPaths: [...syncSet],
    deletePaths: [...deleteSet]
  }
}

async function syncDirtyFilesIntoWorktree(
  gitExecutable: string,
  repoRoot: string,
  worktreeRoot: string,
  subpath: string,
  precomputedDirty?: PorcelainDirtyPaths | null
): Promise<Set<string>> {
  const dirty =
    precomputedDirty ??
    parsePorcelainV1Z(
      await runGit(gitExecutable, ['status', '--porcelain=v1', '-z', '-uall'], {
        cwd: repoRoot,
        env: buildHardenedGitEnv()
      })
    )
  const { syncPaths, deletePaths } = dirty
  const overlayPaths = new Set<string>()

  const recordOverlay = (repoRelPath: string): void => {
    const subRel = toSubpathRelative(repoRelPath, subpath)
    if (subRel && !hasIgnoredSegment(subRel)) {
      overlayPaths.add(subRel)
    }
  }

  await mapConcurrent(deletePaths, DEFAULT_IO_CONCURRENCY, async (relPath) => {
    recordOverlay(relPath)
    const srcPath = join(repoRoot, relPath)
    const destPath = join(worktreeRoot, relPath)
    try {
      await lstat(srcPath)
      // File exists on disk (e.g., staged delete with restored working file): copy instead.
      await copyWorkspaceEntry(srcPath, destPath)
    } catch {
      await rm(destPath, { recursive: true, force: true })
    }
  })

  await mapConcurrent(syncPaths, DEFAULT_IO_CONCURRENCY, async (relPath) => {
    const srcPath = join(repoRoot, relPath)
    if (isSensitiveCredentialPath(srcPath)) return
    const destPath = join(worktreeRoot, relPath)
    try {
      const info = await lstat(srcPath)
      if (info.isDirectory()) {
        await copyWorkspaceTree(srcPath, destPath, { excludeTier0: true })
        const copiedNested: string[] = []
        await walkWorkspaceFiles(worktreeRoot, destPath, copiedNested)
        for (const nestedRepoRel of copiedNested) {
          recordOverlay(nestedRepoRel)
        }
      } else {
        recordOverlay(relPath)
        await copyWorkspaceEntry(srcPath, destPath)
      }
    } catch {
      recordOverlay(relPath)
      await rm(destPath, { recursive: true, force: true })
    }
  })

  return overlayPaths
}

interface GitRepoInfo {
  readonly repoRoot: string
  readonly headSha: string
  readonly subpath: string
}

async function detectGitRepo(gitExecutable: string, mainCwd: string): Promise<GitRepoInfo | null> {
  const env = buildHardenedGitEnv()
  try {
    const canonicalMain = await realpath(mainCwd)
    const rawRoot = (
      await runGit(gitExecutable, ['rev-parse', '--show-toplevel'], {
        cwd: canonicalMain,
        env
      })
    ).trim()
    if (!rawRoot) return null
    const repoRoot = await realpath(rawRoot)
    const headSha = (
      await runGit(gitExecutable, ['rev-parse', '--verify', 'HEAD'], {
        cwd: repoRoot,
        env
      })
    ).trim()
    if (!headSha) return null
    const subpath = relative(repoRoot, canonicalMain).replaceAll('\\', '/')
    if (subpath.startsWith('..')) return null
    return { repoRoot, headSha, subpath }
  } catch {
    return null
  }
}

async function removeWorktreeOnDisk(
  gitExecutable: string,
  backend: 'git-worktree' | 'copy',
  repoRoot: string | null,
  worktreeRoot: string
): Promise<void> {
  if (backend === 'git-worktree' && repoRoot !== null) {
    await withRepoGitAdminLock(repoRoot, async () => {
      const env = buildHardenedGitEnv()
      try {
        await runGit(gitExecutable, ['worktree', 'remove', '--force', worktreeRoot], {
          cwd: repoRoot,
          env
        })
      } catch {
        await rm(worktreeRoot, { recursive: true, force: true })
        await runGit(gitExecutable, ['worktree', 'prune'], {
          cwd: repoRoot,
          env
        }).catch(() => {})
      }
      // Ensure directory is completely gone even if git left untracked nested artifacts.
      await rm(worktreeRoot, { recursive: true, force: true })
    })
    return
  }
  await rm(worktreeRoot, { recursive: true, force: true })
}

/**
 * Isolated writable worker sandbox pool backed by hardened `git worktree add --detach`
 * (with dirty working-tree sync, `.worktreeinclude` copy, non-mutating diff inspection,
 * manual merge/discard lifecycle, and automatic temp-directory copy fallback for non-Git
 * workspaces) plus a stale/orphan worktree janitor.
 */
class WorktreePool {
  readonly #mainCwd: string
  readonly #poolRootDir: string
  readonly #gitExecutable: string
  readonly #maxActiveWorktrees: number
  readonly #maxStandbyWorktrees: number
  readonly #deniedReadPaths: readonly string[]
  readonly #fileLeases?: FileLeaseRegistry
  readonly #now: () => number
  readonly #antiCheatScanner?: PatchAntiCheatScanner
  readonly #receiptCodec?: PatchReceiptCodec
  readonly #bashOperationsFactory?: PatchBashOperationsFactory
  readonly #active = new Map<string, WorktreeLease>()
  readonly #standby: StandbyWorktreeEntry[] = []
  readonly #decisions = new Map<string, Promise<void>>()
  #inflightInspection?: Promise<SharedMainWorkspaceInspection>
  #snapshotStore?: WorkspaceSnapshotStore
  #cleaning = false

  constructor(options: WorktreePoolOptions) {
    this.#mainCwd = resolve(options.mainCwd)
    this.#poolRootDir = resolve(
      options.poolRootDir ?? join(tmpdir(), 'mico-worktree-pool', sanitizeSegment(this.#mainCwd))
    )
    this.#gitExecutable = options.gitExecutable ?? 'git'
    this.#maxActiveWorktrees = Math.max(
      1,
      Math.floor(options.maxActiveWorktrees ?? DEFAULT_MAX_ACTIVE_WORKTREES)
    )
    this.#maxStandbyWorktrees = Math.max(
      0,
      Math.floor(options.maxStandbyWorktrees ?? DEFAULT_MAX_STANDBY_WORKTREES)
    )
    this.#deniedReadPaths = options.deniedReadPaths ?? []
    this.#fileLeases = options.fileLeases
    this.#now = options.now ?? (() => Date.now())
    this.#antiCheatScanner = options.antiCheatScanner
    this.#receiptCodec = options.receiptCodec
    this.#bashOperationsFactory = options.bashOperationsFactory
  }

  get poolRootDir(): string {
    return this.#poolRootDir
  }

  get standbyCount(): number {
    return this.#standby.length
  }

  get antiCheatScanner(): PatchAntiCheatScanner | undefined {
    return this.#antiCheatScanner
  }

  private ensureSnapshotStore(): void {
    if (this.#snapshotStore !== undefined) return
    this.#snapshotStore = new WorkspaceSnapshotStore(this.#mainCwd, {
      gitExecutable: this.#gitExecutable
    })
    registerWorkspaceSnapshotStore(this.#mainCwd, this.#snapshotStore)
  }

  /**
   * Coalesces concurrent `mainCwd` Git discovery (`rev-parse`, `status --porcelain`, and
   * `.worktreeinclude` gitignored candidate discovery) across an `N`-worker batch while
   * clearing immediately upon completion so later sequential acquisitions always read fresh state.
   */
  private inspectMainWorkspace(): Promise<SharedMainWorkspaceInspection> {
    if (this.#inflightInspection !== undefined) {
      return this.#inflightInspection
    }
    const promise = (async (): Promise<SharedMainWorkspaceInspection> => {
      const gitInfo = await detectGitRepo(this.#gitExecutable, this.#mainCwd)
      if (gitInfo === null) {
        return {
          gitInfo: null,
          dirtyPaths: null,
          gitignoredCandidatesNoNodeModules: null
        }
      }
      const env = buildHardenedGitEnv()
      const [porcelain, includeText] = await Promise.all([
        runGit(this.#gitExecutable, ['status', '--porcelain=v1', '-z', '-uall'], {
          cwd: gitInfo.repoRoot,
          env
        }).catch(() => null),
        readFile(join(this.#mainCwd, WORKTREE_INCLUDE_FILENAME), 'utf8').catch(() => null)
      ])
      let gitignoredCandidatesNoNodeModules: readonly string[] | null = null
      if (includeText !== null) {
        const rules = parseWorktreeIncludeLines(includeText)
        if (rules.some((rule) => !rule.negated) && !rulesReferenceNodeModules(rules)) {
          gitignoredCandidatesNoNodeModules = await discoverGitignoredCandidates(
            this.#mainCwd,
            this.#gitExecutable,
            false
          )
        }
      }
      return {
        gitInfo,
        dirtyPaths: porcelain !== null ? parsePorcelainV1Z(porcelain) : null,
        gitignoredCandidatesNoNodeModules
      }
    })().finally(() => {
      if (this.#inflightInspection === promise) {
        this.#inflightInspection = undefined
      }
    })
    this.#inflightInspection = promise
    return promise
  }

  private async getOrComputeCleanHeadHashes(
    gitInfo: GitRepoInfo,
    cleanWorktreePath: string
  ): Promise<ReadonlyMap<string, string>> {
    const cacheKey = getCleanHeadCacheKey(gitInfo.repoRoot, gitInfo.headSha, gitInfo.subpath)
    const cached = cleanHeadHashesCache.get(cacheKey)
    if (cached !== undefined) {
      cleanHeadHashesCache.delete(cacheKey)
      cleanHeadHashesCache.set(cacheKey, cached)
      return cached
    }
    const existingInflight = inflightCleanHeadHashes.get(cacheKey)
    if (existingInflight !== undefined) {
      return existingInflight
    }
    const computePromise = computeWorkspaceFileHashes(cleanWorktreePath)
      .then((computed): ReadonlyMap<string, string> => {
        rememberCleanHeadHashes(cacheKey, computed)
        return computed
      })
      .finally(() => {
        if (inflightCleanHeadHashes.get(cacheKey) === computePromise) {
          inflightCleanHeadHashes.delete(cacheKey)
        }
      })
    inflightCleanHeadHashes.set(cacheKey, computePromise)
    return computePromise
  }

  private async tryCheckoutFromStandby(
    gitInfo: GitRepoInfo,
    worktreeRoot: string
  ): Promise<boolean> {
    const index = this.#standby.findIndex(
      (entry) => normalizeRepoLockKey(entry.repoRoot) === normalizeRepoLockKey(gitInfo.repoRoot)
    )
    if (index < 0) return false
    const [standby] = this.#standby.splice(index, 1)
    const standbyMetaPath = join(
      this.#poolRootDir,
      `${standby.standbyId}${STANDBY_META_FILE_SUFFIX}`
    )
    try {
      await withRepoGitAdminLock(gitInfo.repoRoot, async () => {
        const env = buildHardenedGitEnv()
        await runGit(
          this.#gitExecutable,
          ['worktree', 'move', standby.worktreeRoot, worktreeRoot],
          {
            cwd: gitInfo.repoRoot,
            env
          }
        )
        await rm(standbyMetaPath, { force: true }).catch(() => {})
        await runGit(this.#gitExecutable, ['reset', '--hard', gitInfo.headSha], {
          cwd: worktreeRoot,
          env
        })
        await runGit(this.#gitExecutable, ['clean', '-ffd'], {
          cwd: worktreeRoot,
          env
        })
      })
      return true
    } catch {
      await rm(standbyMetaPath, { force: true }).catch(() => {})
      await removeWorktreeOnDisk(
        this.#gitExecutable,
        'git-worktree',
        standby.repoRoot,
        standby.worktreeRoot
      ).catch(() => {})
      await removeWorktreeOnDisk(
        this.#gitExecutable,
        'git-worktree',
        gitInfo.repoRoot,
        worktreeRoot
      ).catch(() => {})
      return false
    }
  }

  /**
   * Acquires a fresh isolated writable worktree for `workerId`, syncing any dirty files
   * and `.worktreeinclude` matches from `mainCwd` and recording `baseFileHashes` for
   * Stage-2 PlanFence verification.
   */
  async acquire(workerId: string, options: WorktreeAcquireOptions = {}): Promise<WorktreeLease> {
    const trimmedWorkerId = workerId.trim()
    if (!trimmedWorkerId) {
      throw new Error('Worktree acquisition requires a non-empty workerId.')
    }
    if (this.#active.has(trimmedWorkerId) || this.isDeciding(trimmedWorkerId)) {
      throw new Error(`Worker "${trimmedWorkerId}" already holds an active worktree.`)
    }
    if (this.#active.size >= this.#maxActiveWorktrees) {
      throw new Error(
        `Worktree pool limit reached (${this.#active.size}/${this.#maxActiveWorktrees}). Clean up finished worktrees before creating new ones.`
      )
    }

    const deniedReadPaths = [
      ...new Set([...this.#deniedReadPaths, ...(options.deniedReadPaths ?? [])])
    ]
    const restrictions = deniedReadPaths.length
      ? await prepareWorkspaceReadDenials(this.#mainCwd, deniedReadPaths)
      : undefined
    await mkdir(this.#poolRootDir, { recursive: true })
    const entryId = `${sanitizeSegment(trimmedWorkerId)}-${randomUUID().slice(0, 8)}`
    const worktreeRoot = join(this.#poolRootDir, entryId)
    const createdAt = Math.max(0, Math.floor(this.#now()))

    const inspection = await this.inspectMainWorkspace()
    const { gitInfo } = inspection
    let backend: 'git-worktree' | 'copy' = 'copy'
    let repoRoot: string | null = null
    let headSha: string | null = null
    let worktreePath = worktreeRoot
    let cleanHeadHashes: ReadonlyMap<string, string> | undefined
    let dirtyOverlayPaths = new Set<string>()
    const isRestrictedCopy = Boolean(
      restrictions &&
        (restrictions.relativePaths.length ||
          (gitInfo && restrictions.appliesWithin(gitInfo.repoRoot)))
    )

    if (isRestrictedCopy) {
      // A full Git checkout would materialize denied tracked files before filtering.
      // Keep Git's ignore rules for the copy, and let .worktreeinclude opt in files separately.
      let includedFiles: Set<string> | undefined
      if (gitInfo) {
        const listed = await runGit(
          this.#gitExecutable,
          ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
          { cwd: this.#mainCwd, env: buildHardenedGitEnv() }
        )
        includedFiles = new Set(listed.split('\0'))
      }
      await copyWorkspaceTree(this.#mainCwd, worktreeRoot, {
        excludes: restrictions!.excludes,
        includedFiles,
        excludeTier0: true
      })
    } else if (gitInfo !== null) {
      try {
        const reusedStandby = await this.tryCheckoutFromStandby(gitInfo, worktreeRoot)
        if (!reusedStandby) {
          await withRepoGitAdminLock(gitInfo.repoRoot, async () => {
            const env = buildHardenedGitEnv()
            await runGit(
              this.#gitExecutable,
              ['worktree', 'add', '--detach', '--force', worktreeRoot, gitInfo.headSha],
              {
                cwd: gitInfo.repoRoot,
                env
              }
            )
          })
        }
        backend = 'git-worktree'
        repoRoot = gitInfo.repoRoot
        headSha = gitInfo.headSha
        worktreePath = gitInfo.subpath ? join(worktreeRoot, gitInfo.subpath) : worktreeRoot

        // Capture clean HEAD baseline hashes once per `(repoRoot, headSha, subpath)` before
        // overlaying dirty working-tree files so sibling workers share the clean baseline in O(1).
        cleanHeadHashes = await this.getOrComputeCleanHeadHashes(gitInfo, worktreePath)
        dirtyOverlayPaths = await syncDirtyFilesIntoWorktree(
          this.#gitExecutable,
          gitInfo.repoRoot,
          worktreeRoot,
          gitInfo.subpath,
          inspection.dirtyPaths
        )
      } catch {
        // Fall back transparently to an isolated directory copy if git worktree creation fails.
        await removeWorktreeOnDisk(
          this.#gitExecutable,
          'git-worktree',
          gitInfo.repoRoot,
          worktreeRoot
        ).catch(() => {})
        await copyWorkspaceTree(this.#mainCwd, worktreeRoot, { excludeTier0: true })
        backend = 'copy'
        repoRoot = null
        headSha = null
        worktreePath = worktreeRoot
        cleanHeadHashes = undefined
        dirtyOverlayPaths = new Set()
      }
    } else {
      await copyWorkspaceTree(this.#mainCwd, worktreeRoot, { excludeTier0: true })
    }

    const includeResult = await applyWorktreeInclude({
      mainCwd: this.#mainCwd,
      worktreePath,
      backend: gitInfo ? 'git-worktree' : backend,
      repoRoot: gitInfo?.repoRoot ?? repoRoot,
      gitExecutable: this.#gitExecutable,
      deniedReadPaths,
      prediscoveredGitignoredCandidates: inspection.gitignoredCandidatesNoNodeModules
    })

    const overlayPaths = new Set<string>(dirtyOverlayPaths)
    for (const copiedPath of includeResult.copiedPaths) {
      if (!hasIgnoredSegment(copiedPath)) {
        overlayPaths.add(copiedPath)
      }
    }

    // Snapshot baseFileHashes from the freshly initialized worktree so gitignored files
    // absent from the worktree do not appear as phantom deletions in diffs or PlanFence,
    // while every file present in the worktree (tracked, dirty, and .worktreeinclude) has
    // its exact initial hash recorded.
    let baseFileHashes: Map<string, string>
    if (backend === 'git-worktree' && cleanHeadHashes !== undefined) {
      baseFileHashes = new Map(cleanHeadHashes)
      if (overlayPaths.size > 0) {
        const overlayList = [...overlayPaths]
        const overlayDigests = await mapConcurrent(overlayList, DEFAULT_IO_CONCURRENCY, (relPath) =>
          hashEntry(join(worktreePath, relPath))
        )
        for (let i = 0; i < overlayList.length; i += 1) {
          const relPath = overlayList[i]
          const digest = overlayDigests[i]
          if (digest !== null) {
            baseFileHashes.set(relPath, digest)
          } else {
            baseFileHashes.delete(relPath)
            const dirPrefix = `${relPath}/`
            for (const existingKey of baseFileHashes.keys()) {
              if (existingKey.startsWith(dirPrefix)) {
                baseFileHashes.delete(existingKey)
              }
            }
          }
        }
      }
      registerGitWorktreeMetadata(worktreePath, {
        gitExecutable: this.#gitExecutable,
        worktreeRoot,
        worktreePath,
        subpath: gitInfo?.subpath ?? '',
        overlayPaths
      })
    } else {
      baseFileHashes = await computeWorkspaceFileHashes(worktreePath)
    }

    this.ensureSnapshotStore()

    const metadata: WorktreeMetadata = {
      entryId,
      workerId: trimmedWorkerId,
      backend,
      mainCwd: this.#mainCwd,
      repoRoot,
      worktreeRoot,
      worktreePath,
      headSha,
      createdAt
    }
    await writeFile(
      join(this.#poolRootDir, `${entryId}${META_FILE_SUFFIX}`),
      JSON.stringify(metadata, null, 2),
      'utf8'
    )

    const lease: WorktreeLease = {
      workerId: trimmedWorkerId,
      entryId,
      backend,
      mainCwd: this.#mainCwd,
      repoRoot,
      worktreeRoot,
      worktreePath,
      headSha,
      createdAt,
      baseFileHashes,
      keepAliveOnComplete: options.keepAliveOnComplete === true,
      state: 'active',
      deniedReadPaths: [...new Set([...deniedReadPaths, ...(restrictions?.relativePaths ?? [])])],
      ownedPaths: options.ownedPaths !== undefined ? [...options.ownedPaths] : undefined,
      includedPaths: includeResult.copiedPaths.length > 0 ? includeResult.copiedPaths : undefined,
      overlayPaths,
      isRestrictedCopy
    }
    this.#active.set(trimmedWorkerId, lease)
    return lease
  }

  get(workerId: string): WorktreeLease | undefined {
    return this.#active.get(workerId.trim())
  }

  listActive(): readonly WorktreeLease[] {
    return [...this.#active.values()]
  }

  isDeciding(workerId: string): boolean {
    return this.#decisions.has(workerId.trim())
  }

  /** Reserve one lease across asynchronous review, persistence and cleanup.
   * A queued decision could otherwise act on a later generation of this worker. */
  async withDecision<T>(
    workerId: string,
    decide: (decision: WorktreeDecision) => Promise<T>
  ): Promise<T> {
    const id = workerId.trim()
    if (this.#cleaning || this.isDeciding(id)) {
      throw new Error('A worktree decision is in progress. Wait for it to finish.')
    }
    const lease = this.#active.get(id)
    if (!lease) throw new Error('This worktree is no longer available. Refresh the worker list.')
    const done = Promise.withResolvers<void>()
    this.#decisions.set(id, done.promise)
    let used = false
    const claim = () => {
      if (used || this.#decisions.get(id) !== done.promise || this.#active.get(id) !== lease) {
        throw new Error('This worktree has changed. Review it again before continuing.')
      }
      used = true
    }
    try {
      return await decide({
        lease,
        merge: async (options) => {
          claim()
          return this.mergeLease(lease, options)
        },
        discard: async (releaseLeases, persistDiscard) => {
          claim()
          await persistDiscard?.()
          releaseLeases?.()
          this.#fileLeases?.release(id)
          return persistDiscard ? this.removeRecordedLease(lease) : this.removeLease(lease)
        }
      })
    } finally {
      this.#decisions.delete(id)
      done.resolve()
    }
  }

  /**
   * Transitions an active worktree to `ready_for_merge` (keeping the worktree and leases alive
   * for manual review, diff inspection, explicit merge, or discard).
   */
  markReadyForMerge(workerId: string): WorktreeLease | undefined {
    const trimmedWorkerId = workerId.trim()
    const existing = this.#active.get(trimmedWorkerId)
    if (!existing) return undefined
    const updated: WorktreeLease = {
      ...existing,
      keepAliveOnComplete: true,
      state: 'ready_for_merge'
    }
    this.#active.set(trimmedWorkerId, updated)
    return updated
  }

  /**
   * Non-mutating diff inspection against the worktree's `baseFileHashes` without touching `mainCwd`.
   */
  async diff(workerId: string, filePath?: string): Promise<WorktreeDiffResult> {
    const trimmedWorkerId = workerId.trim()
    const lease = this.#active.get(trimmedWorkerId)
    if (!lease) {
      throw new Error(`No active worktree found for worker "${trimmedWorkerId}".`)
    }
    return inspectWorktreeDiff(lease, filePath !== undefined ? { filePath } : undefined)
  }

  /**
   * Merges a worker's isolated worktree changes into `mainCwd` via `executePatchTransaction`.
   * Releases leases and cleans up the worktree on commit (unless `cleanupOnCommit === false`).
   * Preserves the worktree on rejection/rollback for post-mortem inspection or discard.
   */
  async merge(
    workerId: string,
    patchOptions: WorktreeMergeOptions = {}
  ): Promise<PatchTransactionResult> {
    return this.withDecision(workerId, (decision) => decision.merge(patchOptions))
  }

  private async mergeLease(
    lease: WorktreeLease,
    patchOptions: WorktreeMergeOptions
  ): Promise<PatchTransactionResult> {
    const { cleanupOnCommit = true, releaseLeases, ...txOptions } = patchOptions
    const ownedPaths = txOptions.ownedPaths ?? lease.ownedPaths
    const txInput: ExecutePatchTransactionInput = {
      ...txOptions,
      mainCwd: lease.mainCwd,
      worktreePath: lease.worktreePath,
      baseFileHashes: lease.baseFileHashes,
      ownedPaths,
      antiCheatScanner: txOptions.antiCheatScanner ?? this.#antiCheatScanner,
      receiptCodec: txOptions.receiptCodec ?? this.#receiptCodec,
      bashOperationsFactory: txOptions.bashOperationsFactory ?? this.#bashOperationsFactory
    }
    const result = await executePatchTransaction(txInput)
    if (result.committed) {
      this.#inflightInspection = undefined
      releaseLeases?.()
      this.#fileLeases?.release(lease.workerId)
      if (cleanupOnCommit) {
        if (patchOptions.persistMerge) await this.removeRecordedLease(lease)
        else await this.removeLease(lease)
      }
    }
    return result
  }

  /**
   * Explicitly discards a worker's worktree without modifying `mainCwd`, releasing held leases
   * and removing the worktree from disk.
   */
  async discard(workerId: string, releaseLeases?: () => void): Promise<boolean> {
    if (!this.get(workerId)) return false
    return this.withDecision(workerId, (decision) => decision.discard(releaseLeases))
  }

  /** Cleans up and unregisters the worktree belonging to `workerId`. */
  async cleanup(workerId: string): Promise<boolean> {
    const trimmedWorkerId = workerId.trim()
    if (this.isDeciding(trimmedWorkerId)) {
      throw new Error('A worktree decision is in progress. Wait for it to finish.')
    }
    const lease = this.#active.get(trimmedWorkerId)
    if (!lease) return false
    return this.removeLease(lease)
  }

  private async tryRecycleToStandby(lease: WorktreeLease): Promise<boolean> {
    if (
      this.#cleaning ||
      this.#maxStandbyWorktrees <= 0 ||
      this.#standby.length >= this.#maxStandbyWorktrees ||
      lease.backend !== 'git-worktree' ||
      lease.repoRoot === null ||
      lease.isRestrictedCopy === true
    ) {
      return false
    }
    const repoRoot = lease.repoRoot
    const standbyId = `standby-${randomUUID().slice(0, 8)}`
    const standbyRoot = join(this.#poolRootDir, standbyId)
    const activeMetaPath = join(this.#poolRootDir, `${lease.entryId}${META_FILE_SUFFIX}`)
    const standbyMetaPath = join(this.#poolRootDir, `${standbyId}${STANDBY_META_FILE_SUFFIX}`)

    try {
      if (lease.includedPaths?.length) {
        await mapConcurrent(lease.includedPaths, DEFAULT_IO_CONCURRENCY, (relPath) =>
          rm(join(lease.worktreePath, relPath), { recursive: true, force: true }).catch(() => {})
        )
      }
      const env = buildHardenedGitEnv()
      await runGit(this.#gitExecutable, ['reset', '--hard', 'HEAD'], {
        cwd: lease.worktreeRoot,
        env
      })
      await runGit(this.#gitExecutable, ['clean', '-ffd'], {
        cwd: lease.worktreeRoot,
        env
      })
      // Also strip any gitignored local artifacts left outside tracked tree before standby reuse.
      await runGit(this.#gitExecutable, ['clean', '-ffdX'], {
        cwd: lease.worktreeRoot,
        env
      })

      await withRepoGitAdminLock(repoRoot, async () => {
        await runGit(this.#gitExecutable, ['worktree', 'move', lease.worktreeRoot, standbyRoot], {
          cwd: repoRoot,
          env
        })
      })
      await rm(lease.worktreeRoot, { recursive: true, force: true }).catch(() => {})
      await rm(activeMetaPath, { force: true }).catch(() => {})

      const createdAt = Math.max(0, Math.floor(this.#now()))
      const standbyMeta: WorktreeMetadata = {
        entryId: standbyId,
        workerId: '__standby__',
        backend: 'git-worktree',
        mainCwd: this.#mainCwd,
        repoRoot,
        worktreeRoot: standbyRoot,
        worktreePath: standbyRoot,
        headSha: lease.headSha,
        createdAt
      }
      await writeFile(standbyMetaPath, JSON.stringify(standbyMeta, null, 2), 'utf8')
      this.#standby.push({
        standbyId,
        repoRoot,
        worktreeRoot: standbyRoot,
        headSha: lease.headSha,
        createdAt
      })
      return true
    } catch {
      await rm(standbyMetaPath, { force: true }).catch(() => {})
      return false
    }
  }

  private async removeLease(lease: WorktreeLease): Promise<boolean> {
    this.#active.delete(lease.workerId)
    unregisterGitWorktreeMetadata(lease.worktreePath)
    if (await this.tryRecycleToStandby(lease)) {
      return true
    }
    await removeWorktreeOnDisk(
      this.#gitExecutable,
      lease.backend,
      lease.repoRoot,
      lease.worktreeRoot
    )
    await rm(join(this.#poolRootDir, `${lease.entryId}${META_FILE_SUFFIX}`), {
      force: true
    }).catch(() => {})
    return true
  }

  private async removeRecordedLease(lease: WorktreeLease): Promise<boolean> {
    try {
      return await this.removeLease(lease)
    } catch {
      // The metadata sidecar lets the stale-worktree sweep retry physical cleanup.
      console.warn('A worker decision was saved, but its temporary worktree still needs cleanup.')
      return true
    }
  }

  /** Cleans up all currently active and warm-standby worktrees tracked by this pool. */
  async cleanupAll(): Promise<number> {
    this.#cleaning = true
    try {
      await Promise.all(this.#decisions.values())
      const workers = [...this.#active.keys()]
      let count = 0
      for (const workerId of workers) {
        if (await this.cleanup(workerId)) count += 1
      }
      const standbyEntries = this.#standby.splice(0, this.#standby.length)
      for (const standby of standbyEntries) {
        await removeWorktreeOnDisk(
          this.#gitExecutable,
          'git-worktree',
          standby.repoRoot,
          standby.worktreeRoot
        ).catch(() => {})
        await rm(join(this.#poolRootDir, `${standby.standbyId}${STANDBY_META_FILE_SUFFIX}`), {
          force: true
        }).catch(() => {})
      }
      if (this.#snapshotStore !== undefined) {
        const store = this.#snapshotStore
        this.#snapshotStore = undefined
        unregisterWorkspaceSnapshotStore(this.#mainCwd, store)
        await store.dispose().catch(() => {})
      }
      return count
    } finally {
      this.#cleaning = false
    }
  }

  /**
   * Orphan & stale worktree janitor: scans `poolRootDir` for worktrees older than `maxAgeMs`
   * (including orphans left by crashed processes) and removes them cleanly.
   */
  async pruneStaleWorktrees(maxAgeMs: number): Promise<WorktreePruneReport> {
    const threshold = Math.max(0, Math.floor(maxAgeMs))
    const currentNow = this.#now()
    const prunedPaths: string[] = []
    const errors: string[] = []

    let entries
    try {
      entries = await readdir(this.#poolRootDir, { withFileTypes: true })
    } catch {
      return { prunedCount: 0, prunedPaths, errors }
    }

    const handledDirs = new Set<string>()
    for (const entry of entries) {
      if (!entry.isFile()) continue
      if (entry.name.endsWith(STANDBY_META_FILE_SUFFIX)) {
        const standbyMetaPath = join(this.#poolRootDir, entry.name)
        try {
          const rawText = await readFile(standbyMetaPath, 'utf8')
          const parsed = WorktreeMetadataSchema.safeParse(JSON.parse(rawText))
          if (!parsed.success) {
            await rm(standbyMetaPath, { force: true })
            continue
          }
          const meta = parsed.data
          handledDirs.add(meta.entryId)
          const ageMs = currentNow - meta.createdAt
          if (ageMs < threshold) continue
          const memIdx = this.#standby.findIndex((item) => item.standbyId === meta.entryId)
          if (memIdx >= 0) this.#standby.splice(memIdx, 1)
          await removeWorktreeOnDisk(
            this.#gitExecutable,
            meta.backend,
            meta.repoRoot,
            meta.worktreeRoot
          )
          await rm(standbyMetaPath, { force: true })
        } catch {
          // Best-effort standby cache eviction.
        }
        continue
      }
      if (!entry.name.endsWith(META_FILE_SUFFIX)) continue
      const metaPath = join(this.#poolRootDir, entry.name)
      try {
        const rawText = await readFile(metaPath, 'utf8')
        const parsed = WorktreeMetadataSchema.safeParse(JSON.parse(rawText))
        if (!parsed.success) {
          await rm(metaPath, { force: true })
          continue
        }
        const meta = parsed.data
        handledDirs.add(meta.entryId)
        if (this.isDeciding(meta.workerId)) continue
        const ageMs = currentNow - meta.createdAt
        if (ageMs < threshold) continue

        unregisterGitWorktreeMetadata(meta.worktreePath)
        await removeWorktreeOnDisk(
          this.#gitExecutable,
          meta.backend,
          meta.repoRoot,
          meta.worktreeRoot
        )
        await rm(metaPath, { force: true })
        const activeLease = this.#active.get(meta.workerId)
        if (activeLease?.entryId === meta.entryId) {
          this.#active.delete(meta.workerId)
        }
        prunedPaths.push(meta.worktreeRoot)
      } catch (error) {
        errors.push(
          error instanceof Error
            ? `Failed to prune ${entry.name}: ${error.message}`
            : `Failed to prune ${entry.name}.`
        )
      }
    }

    // Also prune orphan directories lacking a metadata sidecar whose mtime exceeds `maxAgeMs`.
    for (const entry of entries) {
      if (!entry.isDirectory() || handledDirs.has(entry.name)) continue
      const dirPath = join(this.#poolRootDir, entry.name)
      try {
        const info = await stat(dirPath)
        const ageMs = currentNow - info.mtimeMs
        if (ageMs < threshold) continue
        await rm(dirPath, { recursive: true, force: true })
        prunedPaths.push(dirPath)
      } catch (error) {
        errors.push(
          error instanceof Error
            ? `Failed to prune orphan directory ${entry.name}: ${error.message}`
            : `Failed to prune orphan directory ${entry.name}.`
        )
      }
    }

    return {
      prunedCount: prunedPaths.length,
      prunedPaths,
      errors
    }
  }
}

export { WorktreePool, type WorktreeDecision }
