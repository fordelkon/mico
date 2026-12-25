import { createHash, randomUUID } from 'node:crypto'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import * as z from 'zod'
import type { ToolInterceptors } from '../tools/execution/interceptors'
import {
  createLocalBashOperations,
  resolveActiveBashSandbox,
  type HardenedLocalBashOperationsOptions
} from '../tools/operations/bash'
import type {
  ActiveBashSandbox,
  BashOperations,
  LocalBashSandboxMode
} from '../tools/operations/types'
import { buildHardenedGitEnv, CHECKPOINT_IGNORED_DIRS, runGit } from './snapshot'

const DEFAULT_MAX_ACTIVE_WORKTREES = 8
const META_FILE_SUFFIX = '.meta.json'

const BashCommandInputSchema = z.object({
  command: z.string()
})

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
}

interface WorktreePoolOptions {
  readonly mainCwd: string
  readonly poolRootDir?: string
  readonly gitExecutable?: string
  readonly maxActiveWorktrees?: number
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

type WorktreeWorkerBashOperationsOptions = Omit<HardenedLocalBashOperationsOptions, 'inheritEnv'>

async function canonicalizePathIfExists(targetPath: string): Promise<string> {
  const resolved = resolve(targetPath)
  try {
    return await realpath(resolved)
  } catch {
    return resolved
  }
}

function deduplicatePaths(paths: readonly string[]): readonly string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of paths) {
    if (!entry || seen.has(entry)) continue
    seen.add(entry)
    out.push(entry)
  }
  return out
}

function isContainedInDirectory(baseDir: string, candidate: string): boolean {
  const rel = relative(baseDir, candidate)
  return (
    rel === '' ||
    (!rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) &&
      rel !== '..' &&
      !isAbsolute(rel))
  )
}

async function findNearestDotGit(startDir: string): Promise<string | null> {
  let cursor = resolve(startDir)
  for (;;) {
    const candidate = join(cursor, '.git')
    try {
      await lstat(candidate)
      return candidate
    } catch {
      // Walk up until a `.git` pointer/directory is located or root is reached.
    }
    const parent = dirname(cursor)
    if (parent === cursor) return null
    cursor = parent
  }
}

/**
 * Resolves the worktree `.git` pointer file along with its canonical `gitdir`, shared
 * `commondir` (main repository `.git`), and main-repository `.git/hooks` + `.git/config` paths
 * so OS sandboxes and policy guards can close worktree `.git` hook/config escape vectors.
 */
async function resolveWorktreeProtectedPaths(
  worktreePath: string
): Promise<WorktreeProtectedPaths> {
  const canonicalWorktree = await canonicalizePathIfExists(worktreePath)
  const dotGitPath = await findNearestDotGit(canonicalWorktree)
  if (dotGitPath === null) {
    return {
      worktreeGitFile: null,
      gitDir: null,
      commonGitDir: null,
      protectedPaths: []
    }
  }

  let dotGitStat
  try {
    dotGitStat = await stat(dotGitPath)
  } catch {
    // Dangling `.git` symlink: still protect the `.git` entry itself fail-closed.
    return {
      worktreeGitFile: dotGitPath,
      gitDir: null,
      commonGitDir: null,
      protectedPaths: [dotGitPath]
    }
  }

  if (dotGitStat.isDirectory()) {
    const gitDir = await canonicalizePathIfExists(dotGitPath)
    const hooksPath = join(gitDir, 'hooks')
    const configPath = join(gitDir, 'config')
    return {
      worktreeGitFile: null,
      gitDir,
      commonGitDir: gitDir,
      protectedPaths: deduplicatePaths([
        gitDir,
        hooksPath,
        await canonicalizePathIfExists(hooksPath),
        configPath,
        await canonicalizePathIfExists(configPath)
      ])
    }
  }

  const worktreeGitFile = await canonicalizePathIfExists(dotGitPath)
  let rawPointer: string
  try {
    rawPointer = await readFile(worktreeGitFile, 'utf8')
  } catch {
    return {
      worktreeGitFile,
      gitDir: null,
      commonGitDir: null,
      protectedPaths: deduplicatePaths([dotGitPath, worktreeGitFile])
    }
  }

  const match = /^gitdir:\s*(.+?)\s*$/m.exec(rawPointer)
  if (!match) {
    return {
      worktreeGitFile,
      gitDir: null,
      commonGitDir: null,
      protectedPaths: deduplicatePaths([dotGitPath, worktreeGitFile])
    }
  }

  const rawGitDirTarget = match[1].trim()
  const gitDir = await canonicalizePathIfExists(resolve(dirname(worktreeGitFile), rawGitDirTarget))

  let commonGitDir: string
  try {
    const rawCommonDir = (await readFile(join(gitDir, 'commondir'), 'utf8')).trim()
    if (rawCommonDir.length > 0) {
      commonGitDir = await canonicalizePathIfExists(resolve(gitDir, rawCommonDir))
    } else if (basename(dirname(gitDir)) === 'worktrees') {
      commonGitDir = await canonicalizePathIfExists(dirname(dirname(gitDir)))
    } else {
      commonGitDir = gitDir
    }
  } catch {
    commonGitDir =
      basename(dirname(gitDir)) === 'worktrees'
        ? await canonicalizePathIfExists(dirname(dirname(gitDir)))
        : gitDir
  }

  const hooksPath = join(commonGitDir, 'hooks')
  const configPath = join(commonGitDir, 'config')
  const protectedPaths = deduplicatePaths([
    dotGitPath,
    worktreeGitFile,
    gitDir,
    commonGitDir,
    hooksPath,
    await canonicalizePathIfExists(hooksPath),
    configPath,
    await canonicalizePathIfExists(configPath)
  ])

  return {
    worktreeGitFile,
    gitDir,
    commonGitDir,
    protectedPaths
  }
}

