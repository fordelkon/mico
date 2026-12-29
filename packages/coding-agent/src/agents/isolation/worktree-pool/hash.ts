import { createHash } from 'node:crypto'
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
  symlink
} from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  isSensitiveCredentialPath,
  isTier0ProtectedRelativePath
} from '../../../workspace/fs/path-policy'
import { buildHardenedGitEnv, CHECKPOINT_IGNORED_DIRS, runGit } from '../../../workspace/snapshot'

const DEFAULT_IO_CONCURRENCY = 16
const MAX_FILE_HASH_CACHE_ENTRIES = 32_768

interface CachedFileHashEntry {
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly mode: bigint
  readonly digest: string
}

interface RegisteredGitWorktreeMeta {
  readonly gitExecutable: string
  readonly worktreeRoot: string
  readonly worktreePath: string
  readonly subpath: string
  readonly overlayPaths: ReadonlySet<string>
}

interface ExtractedWorktreeChanges {
  readonly added: readonly string[]
  readonly modified: readonly string[]
  readonly deleted: readonly string[]
  readonly touchedFiles: readonly string[]
}

const fileHashCache = new Map<string, CachedFileHashEntry>()
const registeredGitWorktrees = new Map<string, RegisteredGitWorktreeMeta>()

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const length = items.length
  if (length === 0) return []
  const limit = Math.max(1, Math.min(length, Math.floor(concurrency)))
  const results: R[] = []
  let nextIndex = 0

  const runLane = async (): Promise<void> => {
    for (;;) {
      const current = nextIndex
      if (current >= length) return
      nextIndex += 1
      results[current] = await worker(items[current], current)
    }
  }

  const lanes: Promise<void>[] = []
  for (let lane = 0; lane < limit; lane += 1) {
    lanes.push(runLane())
  }
  await Promise.all(lanes)
  return results
}

function registerGitWorktreeMetadata(worktreePath: string, meta: RegisteredGitWorktreeMeta): void {
  registeredGitWorktrees.set(resolve(worktreePath), meta)
}

function unregisterGitWorktreeMetadata(worktreePath: string): void {
  registeredGitWorktrees.delete(resolve(worktreePath))
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return (cleaned || 'worker').slice(0, 32)
}

function hasIgnoredSegment(relPath: string): boolean {
  const segments = relPath.replaceAll('\\', '/').split('/').filter(Boolean)
  return segments.some((segment) => CHECKPOINT_IGNORED_DIRS.has(segment))
}

function rememberFileHash(resolvedPath: string, entry: CachedFileHashEntry): void {
  fileHashCache.delete(resolvedPath)
  fileHashCache.set(resolvedPath, entry)
  if (fileHashCache.size > MAX_FILE_HASH_CACHE_ENTRIES) {
    const oldestKey = fileHashCache.keys().next().value
    if (oldestKey !== undefined) fileHashCache.delete(oldestKey)
  }
}

async function hashEntry(fullPath: string): Promise<string | null> {
  const resolved = resolve(fullPath)
  try {
    const info = await lstat(resolved, { bigint: true })
    if (info.isSymbolicLink()) {
      fileHashCache.delete(resolved)
      const target = await readlink(resolved)
      return createHash('sha256').update('symlink\0').update(target).digest('hex')
    }
    if (info.isFile()) {
      const cached = fileHashCache.get(resolved)
      if (
        cached !== undefined &&
        cached.ino === info.ino &&
        cached.size === info.size &&
        cached.mtimeNs === info.mtimeNs &&
        cached.ctimeNs === info.ctimeNs &&
        cached.mode === info.mode
      ) {
        fileHashCache.delete(resolved)
        fileHashCache.set(resolved, cached)
        return cached.digest
      }
      const content = await readFile(resolved)
      const digest = createHash('sha256').update('file\0').update(content).digest('hex')
      rememberFileHash(resolved, {
        ino: info.ino,
        size: info.size,
        mtimeNs: info.mtimeNs,
        ctimeNs: info.ctimeNs,
        mode: info.mode,
        digest
      })
      return digest
    }
    fileHashCache.delete(resolved)
    return null
  } catch {
    fileHashCache.delete(resolved)
    return null
  }
}

function isWorktreeSnapshotExcludedPath(fullPath: string, relPath: string): boolean {
  if (isSensitiveCredentialPath(fullPath)) return true
  return Boolean(relPath && !relPath.startsWith('..') && isTier0ProtectedRelativePath(relPath))
}

function isOutsideCanonicalRoot(canonicalRoot: string, canonicalTarget: string): boolean {
  const rel = relative(canonicalRoot, canonicalTarget)
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
}

interface WalkWorkspaceOptions {
  readonly excludes?: (path: string, relPath: string) => boolean
  readonly canonicalRootDir?: string
  readonly blockExternalSymlinks?: boolean
}

interface CopyWorkspaceTreeFilter {
  readonly excludes?: (path: string) => boolean
  readonly includedFiles?: ReadonlySet<string>
  /** Excludes Tier-0 protected paths, sensitive credentials (.env, .npmrc, .netrc, etc.), and external symlinks. Defaults to true. */
  readonly excludeTier0?: boolean
}

