import { createHash } from 'node:crypto'
import { constants as zlibConstants, gunzipSync, gzipSync } from 'node:zlib'

import type Database from 'better-sqlite3'
import * as z from 'zod'

import { canonicalJsonFromUnknown } from './canonical-json'
import { currentTx } from './mvcc'
import { prepareCached } from './sqlite-database'

const GZIP_THRESHOLD_BYTES = 2 * 1024
const DEFAULT_VERIFIED_LRU_MAX_BYTES = 32 * 1024 * 1024
const MAX_VERIFIED_LRU_ENTRY_BYTES = 2 * 1024 * 1024

const CasJsonSchema = z.json()
type CasJsonValue = z.infer<typeof CasJsonSchema>

type BlobCompression = 'none' | 'gzip'

type PutBlobOptions = {
  encoding?: string
  txId?: number
  now?: number
  /** Optional caller-computed SHA-256 hex digest of the UTF-8 text to skip duplicate hashing. */
  precomputedDigest?: string
}

type StoredBlobRef = {
  digest: string
  encoding: string
  compression: BlobCompression
  rawBytes: number
  storedBytes: number
  utf16Length: number
  refCount: number
  deduplicated: boolean
}

type BlobMetaRow = {
  digest: string
  encoding: string
  compression: BlobCompression
  raw_bytes: number
  stored_bytes: number
  utf16_length: number
  ref_count: number
}

type BlobPayloadRow = {
  compression: BlobCompression
  payload: Buffer
}

type VerifiedLruEntry = {
  text: string
  bytes: number
}

class VerifiedBlobTextLru {
  private readonly entries = new Map<string, VerifiedLruEntry>()
  private totalBytes = 0

  constructor(
    private readonly maxBytes = DEFAULT_VERIFIED_LRU_MAX_BYTES,
    private readonly maxEntryBytes = MAX_VERIFIED_LRU_ENTRY_BYTES
  ) {}

  get(digest: string): string | undefined {
    const existing = this.entries.get(digest)
    if (!existing) return undefined
    this.entries.delete(digest)
    this.entries.set(digest, existing)
    return existing.text
  }

  set(digest: string, text: string, byteLength: number): void {
    if (byteLength > this.maxEntryBytes || byteLength > this.maxBytes) return
    const prior = this.entries.get(digest)
    if (prior) {
      this.totalBytes -= prior.bytes
      this.entries.delete(digest)
    }
    while (this.totalBytes + byteLength > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.entries.get(oldestKey)
      if (oldest) this.totalBytes -= oldest.bytes
      this.entries.delete(oldestKey)
    }
    this.entries.set(digest, { text, bytes: byteLength })
    this.totalBytes += byteLength
  }

  delete(digest: string): void {
    const existing = this.entries.get(digest)
    if (!existing) return
    this.totalBytes -= existing.bytes
    this.entries.delete(digest)
  }
}

const verifiedCacheByConnection = new WeakMap<Database.Database, VerifiedBlobTextLru>()

function getVerifiedCache(db: Database.Database): VerifiedBlobTextLru {
  let cache = verifiedCacheByConnection.get(db)
  if (!cache) {
    cache = new VerifiedBlobTextLru()
    verifiedCacheByConnection.set(db, cache)
  }
  return cache
}

const SELECT_BLOB_META_SQL =
  'SELECT digest, encoding, compression, raw_bytes, stored_bytes, utf16_length, ref_count FROM blobs WHERE digest = ?'
