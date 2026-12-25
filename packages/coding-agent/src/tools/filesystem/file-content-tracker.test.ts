import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  FileContentTracker,
  computeContentHash,
  matchesContentHashPrefix,
  shortContentHash,
  verifyFileContent
} from './file-content-tracker'

describe('FileContentTracker', () => {
  it('user records and retrieves file hashes when tracking content, then sha256 metadata and prefix verification match', () => {
    let clock = 1_000
    const tracker = new FileContentTracker({ now: () => (clock += 1) })
    const filePath = join('/workspace', 'src', 'app.ts')
    const content = 'export const answer = 42\n'
    const expectedDigest = computeContentHash(content)

    const recorded = tracker.record(filePath, content)
    expect(recorded).toEqual({
      sha256: expectedDigest,
      updatedAt: 1_001,
      bytes: Buffer.byteLength(content, 'utf8')
    })
    expect(tracker.get(filePath)).toEqual(recorded)
    expect(shortContentHash(expectedDigest)).toBe(expectedDigest.slice(0, 16))

    expect(tracker.verify(filePath, content)).toEqual({
      ok: true,
      currentHash: expectedDigest
    })
    expect(tracker.verify(filePath, content, expectedDigest.slice(0, 16).toUpperCase())).toEqual({
      ok: true,
      currentHash: expectedDigest
    })
    expect(tracker.verify(filePath, content, expectedDigest)).toEqual({
      ok: true,
      currentHash: expectedDigest
    })
  })

  it('user verifies stale or mismatched content when disk diverges, then structured conflict reasons report expected and actual hashes', () => {
    const tracker = new FileContentTracker()
    const filePath = join('/workspace', 'notes.md')
    const v1 = 'version one\n'
    const v2 = 'version two\n'
    const hashV1 = computeContentHash(v1)
    const hashV2 = computeContentHash(v2)

    tracker.record(filePath, v1)

    expect(tracker.verify(filePath, v2)).toEqual({
      ok: false,
      reason: 'stale_since_read',
      expectedHash: hashV1,
      actualHash: hashV2
    })

    expect(tracker.verify(filePath, v2, hashV1.slice(0, 16))).toEqual({
      ok: false,
      reason: 'expected_hash_mismatch',
      expectedHash: hashV1.slice(0, 16),
      actualHash: hashV2
    })

    // Passing the fresh live hash overrides an older session baseline for optimistic CAS retry.
    expect(tracker.verify(filePath, v2, hashV2.slice(0, 16))).toEqual({
      ok: true,
      currentHash: hashV2
    })

    // Rejects prefixes shorter than 16 hex chars or containing non-hex characters.
    expect(matchesContentHashPrefix(hashV2, hashV2.slice(0, 15))).toBe(false)
    expect(matchesContentHashPrefix(hashV2, 'zzzzzzzzzzzzzzzz')).toBe(false)
    expect(verifyFileContent(undefined, filePath, v2, hashV1.slice(0, 16))).toEqual({
      ok: false,
      reason: 'expected_hash_mismatch',
      expectedHash: hashV1.slice(0, 16),
      actualHash: hashV2
    })
  })

  it('user accesses differently cased paths when running on a platform, then key folding matches file-mutation-queue semantics', () => {
    const tracker = new FileContentTracker()
    const lowerPath = join('/workspace', 'config.json')
    const upperPath = join('/workspace', 'CONFIG.JSON')
    const isCaseInsensitive = process.platform === 'darwin' || process.platform === 'win32'

    tracker.record(lowerPath, '{"v":1}')
    expect(tracker.get(upperPath) !== undefined).toBe(isCaseInsensitive)
  })

  it('user records more files than maxEntries when capacity is bounded, then least recently used entries are evicted and clear resets state', () => {
    const tracker = new FileContentTracker({ maxEntries: 2 })
    const fileA = join('/workspace', 'a.txt')
    const fileB = join('/workspace', 'b.txt')
    const fileC = join('/workspace', 'c.txt')

    tracker.record(fileA, 'a')
    tracker.record(fileB, 'b')
    // Touch A so B becomes the least recently used entry.
    expect(tracker.get(fileA)?.sha256).toBe(computeContentHash('a'))

    tracker.record(fileC, 'c')
    expect(tracker.size).toBe(2)
    expect(tracker.get(fileB)).toBeUndefined()
    expect(tracker.get(fileA)?.sha256).toBe(computeContentHash('a'))
    expect(tracker.get(fileC)?.sha256).toBe(computeContentHash('c'))

    expect(tracker.delete(fileA)).toBe(true)
    expect(tracker.delete(fileA)).toBe(false)
    expect(tracker.size).toBe(1)

    tracker.clear()
    expect(tracker.size).toBe(0)
    expect(tracker.get(fileC)).toBeUndefined()
  })
})