async function walkWorkspaceFiles(
  rootDir: string,
  startDir: string,
  out: string[],
  options?: WalkWorkspaceOptions
): Promise<void> {
  const excludes = options?.excludes
  const canonicalRoot = options?.canonicalRootDir ?? rootDir
  const blockExternalSymlinks = options?.blockExternalSymlinks === true

  let pendingDirs = [startDir]
  while (pendingDirs.length > 0) {
    const nextLevelDirs: string[] = []
    await mapConcurrent(pendingDirs, DEFAULT_IO_CONCURRENCY, async (currentDir) => {
      let entries
      try {
        entries = await readdir(currentDir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (CHECKPOINT_IGNORED_DIRS.has(entry.name)) continue
        const fullPath = join(currentDir, entry.name)
        const relPath = relative(rootDir, fullPath).replaceAll('\\', '/')
        if (excludes?.(fullPath, relPath)) continue
        if ((excludes || blockExternalSymlinks) && entry.isSymbolicLink()) {
          const canonical = await realpath(fullPath).catch(() => null)
          if (!canonical) continue
          if (blockExternalSymlinks && isOutsideCanonicalRoot(canonicalRoot, canonical)) continue
          if (excludes) {
            const canonicalRel = relative(canonicalRoot, canonical).replaceAll('\\', '/')
            if (excludes(canonical, canonicalRel)) continue
          }
        }
        if (entry.isSymbolicLink() || entry.isFile()) {
          out.push(relPath)
        } else if (entry.isDirectory()) {
          nextLevelDirs.push(fullPath)
        }
      }
    })
    pendingDirs = nextLevelDirs
  }
  out.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

/**
 * Computes deterministic SHA-256 hashes for all non-ignored files and symlinks in `cwd`
 * using bounded parallel I/O and nanosecond stat-validated caching.
 */
async function computeWorkspaceFileHashes(cwd: string): Promise<Map<string, string>> {
  const relPaths: string[] = []
  await walkWorkspaceFiles(cwd, cwd, relPaths)
  const digests = await mapConcurrent(relPaths, DEFAULT_IO_CONCURRENCY, (relPath) =>
    hashEntry(join(cwd, relPath))
  )
  const hashes = new Map<string, string>()
  for (let i = 0; i < relPaths.length; i += 1) {
    const digest = digests[i]
    if (digest !== null) {
      hashes.set(relPaths[i], digest)
    }
  }
  return hashes
}

function toSubpathRelative(repoRelPath: string, subpath: string): string | null {
  const normalized = repoRelPath.replaceAll('\\', '/').replace(/\/+$/, '')
  if (!normalized) return null
  if (!subpath) return normalized
  if (normalized === subpath) return null
  const prefix = `${subpath}/`
  return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : null
}

function diffFullHashMaps(
  worktreeHashes: ReadonlyMap<string, string>,
  baseFileHashes: ReadonlyMap<string, string>
): ExtractedWorktreeChanges {
  const added: string[] = []
  const modified: string[] = []
  const deleted: string[] = []

  for (const [relPath, wtHash] of worktreeHashes.entries()) {
    const baseHash = baseFileHashes.get(relPath)
    if (baseHash === undefined) {
      added.push(relPath)
    } else if (baseHash !== wtHash) {
      modified.push(relPath)
    }
  }
  for (const basePath of baseFileHashes.keys()) {
    if (!worktreeHashes.has(basePath)) {
      deleted.push(basePath)
    }
  }

  added.sort()
  modified.sort()
  deleted.sort()
  const touchedFiles = [...added, ...modified, ...deleted].sort()
  return { added, modified, deleted, touchedFiles }
}

/**
 * Extracts `added`, `modified`, `deleted`, and `touchedFiles` relative to `baseFileHashes`.
 * For registered `git-worktree` checkouts, inspects only Git's stat-cached dirty/untracked/ignored
 * paths unioned with acquisition `overlayPaths`, hashing `O(|touched|)` files instead of walking
 * the entire repository. Falls back transparently to parallel stat-cached full tree hashing.
 */
async function extractWorktreeChanges(
  worktreePath: string,
  baseFileHashes: ReadonlyMap<string, string>
): Promise<ExtractedWorktreeChanges> {
  const resolvedWorktreePath = resolve(worktreePath)
  const meta = registeredGitWorktrees.get(resolvedWorktreePath)
  if (meta !== undefined) {
    try {
      const porcelain = await runGit(
        meta.gitExecutable,
        ['status', '--porcelain=v1', '-z', '-uall', '--ignored=matching'],
        {
          cwd: meta.worktreeRoot,
          env: buildHardenedGitEnv()
        }
      )

      const candidatePaths = new Set<string>()
      for (const overlayPath of meta.overlayPaths) {
        if (!hasIgnoredSegment(overlayPath)) {
          candidatePaths.add(overlayPath)
        }
      }

      const dirsToWalk: string[] = []
      const tokens = porcelain.split('\0')
      let index = 0
      while (index < tokens.length) {
        const token = tokens[index]
        index += 1
        if (token.length < 4) continue
        const x = token[0]
        const y = token[1]
        const rawPath = token.slice(3)
        if (!rawPath) continue

        if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
          const oldRawPath = tokens[index]
          index += 1
          if (oldRawPath) {
            const oldRel = toSubpathRelative(oldRawPath, meta.subpath)
            if (oldRel && !hasIgnoredSegment(oldRel)) candidatePaths.add(oldRel)
          }
          const newRel = toSubpathRelative(rawPath, meta.subpath)
          if (newRel && !hasIgnoredSegment(newRel)) candidatePaths.add(newRel)
          continue
        }

        const isTrailingDir = rawPath.endsWith('/')
        const relPath = toSubpathRelative(rawPath, meta.subpath)
        if (!relPath) {
          if (isTrailingDir && meta.subpath.startsWith(`${rawPath.replace(/\/+$/, '')}/`)) {
            // Subpath itself lies inside an ignored ancestor directory; fall back to full walk.
            const fullHashes = await computeWorkspaceFileHashes(resolvedWorktreePath)
            return diffFullHashMaps(fullHashes, baseFileHashes)
          }
          continue
        }
        if (hasIgnoredSegment(relPath)) continue

        if (isTrailingDir || (x === '!' && y === '!')) {
          const fullCandidate = join(resolvedWorktreePath, relPath)
          const info = await lstat(fullCandidate).catch(() => null)
          if (info?.isDirectory()) {
            dirsToWalk.push(fullCandidate)
          } else if (info !== null) {
            candidatePaths.add(relPath)
          }
        } else {
          candidatePaths.add(relPath)
        }
      }

      if (dirsToWalk.length > 0) {
        const nestedRelPaths: string[] = []
        for (const dirPath of dirsToWalk) {
          await walkWorkspaceFiles(resolvedWorktreePath, dirPath, nestedRelPaths)
        }
        for (const nested of nestedRelPaths) {
          if (!hasIgnoredSegment(nested)) candidatePaths.add(nested)
        }
      }

      const candidates = [...candidatePaths]
      const digests = await mapConcurrent(candidates, DEFAULT_IO_CONCURRENCY, (relPath) =>
        hashEntry(join(resolvedWorktreePath, relPath))
      )

      const added: string[] = []
      const modified: string[] = []
      const deleted: string[] = []

      for (let i = 0; i < candidates.length; i += 1) {
        const relPath = candidates[i]
        const wtHash = digests[i]
        const baseHash = baseFileHashes.get(relPath)
        if (wtHash !== null) {
          if (baseHash === undefined) {
            added.push(relPath)
          } else if (baseHash !== wtHash) {
            modified.push(relPath)
          }
        } else if (baseHash !== undefined) {
          deleted.push(relPath)
        }
      }

      added.sort()
      modified.sort()
      deleted.sort()
      const touchedFiles = [...added, ...modified, ...deleted].sort()
      return { added, modified, deleted, touchedFiles }
    } catch {
      // Fall back to full workspace hash scan if git status fails inside the worktree.
    }
  }

  const worktreeHashes = await computeWorkspaceFileHashes(resolvedWorktreePath)
  return diffFullHashMaps(worktreeHashes, baseFileHashes)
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

async function copyWorkspaceTree(
  srcRoot: string,
  destRoot: string,
  filter?: CopyWorkspaceTreeFilter
): Promise<void> {
  await mkdir(destRoot, { recursive: true })
  const excludeTier0 = filter?.excludeTier0 !== false
  const userExcludes = filter?.excludes
  const combinedExcludes =
    excludeTier0 || userExcludes
      ? (fullPath: string, relPath: string): boolean =>
          Boolean(
            userExcludes?.(fullPath) ||
              (excludeTier0 && isWorktreeSnapshotExcludedPath(fullPath, relPath))
          )
      : undefined
  const canonicalRootDir = await realpath(srcRoot).catch(() => resolve(srcRoot))
  const files: string[] = []
  await walkWorkspaceFiles(srcRoot, srcRoot, files, {
    excludes: combinedExcludes,
    canonicalRootDir,
    blockExternalSymlinks: excludeTier0
  })
  const selectedFiles = filter?.includedFiles
    ? files.filter((relPath) => filter.includedFiles!.has(relPath))
    : files
  await mapConcurrent(selectedFiles, DEFAULT_IO_CONCURRENCY, (relPath) =>
    copyWorkspaceEntry(join(srcRoot, relPath), join(destRoot, relPath))
  )
}

export {
  type CopyWorkspaceTreeFilter,
  computeWorkspaceFileHashes,
  computeWorkspaceTreeHash,
  copyWorkspaceEntry,
  copyWorkspaceTree,
  DEFAULT_IO_CONCURRENCY,
  type ExtractedWorktreeChanges,
  extractWorktreeChanges,
  hashEntry,
  hasIgnoredSegment,
  isWorktreeSnapshotExcludedPath,
  mapConcurrent,
  type RegisteredGitWorktreeMeta,
  registerGitWorktreeMetadata,
  sanitizeSegment,
  toSubpathRelative,
  unregisterGitWorktreeMetadata,
  walkWorkspaceFiles
}