/**
 * Verifies that an OS sandbox (macOS Seatbelt or Linux/WSL2 bubblewrap) is available for
 * writable worktree workers, refusing silent unsandboxed fallback (including on native Windows)
 * unless the caller explicitly opts in with `allowUnsandboxed: true`.
 */
function assertWritableWorkerSandboxSupported(
  options: WritableWorkerSandboxSupportOptions = {}
): ActiveBashSandbox {
  const sandbox: LocalBashSandboxMode = options.sandbox ?? 'auto'
  const platform = options.platform ?? process.platform
  const allowUnsandboxed = options.allowUnsandboxed === true

  const activeSandbox: ActiveBashSandbox =
    options.activeSandbox !== undefined
      ? options.activeSandbox
      : sandbox === 'none' || platform === 'win32'
        ? 'none'
        : platform === process.platform
          ? resolveActiveBashSandbox(sandbox)
          : 'none'

  if (sandbox === 'none') {
    if (allowUnsandboxed) return 'none'
    throw new Error(
      'Writable worktree workers require an OS sandbox (sandbox: "auto", "seatbelt", or "bwrap"). Pass allowUnsandboxed: true only if you intentionally opt out of OS isolation.'
    )
  }

  if (activeSandbox !== 'none') {
    return activeSandbox
  }

  if (allowUnsandboxed) {
    return 'none'
  }

  if (platform === 'win32') {
    throw new Error(
      'Writable worktree workers require an OS sandbox (macOS Seatbelt or Linux/WSL2 bubblewrap), which is unavailable on native Windows (win32). Run inside WSL2 with bubblewrap (bwrap) installed or explicitly opt in with allowUnsandboxed: true.'
    )
  }

  throw new Error(
    `Writable worktree workers require an active OS sandbox (requested "${sandbox}"), but neither macOS Seatbelt nor Linux bubblewrap (bwrap) is available on ${platform}. Install bubblewrap / run outside nested sandboxes or explicitly opt in with allowUnsandboxed: true.`
  )
}

interface PreparedWorktreeBashOperations {
  readonly canonicalWorktree: string
  readonly bashOps: BashOperations
}

/**
 * Builds a hardened `BashOperations` bound to an isolated writable `worktreePath`:
 * - OS sandbox (`sandbox: 'auto'` by default, failing closed on macOS/Linux)
 * - Offline by default (`denyNetwork: true`)
 * - Scrubbed environment (`inheritEnv: false`) so host secrets never leak into worker shells
 * - Main-repo `.git/hooks` masked via `deniedReadPaths` alongside host credentials
 * - Rejects execution attempts whose `cwd` escapes `worktreePath`
 */
