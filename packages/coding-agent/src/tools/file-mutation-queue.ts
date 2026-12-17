import { lstat, readlink, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

const MAX_SYMLINK_DEPTH = 40
const fileMutationQueues = new Map<string, Promise<void>>()

type FileMutationQueueOptions = {
  /** Pre-resolved canonical path to key the lock directly without extra filesystem lookups. */
  canonicalPath?: string
  /** Optional custom resolver returning the canonical lock key for `filePath`. */
  resolveKey?: (filePath: string) => Promise<string> | string
}

function normalizeMutationKey(canonicalPath: string): string {
  const normalized = resolve(canonicalPath)
  return process.platform === 'darwin' || process.platform === 'win32'
    ? normalized.toLowerCase()
    : normalized
}

async function resolveExistingAncestor(targetPath: string, followedLinks = 0): Promise<string> {
  try {
    return await realpath(targetPath)
  } catch {
    // Follow dangling symlinks so mutations through a dangling alias serialize with its target.
    if (followedLinks < MAX_SYMLINK_DEPTH) {
      try {
        if ((await lstat(targetPath)).isSymbolicLink()) {
          const linkTarget = await readlink(targetPath)
          const resolvedLink = isAbsolute(linkTarget)
            ? linkTarget
            : resolve(dirname(targetPath), linkTarget)
          return resolveExistingAncestor(resolvedLink, followedLinks + 1)
        }
      } catch {
        // Not a symlink; fall through to resolving nearest existing parent directory.
      }
    }
    const parent = dirname(targetPath)
    if (parent === targetPath) return targetPath
    return join(await resolveExistingAncestor(parent, followedLinks), basename(targetPath))
  }
}

async function resolveMutationKey(
  filePath: string,
  options?: FileMutationQueueOptions
): Promise<string> {
  if (options?.canonicalPath !== undefined) {
    return normalizeMutationKey(options.canonicalPath)
  }
  if (options?.resolveKey !== undefined) {
    return normalizeMutationKey(await options.resolveKey(filePath))
  }
  const resolved = resolve(filePath)
  const canonical = await resolveExistingAncestor(resolved)
  return normalizeMutationKey(canonical)
}

/**
 * Serializes mutations targeting the same canonical file path while allowing
 * mutations to distinct files to execute concurrently. Cleans up queue state
 * as soon as the tail operation settles.
 */
async function withFileMutationQueue<T>(
  filePath: string,
  fn: () => Promise<T>,
  options?: FileMutationQueueOptions
): Promise<T> {
  const key = await resolveMutationKey(filePath, options)
  const previous = fileMutationQueues.get(key) ?? Promise.resolve()
  const current = Promise.withResolvers<void>()
  fileMutationQueues.set(key, current.promise)

  await previous
  try {
    return await fn()
  } finally {
    current.resolve()
    if (fileMutationQueues.get(key) === current.promise) {
      fileMutationQueues.delete(key)
    }
  }
}

export { normalizeMutationKey, withFileMutationQueue, type FileMutationQueueOptions }
