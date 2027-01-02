import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

function normalizeRelPath(relPath: string): string {
  return relPath.replaceAll('\\', '/').replace(/^\.\//, '')
}

function isContainedPath(rootDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(rootDir), resolve(candidatePath))
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel)
}

function assertSafeChildPath(rootDir: string, relPath: string, label = 'target directory'): string {
  const normalized = normalizeRelPath(relPath)
  if (normalized.length === 0 || isAbsolute(relPath) || isAbsolute(normalized)) {
    throw new Error(`Unsafe relative path for ${label}: "${relPath}".`)
  }
  const resolvedRoot = resolve(rootDir)
  const resolvedTarget = resolve(resolvedRoot, normalized)
  const rel = relative(resolvedRoot, resolvedTarget)
  if (rel.length === 0 || !isContainedPath(resolvedRoot, resolvedTarget)) {
    throw new Error(`Path escapes ${label}: "${relPath}".`)
  }
  return resolvedTarget
}

function isMissingFileError(error: Error): boolean {
  return 'code' in error && error.code === 'ENOENT'
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true })
  const tempPath = join(
    dir,
    `.tmp-${basename(filePath)}-${process.pid}-${randomUUID().slice(0, 8)}`
  )
  try {
    await writeFile(tempPath, content, 'utf8')
    await rename(tempPath, filePath)
  } catch (error) {
    await rm(tempPath, { force: true })
    throw error
  }
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function sanitizeSessionDirName(sessionId: string, fallback = 'episode'): string {
  const sanitized = sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
  return sanitized && sanitized !== '.' && sanitized !== '..' ? sanitized : fallback
}

export {
  assertSafeChildPath,
  compareCodeUnits,
  isContainedPath,
  isMissingFileError,
  normalizeRelPath,
  sanitizeSessionDirName,
  writeFileAtomically
}
