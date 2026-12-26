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
import { dirname, join, relative } from 'node:path'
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

async function walkWorkspaceFiles(
  rootDir: string,
  currentDir: string,
  out: string[],
  excludes?: (path: string) => boolean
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
    if (excludes?.(fullPath)) continue
    if (excludes && entry.isSymbolicLink()) {
      const canonical = await realpath(fullPath).catch(() => null)
      if (!canonical || excludes(canonical)) continue
    }
    if (entry.isSymbolicLink() || entry.isFile()) {
      out.push(relative(rootDir, fullPath).replaceAll('\\', '/'))
    } else if (entry.isDirectory()) {
      await walkWorkspaceFiles(rootDir, fullPath, out, excludes)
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
  filter?: { excludes: (path: string) => boolean; includedFiles?: ReadonlySet<string> }
): Promise<void> {
  await mkdir(destRoot, { recursive: true })
  const files: string[] = []
  await walkWorkspaceFiles(srcRoot, srcRoot, files, filter?.excludes)
  for (const relPath of files) {
    if (filter?.includedFiles && !filter.includedFiles.has(relPath)) continue
    await copyWorkspaceEntry(join(srcRoot, relPath), join(destRoot, relPath))
  }
}

export {
  computeWorkspaceFileHashes,
  computeWorkspaceTreeHash,
  copyWorkspaceEntry,
  copyWorkspaceTree,
  hasIgnoredSegment,
  sanitizeSegment
}
