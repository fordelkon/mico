import { realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

const fileMutationQueues = new Map<string, Promise<void>>()

async function resolveExistingAncestor(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath)
  } catch {
    const parent = dirname(targetPath)
    if (parent === targetPath) return targetPath
    return join(await resolveExistingAncestor(parent), basename(targetPath))
  }
}

async function resolveMutationKey(filePath: string): Promise<string> {
  const resolved = resolve(filePath)
  const canonical = await resolveExistingAncestor(resolved)
  return process.platform === 'darwin' || process.platform === 'win32'
    ? canonical.toLowerCase()
    : canonical
}

/**
 * Serializes mutations targeting the same canonical file path while allowing
 * mutations to distinct files to execute concurrently. Cleans up queue state
 * as soon as the tail operation settles.
 */
async function withFileMutationQueue<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = await resolveMutationKey(filePath)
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

export { withFileMutationQueue }
