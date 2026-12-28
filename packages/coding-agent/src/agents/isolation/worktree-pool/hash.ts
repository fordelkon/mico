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
import { CHECKPOINT_IGNORED_DIRS } from '../../../workspace/snapshot'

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
  currentDir: string,
  out: string[],
  options?: WalkWorkspaceOptions
): Promise<void> {
  let entries
  try {
    entries = await readdir(currentDir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((left, right) => left.name.localeCompare(right.name))
  const excludes = options?.excludes
  const canonicalRoot = options?.canonicalRootDir ?? rootDir
  const blockExternalSymlinks = options?.blockExternalSymlinks === true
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
      await walkWorkspaceFiles(rootDir, fullPath, out, options)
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
  for (const relPath of files) {
    if (filter?.includedFiles && !filter.includedFiles.has(relPath)) continue
    await copyWorkspaceEntry(join(srcRoot, relPath), join(destRoot, relPath))
  }
}

export {
  type CopyWorkspaceTreeFilter,
  computeWorkspaceFileHashes,
  computeWorkspaceTreeHash,
  copyWorkspaceEntry,
  copyWorkspaceTree,
  hasIgnoredSegment,
  isWorktreeSnapshotExcludedPath,
  sanitizeSegment
}
