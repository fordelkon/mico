import { lstat, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/

export type ResolveContainedPathOptions = {
  readonly allowMissing?: boolean
}

export type ContainedPathResult = {
  readonly realRoot: string
  readonly targetPath: string
  readonly relativePath: string
  readonly exists: boolean
}

export function isPathStrictlyInside(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate)
  return (
    rel.length > 0 &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../') &&
    !isAbsolute(rel)
  )
}

export function isPathWithinOrEqual(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate)
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel))
  )
}

export function toPosixRelative(rootDir: string, targetPath: string): string {
  return relative(rootDir, targetPath).replaceAll('\\', '/')
}

export function decodeUtf8Clean(buffer: Buffer, truncated: boolean): string {
  if (!truncated || buffer.length === 0) {
    return buffer.toString('utf8')
  }
  const lastByte = buffer[buffer.length - 1]
  if (lastByte < 0x80) {
    return buffer.toString('utf8')
  }
  const minIndex = Math.max(0, buffer.length - 4)
  for (let i = buffer.length - 1; i >= minIndex; i -= 1) {
    const byte = buffer[i]
    if ((byte & 0xc0) === 0x80) continue
    let expectedLength = 1
    if ((byte & 0xe0) === 0xc0) expectedLength = 2
    else if ((byte & 0xf0) === 0xe0) expectedLength = 3
    else if ((byte & 0xf8) === 0xf0) expectedLength = 4
    if (buffer.length - i < expectedLength) {
      return buffer.subarray(0, i).toString('utf8')
    }
    break
  }
  return buffer.toString('utf8')
}

/**
 * Resolves a workspace-relative path against the canonical root directory and rejects
 * absolute paths, null bytes, `..` traversal, and symlinks escaping outside the root.
 */
export async function resolveContainedPath(
  rootPath: string,
  relativePath: string,
  options: ResolveContainedPathOptions = {}
): Promise<ContainedPathResult> {
  const realRoot = await realpath(rootPath)
  const rootStat = await stat(realRoot)
  if (!rootStat.isDirectory()) {
    throw new Error('Workspace root must be a directory.')
  }

  if (relativePath.length === 0 || relativePath.includes('\0')) {
    throw new Error('Invalid workspace relative path.')
  }
  if (
    isAbsolute(relativePath) ||
    relativePath.startsWith('/') ||
    relativePath.startsWith('\\') ||
    WINDOWS_DRIVE_PREFIX_RE.test(relativePath)
  ) {
    throw new Error('Workspace path must be relative.')
  }

  const segments = relativePath.split(/[/\\]/)
  if (segments.some((segment) => segment === '..')) {
    throw new Error('Path escapes workspace root.')
  }

  const posixNormalized = relativePath.replaceAll('\\', '/')
  const lexicalTarget = resolve(realRoot, posixNormalized)
  if (!isPathStrictlyInside(realRoot, lexicalTarget)) {
    throw new Error('Path escapes workspace root.')
  }

  const normalizedRel = toPosixRelative(realRoot, lexicalTarget)

  try {
    const realTarget = await realpath(lexicalTarget)
    if (!isPathStrictlyInside(realRoot, realTarget)) {
      throw new Error('Path escapes workspace root.')
    }
    return {
      realRoot,
      targetPath: realTarget,
      relativePath: normalizedRel,
      exists: true
    }
  } catch (error) {
    const isMissing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
    if (!isMissing || !options.allowMissing) {
      throw error
    }
  }

  // Reject dangling symlinks even when missing targets (e.g. deleted git paths) are allowed.
  let isDanglingSymlink = false
  try {
    const linkStat = await lstat(lexicalTarget)
    if (linkStat.isSymbolicLink()) {
      isDanglingSymlink = true
    }
  } catch {
    // Target does not exist on disk at all.
  }
  if (isDanglingSymlink) {
    throw new Error('Path escapes workspace root.')
  }

  // Walk existing ancestors to ensure no intermediate directory is a symlink escaping realRoot.
  let cursor = dirname(lexicalTarget)
  while (isPathWithinOrEqual(realRoot, cursor)) {
    try {
      const realAncestor = await realpath(cursor)
      if (!isPathWithinOrEqual(realRoot, realAncestor)) {
        throw new Error('Path escapes workspace root.')
      }
      return {
        realRoot,
        targetPath: lexicalTarget,
        relativePath: normalizedRel,
        exists: false
      }
    } catch (error) {
      const isMissing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
      if (!isMissing) throw error

      let ancestorIsSymlink = false
      try {
        const ancestorStat = await lstat(cursor)
        if (ancestorStat.isSymbolicLink()) {
          ancestorIsSymlink = true
        }
      } catch {
        // Ancestor directory also missing; continue walking up toward realRoot.
      }
      if (ancestorIsSymlink) {
        throw new Error('Path escapes workspace root.')
      }
      if (cursor === realRoot) break
      const parent = dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
  }

  throw new Error('Path escapes workspace root.')
}