const RETAIN_BLOB_SQL = 'UPDATE blobs SET ref_count = ref_count + 1 WHERE digest = ?'
const INSERT_BLOB_SQL = `INSERT INTO blobs (
  digest, encoding, compression, raw_bytes, stored_bytes,
  utf16_length, payload, ref_count, created_tx, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
const SELECT_BLOB_PAYLOAD_SQL = 'SELECT compression, payload FROM blobs WHERE digest = ?'
const HAS_BLOB_SQL = 'SELECT 1 FROM blobs WHERE digest = ?'
const DECREMENT_BLOB_REF_SQL = 'UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = ?'
const SELECT_BLOB_REF_COUNT_SQL = 'SELECT ref_count FROM blobs WHERE digest = ?'
const DELETE_BLOB_IF_UNREFERENCED_SQL = 'DELETE FROM blobs WHERE digest = ? AND ref_count <= 0'
const PRUNE_UNREFERENCED_BLOBS_SQL = 'DELETE FROM blobs WHERE ref_count <= 0 RETURNING digest'

function sha256Buffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * SHA-256 content-addressed blob store backed by SQLite `blobs` with a
 * connection-scoped 32 MiB verified-text LRU cache populated exclusively
 * after read-time decompression and SHA-256 verification.
 *
 * Payloads larger than 2 KiB are transparently gzip-compressed (`Z_BEST_SPEED`)
 * when compression reduces stored byte size. Identical digests deduplicate and
 * increment `ref_count`.
 */
class CasBlobStore {
  constructor(private readonly db: Database.Database) {}

  putText(text: string, options: PutBlobOptions = {}): StoredBlobRef {
    const encoding = options.encoding ?? 'utf-8'
    let rawBuffer: Buffer | undefined
    const digest =
      options.precomputedDigest ??
      (() => {
        rawBuffer = Buffer.from(text, 'utf8')
        return sha256Buffer(rawBuffer)
      })()

    const existing = prepareCached<[string], BlobMetaRow>(this.db, SELECT_BLOB_META_SQL).get(digest)
    if (existing) {
      prepareCached<[string]>(this.db, RETAIN_BLOB_SQL).run(digest)
      return {
        digest: existing.digest,
        encoding: existing.encoding,
        compression: existing.compression,
        rawBytes: existing.raw_bytes,
        storedBytes: existing.stored_bytes,
        utf16Length: existing.utf16_length,
        refCount: existing.ref_count + 1,
        deduplicated: true
      }
    }

    rawBuffer ??= Buffer.from(text, 'utf8')
    let compression: BlobCompression = 'none'
    let payload = rawBuffer
    if (rawBuffer.byteLength > GZIP_THRESHOLD_BYTES) {
      const compressed = gzipSync(rawBuffer, { level: zlibConstants.Z_BEST_SPEED })
      if (compressed.byteLength < rawBuffer.byteLength) {
        compression = 'gzip'
        payload = compressed
      }
    }

    const now = options.now ?? Date.now()
    const txId = options.txId ?? currentTx(this.db)
    prepareCached<
      [string, string, BlobCompression, number, number, number, Buffer, number, number]
    >(this.db, INSERT_BLOB_SQL).run(
      digest,
      encoding,
      compression,
      rawBuffer.byteLength,
      payload.byteLength,
      text.length,
      payload,
      txId,
      now
    )

    return {
      digest,
      encoding,
      compression,
      rawBytes: rawBuffer.byteLength,
      storedBytes: payload.byteLength,
      utf16Length: text.length,
      refCount: 1,
      deduplicated: false
    }
  }

  putJson(value: CasJsonValue, options: Omit<PutBlobOptions, 'encoding'> = {}): StoredBlobRef {
    return this.putText(canonicalJsonFromUnknown(value), { ...options, encoding: 'json' })
  }

  getText(digest: string): string | undefined {
    const cache = getVerifiedCache(this.db)
    const cached = cache.get(digest)
    if (cached !== undefined) return cached

    const row = prepareCached<[string], BlobPayloadRow>(this.db, SELECT_BLOB_PAYLOAD_SQL).get(
      digest
    )
    if (!row) return undefined
    const buffer = row.compression === 'gzip' ? gunzipSync(row.payload) : row.payload
    const text = buffer.toString('utf8')
    if (sha256Buffer(buffer) === digest) {
      cache.set(digest, text, buffer.byteLength)
    }
    return text
  }

  /**
   * Reads a CAS blob, verifying SHA-256 integrity on first disk read and caching
   * immutable verified text in the 32 MiB LRU so subsequent reads skip both
   * `gunzipSync` and SHA-256 re-hashing.
   */
  getVerifiedText(digest: string, expectedDigest?: string): string | undefined {
    if (expectedDigest !== undefined && expectedDigest !== digest) {
      // Still probe existence so missing blobs report missing vs digest mismatch consistently.
      const exists = this.has(digest)
      if (!exists) return undefined
      throw new Error('Runtime event payload digest does not match its stored value.')
    }
    const cache = getVerifiedCache(this.db)
    const cached = cache.get(digest)
    if (cached !== undefined) return cached

    const row = prepareCached<[string], BlobPayloadRow>(this.db, SELECT_BLOB_PAYLOAD_SQL).get(
      digest
    )
    if (!row) return undefined
    let buffer: Buffer
    try {
      buffer = row.compression === 'gzip' ? gunzipSync(row.payload) : row.payload
    } catch {
      throw new Error('Runtime event payload digest does not match its stored value.')
    }
    const actual = sha256Buffer(buffer)
    if (actual !== digest) {
      throw new Error('Runtime event payload digest does not match its stored value.')
    }
    const text = buffer.toString('utf8')
    cache.set(digest, text, buffer.byteLength)
    return text
  }

  getJson(digest: string): CasJsonValue | undefined {
    const text = this.getText(digest)
    if (text === undefined) return undefined
    return CasJsonSchema.parse(JSON.parse(text))
  }

  has(digest: string): boolean {
    return Boolean(prepareCached<[string]>(this.db, HAS_BLOB_SQL).get(digest))
  }

  stat(digest: string): Omit<StoredBlobRef, 'deduplicated'> | undefined {
    const row = prepareCached<[string], BlobMetaRow>(this.db, SELECT_BLOB_META_SQL).get(digest)
    if (!row) return undefined
    return {
      digest: row.digest,
      encoding: row.encoding,
      compression: row.compression,
      rawBytes: row.raw_bytes,
      storedBytes: row.stored_bytes,
      utf16Length: row.utf16_length,
      refCount: row.ref_count
    }
  }

  retain(digest: string): boolean {
    const result = prepareCached<[string]>(this.db, RETAIN_BLOB_SQL).run(digest)
    return result.changes > 0
  }

  release(digest: string, options: { prune?: boolean } = {}): number {
    prepareCached<[string]>(this.db, DECREMENT_BLOB_REF_SQL).run(digest)
    const row = prepareCached<[string], { ref_count: number }>(
      this.db,
      SELECT_BLOB_REF_COUNT_SQL
    ).get(digest)
    if (!row) {
      getVerifiedCache(this.db).delete(digest)
      return 0
    }
    if (options.prune && row.ref_count <= 0) {
      const deleted = prepareCached<[string]>(this.db, DELETE_BLOB_IF_UNREFERENCED_SQL).run(digest)
      if (deleted.changes > 0) {
        getVerifiedCache(this.db).delete(digest)
      }
      return 0
    }
    return row.ref_count
  }

  pruneUnreferenced(): number {
    const deleted = prepareCached<[], { digest: string }>(
      this.db,
      PRUNE_UNREFERENCED_BLOBS_SQL
    ).all()
    if (deleted.length > 0) {
      const cache = getVerifiedCache(this.db)
      for (const row of deleted) {
        cache.delete(row.digest)
      }
    }
    return deleted.length
  }
}

export {
  CasBlobStore,
  DEFAULT_VERIFIED_LRU_MAX_BYTES,
  GZIP_THRESHOLD_BYTES,
  MAX_VERIFIED_LRU_ENTRY_BYTES,
  sha256Buffer
}
export type { BlobCompression, CasJsonValue, PutBlobOptions, StoredBlobRef }
