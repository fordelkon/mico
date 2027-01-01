import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

const MAX_CANONICAL_DIR_CACHE_ENTRIES = 256
const CANONICAL_DIR_CACHE_TTL_MS = 2_000

type CanonicalDirCacheEntry = {
  readonly value: string
  readonly expiresAt: number
}

const canonicalDirCache = new Map<string, CanonicalDirCacheEntry>()
const canonicalDirInFlight = new Map<string, Promise<string>>()

function storeCanonicalDirectory(lexical: string, canonical: string): void {
  if (canonicalDirCache.size >= MAX_CANONICAL_DIR_CACHE_ENTRIES) {
    const oldest = canonicalDirCache.keys().next().value
    if (oldest !== undefined) {
      canonicalDirCache.delete(oldest)
    }
  }
  canonicalDirCache.set(lexical, {
    value: canonical,
    expiresAt: performance.now() + CANONICAL_DIR_CACHE_TTL_MS
  })
}

async function resolveCanonicalDirectory(cwd: string): Promise<string> {
  const lexical = resolve(cwd)
  const now = performance.now()
  const cached = canonicalDirCache.get(lexical)
  if (cached !== undefined) {
    if (cached.expiresAt > now) {
      canonicalDirCache.delete(lexical)
      canonicalDirCache.set(lexical, cached)
      return cached.value
    }
    canonicalDirCache.delete(lexical)
  }

  const existing = canonicalDirInFlight.get(lexical)
  if (existing !== undefined) return existing

  const pending = (async (): Promise<string> => {
    try {
      const resolved = await realpath(lexical)
      storeCanonicalDirectory(lexical, resolved)
      return resolved
    } catch {
      return lexical
    } finally {
      canonicalDirInFlight.delete(lexical)
    }
  })()
  canonicalDirInFlight.set(lexical, pending)
  return pending
}

function isWithinDirectory(baseDir: string, candidatePath: string): boolean {
  const rel = relative(baseDir, candidatePath)
  return (
    rel === '' ||
    (!rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) &&
      rel !== '..' &&
      !isAbsolute(rel))
  )
}

export { isWithinDirectory, resolveCanonicalDirectory }
