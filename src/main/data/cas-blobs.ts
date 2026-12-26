import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'

import type Database from 'better-sqlite3'
import * as z from 'zod'

import { canonicalJson } from './canonical-json'
import { currentTx } from './mvcc'

const GZIP_THRESHOLD_BYTES = 2 * 1024

const CasJsonSchema = z.json()
type CasJsonValue = z.infer<typeof CasJsonSchema>

type BlobCompression = 'none' | 'gzip'

type PutBlobOptions = {
  encoding?: string
  txId?: number
  now?: number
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

function sha256Buffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * SHA-256 content-addressed blob store backed by SQLite `blobs`.
 *
 * Payloads larger than 2 KiB are transparently gzip-compressed when compression
 * reduces stored byte size. Identical digests deduplicate and increment `ref_count`.
 */
class CasBlobStore {
  constructor(private readonly db: Database.Database) {}

  putText(text: string, options: PutBlobOptions = {}): StoredBlobRef {
    const rawBuffer = Buffer.from(text, 'utf8')
    const digest = sha256Buffer(rawBuffer)
    const encoding = options.encoding ?? 'utf-8'

    const existing = this.db
      .prepare<[string], BlobMetaRow>(
        'SELECT digest, encoding, compression, raw_bytes, stored_bytes, utf16_length, ref_count FROM blobs WHERE digest = ?'
      )
      .get(digest)
    if (existing) {
      this.db.prepare('UPDATE blobs SET ref_count = ref_count + 1 WHERE digest = ?').run(digest)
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

    let compression: BlobCompression = 'none'
    let payload = rawBuffer
    if (rawBuffer.byteLength > GZIP_THRESHOLD_BYTES) {
      const compressed = gzipSync(rawBuffer)
      if (compressed.byteLength < rawBuffer.byteLength) {
        compression = 'gzip'
        payload = compressed
      }
    }

    const now = options.now ?? Date.now()
    const txId = options.txId ?? currentTx(this.db)
    this.db
      .prepare(
        `INSERT INTO blobs (
           digest, encoding, compression, raw_bytes, stored_bytes,
           utf16_length, payload, ref_count, created_tx, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(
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
    const normalized = CasJsonSchema.parse(JSON.parse(JSON.stringify(value)))
    return this.putText(canonicalJson(normalized), { ...options, encoding: 'json' })
  }

  getText(digest: string): string | undefined {
    const row = this.db
      .prepare<[string], BlobPayloadRow>('SELECT compression, payload FROM blobs WHERE digest = ?')
      .get(digest)
    if (!row) return undefined
    const buffer = row.compression === 'gzip' ? gunzipSync(row.payload) : row.payload
    return buffer.toString('utf8')
  }

  getJson(digest: string): CasJsonValue | undefined {
    const text = this.getText(digest)
    if (text === undefined) return undefined
    return CasJsonSchema.parse(JSON.parse(text))
  }

  has(digest: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM blobs WHERE digest = ?').get(digest))
  }

  stat(digest: string): Omit<StoredBlobRef, 'deduplicated'> | undefined {
    const row = this.db
      .prepare<[string], BlobMetaRow>(
        'SELECT digest, encoding, compression, raw_bytes, stored_bytes, utf16_length, ref_count FROM blobs WHERE digest = ?'
      )
      .get(digest)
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
    const result = this.db
      .prepare('UPDATE blobs SET ref_count = ref_count + 1 WHERE digest = ?')
      .run(digest)
    return result.changes > 0
  }

  release(digest: string, options: { prune?: boolean } = {}): number {
    this.db
      .prepare('UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE digest = ?')
      .run(digest)
    const row = this.db
      .prepare<[string], { ref_count: number }>('SELECT ref_count FROM blobs WHERE digest = ?')
      .get(digest)
    if (!row) return 0
    if (options.prune && row.ref_count <= 0) {
      this.db.prepare('DELETE FROM blobs WHERE digest = ? AND ref_count <= 0').run(digest)
      return 0
    }
    return row.ref_count
  }

  pruneUnreferenced(): number {
    const result = this.db.prepare('DELETE FROM blobs WHERE ref_count <= 0').run()
    return result.changes
  }
}

export { CasBlobStore, GZIP_THRESHOLD_BYTES, sha256Buffer }
export type { BlobCompression, CasJsonValue, PutBlobOptions, StoredBlobRef }