function createWorktreeWorkerBashOperations(
  worktreePath: string,
  options: WorktreeWorkerBashOperationsOptions = {}
): BashOperations {
  const resolvedWorktreePath = resolve(worktreePath)
  const sandbox: LocalBashSandboxMode = options.sandbox ?? 'auto'
  const denyNetwork = options.denyNetwork ?? true
  const failClosed = options.failClosed ?? process.platform !== 'win32'

  let preparedOpsPromise: Promise<PreparedWorktreeBashOperations> | undefined

  const getPrepared = () => {
    preparedOpsPromise ??= (async () => {
      const [canonicalWorktree, protectedInfo] = await Promise.all([
        canonicalizePathIfExists(resolvedWorktreePath),
        resolveWorktreeProtectedPaths(resolvedWorktreePath)
      ])
      const mergedDeniedReadPaths: string[] = []
      if (protectedInfo.commonGitDir !== null) {
        mergedDeniedReadPaths.push(join(protectedInfo.commonGitDir, 'hooks'))
      }
      if (options.deniedReadPaths?.length) {
        mergedDeniedReadPaths.push(...options.deniedReadPaths)
      }

      const bashOptions: HardenedLocalBashOperationsOptions = {
        ...options,
        sandbox,
        denyNetwork,
        failClosed,
        inheritEnv: false
      }
      if (mergedDeniedReadPaths.length > 0) {
        bashOptions.deniedReadPaths = deduplicatePaths(mergedDeniedReadPaths)
      }

      return {
        canonicalWorktree,
        bashOps: createLocalBashOperations(bashOptions)
      }
    })()
    return preparedOpsPromise
  }

  return {
    async exec(command, cwd, execOptions) {
      const { canonicalWorktree, bashOps } = await getPrepared()
      const canonicalCwd = await canonicalizePathIfExists(cwd)
      if (!isContainedInDirectory(canonicalWorktree, canonicalCwd)) {
        throw new Error(
          `Worktree worker Bash refused cwd "${cwd}" outside assigned worktree "${resolvedWorktreePath}".`
        )
      }
      return bashOps.exec(command, cwd, execOptions)
    }
  }
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return (cleaned || 'worker').slice(0, 32)
}

function hasIgnoredSegment(relPath: string): boolean {
  const segments = relPath.replaceAll('\\', '/').split('/').filter(Boolean)
  return segments.some((segment) => CHECKPOINT_IGNORED_DIRS.has(segment))
}

async function hashEntry(fullPath: string): Promise<string | null> {
  try {
    const info = await lstat(fullPath)
    if (info.isSymbolicLink()) {
      const target = await readlink(fullPath)
      return createHash('sha256').update('symlink\0').update(target).digest('hex')
    }
    if (info.isFile()) {
      const content = await readFile(fullPath)
      return createHash('sha256').update('file\0').update(content).digest('hex')
    }
    return null
  } catch {
    return null
  }
}

async function walkWorkspaceFiles(
  rootDir: string,
  currentDir: string,
  out: string[]
): Promise<void> {
  let entries
  try {
    entries = await readdir(currentDir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of entries) {
    if (CHECKPOINT_IGNORED_DIRS.has(entry.name)) continue
    const fullPath = join(currentDir, entry.name)
    if (entry.isSymbolicLink() || entry.isFile()) {
      out.push(relative(rootDir, fullPath).replaceAll('\\', '/'))
    } else if (entry.isDirectory()) {
      await walkWorkspaceFiles(rootDir, fullPath, out)
    }
  }
}

/**
 * Computes deterministic SHA-256 hashes for all non-ignored files and symlinks in `cwd`.
 */
async function computeWorkspaceFileHashes(cwd: string): Promise<Map<string, string>> {
  const relPaths: string[] = []
  await walkWorkspaceFiles(cwd, cwd, relPaths)
  const hashes = new Map<string, string>()
  for (const relPath of relPaths) {
    const digest = await hashEntry(join(cwd, relPath))
    if (digest !== null) {
      hashes.set(relPath, digest)
    }
  }
  return hashes
}

/**
 * Computes a single deterministic SHA-256 tree hash over a workspace directory's file hashes.
 */
async function computeWorkspaceTreeHash(cwd: string): Promise<string> {
  const hashes = await computeWorkspaceFileHashes(cwd)
  const sorted = [...hashes.entries()].sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  const hash = createHash('sha256')
  for (const [relPath, fileHash] of sorted) {
    hash.update(String(Buffer.byteLength(relPath)))
    hash.update('\0')
    hash.update(relPath)
    hash.update('\0')
    hash.update(fileHash)
    hash.update('\0')
  }
  return hash.digest('hex')
}

async function copyWorkspaceEntry(src: string, dest: string): Promise<void> {
  const info = await lstat(src)
  await mkdir(dirname(dest), { recursive: true })
  if (info.isSymbolicLink()) {
    const target = await readlink(src)
    await rm(dest, { recursive: true, force: true })
    await symlink(target, dest)
    return
  }
  if (info.isFile()) {
    await rm(dest, { recursive: true, force: true })
    await copyFile(src, dest)
    if (process.platform !== 'win32') {
      await chmod(dest, info.mode & 0o777).catch(() => {})
    }
  }
}

async function copyWorkspaceTree(srcRoot: string, destRoot: string): Promise<void> {
  await mkdir(destRoot, { recursive: true })
  const files: string[] = []
  await walkWorkspaceFiles(srcRoot, srcRoot, files)
  for (const relPath of files) {
    await copyWorkspaceEntry(join(srcRoot, relPath), join(destRoot, relPath))
  }
}

interface PorcelainDirtyPaths {
  readonly syncPaths: readonly string[]
  readonly deletePaths: readonly string[]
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
  worktreeRoot: string
): Promise<void> {
  const env = buildHardenedGitEnv()
  const porcelain = await runGit(gitExecutable, ['status', '--porcelain=v1', '-z', '-uall'], {
    cwd: repoRoot,
    env
  })
  const { syncPaths, deletePaths } = parsePorcelainV1Z(porcelain)

  for (const relPath of deletePaths) {
    const srcPath = join(repoRoot, relPath)
    const destPath = join(worktreeRoot, relPath)
    try {
      await lstat(srcPath)
      // File exists on disk (e.g., staged delete with restored working file): copy instead.
      await copyWorkspaceEntry(srcPath, destPath)
    } catch {
      await rm(destPath, { recursive: true, force: true })
    }
  }

  for (const relPath of syncPaths) {
    const srcPath = join(repoRoot, relPath)
    const destPath = join(worktreeRoot, relPath)
    try {
      const info = await lstat(srcPath)
      if (info.isDirectory()) {
        await copyWorkspaceTree(srcPath, destPath)
      } else {
        await copyWorkspaceEntry(srcPath, destPath)
      }
    } catch {
      await rm(destPath, { recursive: true, force: true })
    }
  }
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
    return
  }
  await rm(worktreeRoot, { recursive: true, force: true })
}

