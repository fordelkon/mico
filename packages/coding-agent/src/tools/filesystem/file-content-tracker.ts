import { createHash } from 'node:crypto'

import { normalizeMutationKey } from './file-mutation-queue'

const DEFAULT_MAX_TRACKED_FILES = 2_048
const SHORT_HASH_LENGTH = 16
const EXPECTED_HASH_PATTERN = /^[a-f0-9]{16,64}$/i

type FileContentRecord = {
  readonly sha256: string
  readonly updatedAt: number
  readonly bytes: number
}

type FileContentVerifyResult =
  | {
      readonly ok: true
      readonly currentHash: string
    }
  | {
      readonly ok: false
      readonly reason: 'expected_hash_mismatch' | 'stale_since_read'
      readonly expectedHash: string
      readonly actualHash: string
    }

type FileContentTrackerOptions = {
  readonly maxEntries?: number
  readonly now?: () => number
}

/** Computes the lowercase 64-character hexadecimal SHA-256 digest of UTF-8 text. */
function computeContentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

/** Formats the canonical 16-character SHA-256 prefix surfaced in tool details and conflicts. */
function shortContentHash(sha256: string): string {
  return sha256.slice(0, SHORT_HASH_LENGTH)
}

/** Checks whether a 16..64 hex prefix or full digest matches a 64-hex SHA-256 hash. */
function matchesContentHashPrefix(actualSha256: string, expectedHash: string): boolean {
  const normalized = expectedHash.trim().toLowerCase()
  if (!EXPECTED_HASH_PATTERN.test(normalized)) return false
  return actualSha256.startsWith(normalized)
}

/**
 * Verifies live file content against an explicit `expectedHash` (16..64 hex prefix or full digest)
 * and, when no explicit hash is given, against any baseline recorded in `tracker`.
 */
function verifyFileContent(
  tracker: FileContentTracker | undefined,
  canonicalPath: string,
  currentContent: string,
  expectedHash?: string
): FileContentVerifyResult {
  if (tracker) {
    return tracker.verify(canonicalPath, currentContent, expectedHash)
  }
  const currentHash = computeContentHash(currentContent)
  if (expectedHash !== undefined) {
    const normalizedExpected = expectedHash.trim().toLowerCase()
    if (!matchesContentHashPrefix(currentHash, normalizedExpected)) {
      return {
        ok: false,
        reason: 'expected_hash_mismatch',
        expectedHash: normalizedExpected,
        actualHash: currentHash
      }
    }
  }
  return { ok: true, currentHash }
}

/**
 * Bounded session-scoped ledger mapping canonical workspace paths to their last observed
 * SHA-256 content digest for optimistic compare-and-swap (CAS) mutation checks.
 */
class FileContentTracker {
  readonly #entries = new Map<string, FileContentRecord>()
  readonly #maxEntries: number
  readonly #now: () => number

  constructor(options: FileContentTrackerOptions = {}) {
    this.#maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_TRACKED_FILES))
    this.#now = options.now ?? Date.now
  }

  get size(): number {
    return this.#entries.size
  }

  record(canonicalPath: string, content: string): FileContentRecord {
    const key = normalizeMutationKey(canonicalPath)
    const entry: FileContentRecord = {
      sha256: computeContentHash(content),
      updatedAt: this.#now(),
      bytes: Buffer.byteLength(content, 'utf8')
    }
    if (this.#entries.has(key)) {
      this.#entries.delete(key)
    }
    this.#entries.set(key, entry)
    while (this.#entries.size > this.#maxEntries) {
      const oldestKey = this.#entries.keys().next().value
      if (oldestKey === undefined) break
      this.#entries.delete(oldestKey)
    }
    return entry
  }

  get(canonicalPath: string): FileContentRecord | undefined {
    const key = normalizeMutationKey(canonicalPath)
    const entry = this.#entries.get(key)
    if (entry === undefined) return undefined
    // Refresh recency so hot files stay resident under LRU eviction.
    this.#entries.delete(key)
    this.#entries.set(key, entry)
    return entry
  }

  verify(
    canonicalPath: string,
    currentContent: string,
    expectedHash?: string
  ): FileContentVerifyResult {
    const currentHash = computeContentHash(currentContent)
    if (expectedHash !== undefined) {
      const normalizedExpected = expectedHash.trim().toLowerCase()
      if (!matchesContentHashPrefix(currentHash, normalizedExpected)) {
        return {
          ok: false,
          reason: 'expected_hash_mismatch',
          expectedHash: normalizedExpected,
          actualHash: currentHash
        }
      }
      return { ok: true, currentHash }
    }

    const tracked = this.get(canonicalPath)
    if (tracked !== undefined && tracked.sha256 !== currentHash) {
      return {
        ok: false,
        reason: 'stale_since_read',
        expectedHash: tracked.sha256,
        actualHash: currentHash
      }
    }
    return { ok: true, currentHash }
  }

  delete(canonicalPath: string): boolean {
    return this.#entries.delete(normalizeMutationKey(canonicalPath))
  }

  clear(): void {
    this.#entries.clear()
  }
}

export {
  DEFAULT_MAX_TRACKED_FILES,
  EXPECTED_HASH_PATTERN,
  FileContentTracker,
  SHORT_HASH_LENGTH,
  computeContentHash,
  matchesContentHashPrefix,
  shortContentHash,
  verifyFileContent,
  type FileContentRecord,
  type FileContentTrackerOptions,
  type FileContentVerifyResult
}