/**
 * Isolated writable worker sandbox pool backed by hardened `git worktree add --detach`
 * (with dirty working-tree sync and automatic temp-directory copy fallback for non-Git workspaces)
 * plus a stale/orphan worktree janitor.
 */
class WorktreePool {
  readonly #mainCwd: string
  readonly #poolRootDir: string
  readonly #gitExecutable: string
  readonly #maxActiveWorktrees: number
  readonly #now: () => number
  readonly #active = new Map<string, WorktreeLease>()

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
    this.#now = options.now ?? (() => Date.now())
  }

  get poolRootDir(): string {
    return this.#poolRootDir
  }

  /**
   * Acquires a fresh isolated writable worktree for `workerId`, syncing any dirty files
   * from `mainCwd` and recording `baseFileHashes` for Stage-2 PlanFence verification.
   */
  async acquire(workerId: string): Promise<WorktreeLease> {
    const trimmedWorkerId = workerId.trim()
    if (!trimmedWorkerId) {
      throw new Error('Worktree acquisition requires a non-empty workerId.')
    }
    if (this.#active.has(trimmedWorkerId)) {
      throw new Error(`Worker "${trimmedWorkerId}" already holds an active worktree.`)
    }
    if (this.#active.size >= this.#maxActiveWorktrees) {
      throw new Error(
        `Worktree pool limit reached (${this.#active.size}/${this.#maxActiveWorktrees}). Clean up finished worktrees before creating new ones.`
      )
    }

    await mkdir(this.#poolRootDir, { recursive: true })
    const entryId = `${sanitizeSegment(trimmedWorkerId)}-${randomUUID().slice(0, 8)}`
    const worktreeRoot = join(this.#poolRootDir, entryId)
    const createdAt = Math.max(0, Math.floor(this.#now()))
    const baseFileHashes = await computeWorkspaceFileHashes(this.#mainCwd)

    const gitInfo = await detectGitRepo(this.#gitExecutable, this.#mainCwd)
    let backend: 'git-worktree' | 'copy' = 'copy'
    let repoRoot: string | null = null
    let headSha: string | null = null
    let worktreePath = worktreeRoot

    if (gitInfo !== null) {
      try {
        const env = buildHardenedGitEnv()
        await runGit(
          this.#gitExecutable,
          ['worktree', 'add', '--detach', '--force', worktreeRoot, gitInfo.headSha],
          {
            cwd: gitInfo.repoRoot,
            env
          }
        )
        await syncDirtyFilesIntoWorktree(this.#gitExecutable, gitInfo.repoRoot, worktreeRoot)
        backend = 'git-worktree'
        repoRoot = gitInfo.repoRoot
        headSha = gitInfo.headSha
        worktreePath = gitInfo.subpath ? join(worktreeRoot, gitInfo.subpath) : worktreeRoot
      } catch {
        // Fall back transparently to an isolated directory copy if git worktree creation fails.
        await rm(worktreeRoot, { recursive: true, force: true }).catch(() => {})
        await copyWorkspaceTree(this.#mainCwd, worktreeRoot)
        backend = 'copy'
        repoRoot = null
        headSha = null
        worktreePath = worktreeRoot
      }
    } else {
      await copyWorkspaceTree(this.#mainCwd, worktreeRoot)
    }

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
      baseFileHashes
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

  /** Cleans up and unregisters the worktree belonging to `workerId`. */
  async cleanup(workerId: string): Promise<boolean> {
    const trimmedWorkerId = workerId.trim()
    const lease = this.#active.get(trimmedWorkerId)
    if (!lease) return false
    this.#active.delete(trimmedWorkerId)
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

  /** Cleans up all currently active worktrees tracked by this pool. */
  async cleanupAll(): Promise<number> {
    const workers = [...this.#active.keys()]
    let count = 0
    for (const workerId of workers) {
      if (await this.cleanup(workerId)) count += 1
    }
    return count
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
      if (!entry.isFile() || !entry.name.endsWith(META_FILE_SUFFIX)) continue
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
        const ageMs = currentNow - meta.createdAt
        if (ageMs < threshold) continue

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

interface ShellToken {
  readonly value: string
  readonly quoted: boolean
  readonly isEnvAssignment: boolean
}

/**
 * Splits a shell command string into unquoted pipeline/list segments (separated by `&&`, `||`, `;`, `|`, `\n`),
 * also extracting inner `$(...)` and backtick command substitutions for bulkhead inspection.
 */
function extractCommandSegments(command: string): ShellToken[][] {
  const segments: ShellToken[][] = []
  let currentSegment: ShellToken[] = []
  let currentToken = ''
  let currentQuoted = false
  let seenUnquotedEquals = false
  let quotedBeforeEquals = false
  let hasToken = false
  let inSingle = false
  let inDouble = false
  let escaped = false
  const nestedCommands: string[] = []

  const flushToken = (): void => {
    if (hasToken) {
      currentSegment.push({
        value: currentToken,
        quoted: currentQuoted,
        isEnvAssignment:
          seenUnquotedEquals && !quotedBeforeEquals && ENV_ASSIGNMENT_RE.test(currentToken)
      })
      currentToken = ''
      currentQuoted = false
      seenUnquotedEquals = false
      quotedBeforeEquals = false
      hasToken = false
    }
  }

  const flushSegment = (): void => {
    flushToken()
    if (currentSegment.length > 0) {
      segments.push(currentSegment)
      currentSegment = []
    }
  }

  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]
    if (escaped) {
      if (!seenUnquotedEquals) quotedBeforeEquals = true
      currentToken += ch
      hasToken = true
      escaped = false
      continue
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false
      } else {
        currentToken += ch
        hasToken = true
      }
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = true
      currentQuoted = true
      if (!seenUnquotedEquals) quotedBeforeEquals = true
      hasToken = true
      continue
    }
    if (ch === '"') {
      inDouble = !inDouble
      currentQuoted = true
      if (!seenUnquotedEquals) quotedBeforeEquals = true
      hasToken = true
      continue
    }
    if (ch === '$' && command[index + 1] === '(') {
      let depth = 1
      let cursor = index + 2
      while (cursor < command.length && depth > 0) {
        if (command[cursor] === '(') depth += 1
        else if (command[cursor] === ')') depth -= 1
        cursor += 1
      }
      nestedCommands.push(command.slice(index + 2, cursor - 1))
      index = cursor - 1
      continue
    }
    if (ch === '`') {
      const closeIndex = command.indexOf('`', index + 1)
      if (closeIndex > index) {
        nestedCommands.push(command.slice(index + 1, closeIndex))
        index = closeIndex
        continue
      }
    }
    if (!inDouble) {
      if (ch === ';' || ch === '\n' || ch === '|') {
        if (ch === '|' && command[index + 1] === '|') index += 1
        flushSegment()
        continue
      }
      if (ch === '&' && command[index + 1] === '&') {
        index += 1
        flushSegment()
        continue
      }
      if (/\s/.test(ch)) {
        flushToken()
        continue
      }
      if (ch === '=' && !seenUnquotedEquals) {
        seenUnquotedEquals = true
      }
    }
    currentToken += ch
    hasToken = true
  }
  flushSegment()

  for (const nested of nestedCommands) {
    segments.push(...extractCommandSegments(nested))
  }
  return segments
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const SHELL_WRAPPERS = new Set(['sudo', 'env', 'command', 'nohup', 'time', 'nice'])
const BROAD_KILL_BINARIES = new Set(['pkill', 'killall', 'killall5'])
const SHELL_INVOKERS = new Set(['sh', 'bash', 'zsh', 'dash'])

const BLOCKED_GIT_ENV_VAR_NAMES = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_EXTERNAL_DIFF',
  'GIT_SSH',
  'GIT_SSH_COMMAND'
])

const BLOCKED_GIT_CONFIG_EXACT_KEYS = new Set([
  'core.hookspath',
  'core.fsmonitor',
  'core.sshcommand',
  'core.attributesfile',
  'diff.external',
  'credential.helper',
  'include.path'
])

const GIT_CONFIG_MUTATING_FLAGS = new Set([
  '--add',
  '--replace-all',
  '--unset',
  '--unset-all',
  '--rename-section',
  '--remove-section',
  '--edit',
  '-e',
  '--append',
  '--comment',
  '--fixed-value'
])

const GIT_CONFIG_READ_ONLY_FLAGS = new Set([
  '--list',
  '-l',
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '--get-color',
  '--get-colorbool'
])

const GIT_CONFIG_MUTATING_SUBCOMMANDS = new Set([
  'set',
  'unset',
  'rename-section',
  'remove-section',
  'edit'
])

const GIT_CONFIG_READ_ONLY_SUBCOMMANDS = new Set(['list', 'get'])
const GIT_CONFIG_FLAGS_WITH_VALUE = new Set(['-f', '--file', '--blob', '--default', '--type'])

const BLOCKED_GIT_WORKTREE_ACTIONS = new Set([
  'add',
  'remove',
  'prune',
  'move',
  'repair',
  'lock',
  'unlock'
])

function findBlockedGitEnvAssignment(token: ShellToken): string | null {
  if (!token.isEnvAssignment) return null
  const eqIndex = token.value.indexOf('=')
  const envName = token.value.slice(0, eqIndex).toUpperCase()
  if (
    BLOCKED_GIT_ENV_VAR_NAMES.has(envName) ||
    envName.startsWith('GIT_CONFIG_KEY_') ||
    envName.startsWith('GIT_CONFIG_VALUE_')
  ) {
    return envName
  }
  return null
}

function findBlockedGitConfigKey(rawConfigSpec: string): string | null {
  const eqIndex = rawConfigSpec.indexOf('=')
  const rawKey = (eqIndex >= 0 ? rawConfigSpec.slice(0, eqIndex) : rawConfigSpec).trim()
  if (!rawKey) return null
  const normalized = rawKey.toLowerCase()
  if (BLOCKED_GIT_CONFIG_EXACT_KEYS.has(normalized)) return rawKey
  if (
    normalized.startsWith('alias.') ||
    normalized.startsWith('filter.') ||
    normalized.startsWith('includeif.') ||
    normalized.startsWith('credential.')
  ) {
    return rawKey
  }
  return null
}

function isMutatingGitConfigInvocation(subArgs: readonly string[]): boolean {
  if (subArgs.length === 0) return false
  for (const arg of subArgs) {
    if (arg === '--') break
    if (GIT_CONFIG_MUTATING_FLAGS.has(arg) || arg.startsWith('--comment=')) {
      return true
    }
  }

  let hasReadOnlyFlag = false
  const positionals: string[] = []
  for (let index = 0; index < subArgs.length; index += 1) {
    const arg = subArgs[index]
    if (arg === '--') {
      positionals.push(...subArgs.slice(index + 1))
      break
    }
    if (GIT_CONFIG_READ_ONLY_FLAGS.has(arg)) {
      hasReadOnlyFlag = true
      continue
    }
    if (GIT_CONFIG_FLAGS_WITH_VALUE.has(arg)) {
      index += 1
      continue
    }
    if (arg.startsWith('-')) {
      continue
    }
    positionals.push(arg)
  }

  if (hasReadOnlyFlag) return false
  if (positionals.length === 0) return false
  const firstPositional = positionals[0].toLowerCase()
  if (GIT_CONFIG_MUTATING_SUBCOMMANDS.has(firstPositional)) return true
  if (GIT_CONFIG_READ_ONLY_SUBCOMMANDS.has(firstPositional)) return false
  return positionals.length >= 2
}

interface StrippedCommandSegment {
  readonly effective: ShellToken[]
  readonly blockedGitEnv: string | null
}

function stripEnvAndWrappers(tokens: readonly ShellToken[]): StrippedCommandSegment {
  let cursor = 0
  let blockedGitEnv: string | null = null
  while (cursor < tokens.length) {
    const token = tokens[cursor]
    if (token.isEnvAssignment) {
      blockedGitEnv ??= findBlockedGitEnvAssignment(token)
      cursor += 1
      continue
    }
    const base = token.value.split('/').pop() ?? token.value
    if (!token.quoted && SHELL_WRAPPERS.has(base)) {
      cursor += 1
      continue
    }
    break
  }
  return { effective: tokens.slice(cursor), blockedGitEnv }
}

function inspectBulkheadHazardInSegment(tokens: readonly ShellToken[]): string | null {
  const { effective, blockedGitEnv } = stripEnvAndWrappers(tokens)
  if (blockedGitEnv !== null) {
    return `Bulkhead guard blocked Git environment override "${blockedGitEnv}" inside a worker sandbox because it can redirect repository admin paths or inject hooks/config. Safe alternative: run git commands directly against the assigned worktree without overriding Git admin environment variables.`
  }
  if (effective.length === 0) return null
  const first = effective[0]
  const cmdName = (first.value.split('/').pop() ?? first.value).toLowerCase()

  // Inspect nested `sh -c "..."` / `bash -c "..."` payloads recursively.
  if (SHELL_INVOKERS.has(cmdName)) {
    for (let index = 1; index < effective.length - 1; index += 1) {
      if (effective[index].value === '-c' || effective[index].value === '-lc') {
        const nestedHazard = detectBulkheadBashHazard(effective[index + 1].value)
        if (nestedHazard !== null) return nestedHazard
      }
    }
    return null
  }

  if (BROAD_KILL_BINARIES.has(cmdName)) {
    return `Bulkhead guard blocked "${cmdName}" because broad process kills can terminate sibling worktree processes. Safe alternative: target a specific worker-owned PID using "kill <pid>" instead of "${cmdName}".`
  }

  if (cmdName === 'kill') {
    const args = effective.slice(1).map((token) => token.value)
    // Detect `kill -9 -1`, `kill -KILL -1`, `kill -TERM 0`, `kill -- -1`, etc.
    const targetsAll = args.some((arg, index) => {
      if (arg === '-1' && index > 0) return true
      if (arg === '0' && index > 0) return true
      if (arg === '-1' && args.length === 1) return true
      return false
    })
    if (targetsAll) {
      return 'Bulkhead guard blocked broad "kill" targeting process group 0 or all processes (-1), which can terminate sibling worktrees. Safe alternative: send a signal to one explicit worker-owned PID ("kill <pid>").'
    }
  }

  if (cmdName === 'git') {
    // Inspect global git flags (`-C <dir>`, `-c k=v`, `--config-env`, `--git-dir`, `--work-tree`).
    let cursor = 1
    while (cursor < effective.length) {
      const arg = effective[cursor].value
      if (
        arg === '--git-dir' ||
        arg.startsWith('--git-dir=') ||
        arg === '--work-tree' ||
        arg.startsWith('--work-tree=')
      ) {
        const flagName = arg.split('=')[0]
        return `Bulkhead guard blocked "${flagName}" inside a worker sandbox because overriding Git admin directories can tamper with the main repository or sibling worktrees. Safe alternative: run git commands directly inside the assigned worktree without "${flagName}".`
      }
      if (arg === '-c' || arg === '--config-env') {
        const spec = effective[cursor + 1]?.value ?? ''
        const blockedKey = findBlockedGitConfigKey(spec)
        if (blockedKey !== null) {
          return `Bulkhead guard blocked "git ${arg} ${blockedKey}=..." inside a worker sandbox because overriding Git hooks or execution config can compromise the host repository. Safe alternative: run git commands without overriding "${blockedKey}".`
        }
        cursor += 2
        continue
      }
      if (arg.startsWith('-c') && arg.length > 2) {
        const spec = arg.slice(2)
        const blockedKey = findBlockedGitConfigKey(spec)
        if (blockedKey !== null) {
          return `Bulkhead guard blocked "git -c ${blockedKey}=..." inside a worker sandbox because overriding Git hooks or execution config can compromise the host repository. Safe alternative: run git commands without overriding "${blockedKey}".`
        }
        cursor += 1
        continue
      }
      if (arg.startsWith('--config-env=')) {
        const spec = arg.slice('--config-env='.length)
        const blockedKey = findBlockedGitConfigKey(spec)
        if (blockedKey !== null) {
          return `Bulkhead guard blocked "git --config-env=${blockedKey}=..." inside a worker sandbox because overriding Git hooks or execution config can compromise the host repository. Safe alternative: run git commands without overriding "${blockedKey}".`
        }
        cursor += 1
        continue
      }
      if (arg === '-C') {
        cursor += 2
        continue
      }
      if (arg.startsWith('-')) {
        cursor += 1
        continue
      }
      break
    }
    const subcommand = effective[cursor]?.value.toLowerCase()
    const subArgs = effective.slice(cursor + 1).map((token) => token.value)

    if (subcommand === 'config' && isMutatingGitConfigInvocation(subArgs)) {
      return 'Bulkhead guard blocked mutating "git config" inside a worker sandbox because repository config is shared with the main repository and can alter hooks or behavior across worktrees. Safe alternative: inspect configuration read-only with "git config --get <key>" or "git config --list".'
    }

    if (subcommand === 'add') {
      const hasAllFlag = subArgs.some(
        (arg) => arg === '-A' || arg === '--all' || arg === '-u' || arg === '--update'
      )
      const hasDotTarget = subArgs.some((arg) => arg === '.' || arg === './' || arg === ':/')
      const explicitPaths = subArgs.filter(
        (arg) => !arg.startsWith('-') && arg !== '.' && arg !== './' && arg !== ':/'
      )
      if (
        hasAllFlag &&
        (explicitPaths.length === 0 || subArgs.includes('-A') || subArgs.includes('--all'))
      ) {
        return 'Bulkhead guard blocked broad "git add -A/--all/-u" staging. Safe alternative: stage explicit workspace-relative file paths (for example, "git add path/to/file.ts").'
      }
      if (hasDotTarget) {
        return 'Bulkhead guard blocked broad "git add ." staging. Safe alternative: stage explicit workspace-relative file paths (for example, "git add path/to/file.ts").'
      }
    }

    if (subcommand === 'worktree') {
      const worktreeAction = subArgs[0]?.toLowerCase()
      if (worktreeAction !== undefined && BLOCKED_GIT_WORKTREE_ACTIONS.has(worktreeAction)) {
        return `Bulkhead guard blocked "git worktree ${worktreeAction}" from inside a worker sandbox. Safe alternative: leave worktree lifecycle management to the coordinator WorktreePool.`
      }
    }
  }

  return null
}

/**
 * Inspects a Bash command string for cross-worktree bulkhead hazards (`pkill`/`killall`,
 * broad `git add -A`/`.`, or worktree management mutations). Returns a block reason or `null`.
 */
function detectBulkheadBashHazard(command: string): string | null {
  const segments = extractCommandSegments(command)
  for (const segment of segments) {
    const hazard = inspectBulkheadHazardInSegment(segment)
    if (hazard !== null) return hazard
  }
  return null
}

/**
 * `claude-bulkhead`-inspired `beforeToolCall` guard preventing cross-worktree hazards in `Bash`
 * (`pkill`/`killall` broad kills, `git add -A`/`git add .` without explicit paths) while
 * returning actionable safe alternatives.
 */
function createBulkheadGuardInterceptor(): ToolInterceptors {
  return {
    beforeToolCall(context) {
      if (context.toolName !== 'Bash') {
        return { action: 'allow' }
      }
      const parsed = BashCommandInputSchema.safeParse(context.input)
      if (!parsed.success) {
        return { action: 'allow' }
      }
      const hazard = detectBulkheadBashHazard(parsed.data.command)
      if (hazard !== null) {
        return { action: 'block', reason: hazard }
      }
      return { action: 'allow' }
    }
  }
}

export {
  WorktreePool,
  assertWritableWorkerSandboxSupported,
  computeWorkspaceFileHashes,
  computeWorkspaceTreeHash,
  createBulkheadGuardInterceptor,
  createWorktreeWorkerBashOperations,
  detectBulkheadBashHazard,
  resolveWorktreeProtectedPaths,
  type WorktreeLease,
  type WorktreePoolOptions,
  type WorktreeProtectedPaths,
  type WorktreePruneReport,
  type WorktreeWorkerBashOperationsOptions,
  type WritableWorkerSandboxSupportOptions
}
