import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'

import type Database from 'better-sqlite3'
import * as z from 'zod'

import { canonicalJson } from './canonical-json'
import { beginTx, currentTx } from './mvcc'
import { visibleRuns } from './sessions/branch-history'

const GZIP_THRESHOLD_BYTES = 2 * 1024
const CHUNK_TARGET_BYTES = 4 * 1024
const L0_PREVIEW_MAX_CHARS = 256
const DEFAULT_SEARCH_LIMIT = 10
const MAX_SEARCH_LIMIT = 100
const DEFAULT_REGEX_MAX_MATCHES = 50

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

type ArtifactHandleMeta = {
  toolName?: string
  toolCallId?: string
  runId?: string
  kind?: string
  txId?: number
  now?: number
}

type ArtifactSearchOptions = {
  handle?: string
  limit?: number
}

type ArtifactSearchHit = {
  handle: string
  toolName: string | null
  startLine: number
  endLine: number
  snippet: string
  score: number
}

type ArtifactLineSlice = {
  text: string
  totalLines: number
  startLine: number
  endLine: number
}

type ArtifactRegexMatch = {
  line: number
  text: string
}

type StoredArtifactRef = {
  handle: string
  blob: StoredBlobRef
}

type ObservationBackingStore = {
  get(handle: string): string | undefined
  has(handle: string): boolean
  put(
    handle: string,
    text: string,
    meta?: { toolName?: string; toolCallId?: string; runId?: string; kind?: string }
  ): void
  pinHandles(handles: ReadonlySet<string>, checkpointId: string): number
  search(query: string, options?: ArtifactSearchOptions): ArtifactSearchHit[]
  readLines(handle: string, startLine: number, endLine: number): ArtifactLineSlice | undefined
  searchRegex(
    handle: string,
    pattern: string,
    maxMatches?: number
  ): ArtifactRegexMatch[] | undefined
}

type ArtifactChunk = {
  chunkIndex: number
  startLine: number
  endLine: number
  byteOffset: number
  byteLength: number
  content: string
}

/**
 * Computes the deterministic 24-hex observation handle (`sha256(utf16le).slice(0, 24)`)
 * matching `TurnObservations` in `@mico/coding-agent`.
 */
function computeArtifactHandle(text: string): string {
  return createHash('sha256').update(text, 'utf16le').digest('hex').slice(0, 24)
}

function sha256Buffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

function buildL0Preview(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= L0_PREVIEW_MAX_CHARS) return collapsed
  let end = L0_PREVIEW_MAX_CHARS - 1
  const before = collapsed.charCodeAt(end - 1)
  const after = collapsed.charCodeAt(end)
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--
  return `${collapsed.slice(0, end)}…`
}

function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function sliceUtf8Bounded(text: string, maxBytes: number): string[] {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text]
  const slices: string[] = []
  let start = 0
  while (start < text.length) {
    let low = 1
    let high = Math.min(text.length - start, maxBytes)
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (Buffer.byteLength(text.slice(start, start + mid), 'utf8') <= maxBytes) low = mid
      else high = mid - 1
    }
    let end = start + low
    if (end < text.length) {
      const before = text.charCodeAt(end - 1)
      const after = text.charCodeAt(end)
      if (
        before >= 0xd800 &&
        before <= 0xdbff &&
        after >= 0xdc00 &&
        after <= 0xdfff &&
        end > start + 1
      ) {
        end--
      }
    }
    slices.push(text.slice(start, end))
    start = end
  }
  return slices
}

/**
 * Splits text into ~4 KiB line-aligned chunks so FTS5 BM25 hits report accurate
 * 1-based line ranges and oversized single-line payloads remain bounded.
 */
function chunkTextByLines(text: string): ArtifactChunk[] {
  const lines = splitLines(text)
  if (lines.length === 0) return []

  const chunks: ArtifactChunk[] = []
  let bufferLines: string[] = []
  let bufferBytes = 0
  let chunkStartLine = 1
  let byteCursor = 0
  let chunkStartByteOffset = 0

  const flush = (endLine: number): void => {
    if (bufferLines.length === 0) return
    const content = bufferLines.join('\n')
    const byteLength = Buffer.byteLength(content, 'utf8')
    chunks.push({
      chunkIndex: chunks.length,
      startLine: chunkStartLine,
      endLine,
      byteOffset: chunkStartByteOffset,
      byteLength,
      content
    })
    bufferLines = []
    bufferBytes = 0
  }

  for (let i = 0; i < lines.length; i++) {
    const lineNumber = i + 1
    const line = lines[i]
    const lineBytes = Buffer.byteLength(line, 'utf8')
    const separatorBytes = i === 0 ? 0 : 1

    if (lineBytes > CHUNK_TARGET_BYTES) {
      flush(lineNumber - 1)
      let subOffset = byteCursor + separatorBytes
      for (const piece of sliceUtf8Bounded(line, CHUNK_TARGET_BYTES)) {
        const pieceBytes = Buffer.byteLength(piece, 'utf8')
        chunks.push({
          chunkIndex: chunks.length,
          startLine: lineNumber,
          endLine: lineNumber,
          byteOffset: subOffset,
          byteLength: pieceBytes,
          content: piece
        })
        subOffset += pieceBytes
      }
      byteCursor += separatorBytes + lineBytes
      chunkStartLine = lineNumber + 1
      chunkStartByteOffset = byteCursor + 1
      continue
    }

    const addedBytes = bufferLines.length === 0 ? lineBytes : 1 + lineBytes
    if (bufferLines.length > 0 && bufferBytes + addedBytes > CHUNK_TARGET_BYTES) {
      flush(lineNumber - 1)
      chunkStartLine = lineNumber
      chunkStartByteOffset = byteCursor + separatorBytes
    } else if (bufferLines.length === 0) {
      chunkStartLine = lineNumber
      chunkStartByteOffset = byteCursor + separatorBytes
    }

    bufferLines.push(line)
    bufferBytes += bufferLines.length === 1 ? lineBytes : 1 + lineBytes
    byteCursor += separatorBytes + lineBytes
  }

  flush(lines.length)
  return chunks
}

/**
 * Escapes an arbitrary query string into a safe FTS5 MATCH expression by quoting
 * every whitespace-delimited token. Prevents FTS5 syntax errors on punctuation or operators.
 */
function buildFts5Query(rawQuery: string): string | null {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0 && /[\p{L}\p{N}]/u.test(token))
  if (tokens.length === 0) return null
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(' ')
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

type SearchChunkRow = {
  handle: string
  tool_name: string | null
  start_line: number
  end_line: number
  snippet: string
  rank: number
}

// Each use belongs to one branch. Only uses tied to a visible run can cross a fork.
const visibleArtifactLink = `
  FROM artifact_run_links a JOIN sessions s ON s.id = a.session_id
  WHERE a.session_id = h.session_id AND a.handle = h.handle
    AND (a.branch_id = s.active_branch_id OR a.run_id IN (${visibleRuns}))`

/**
 * Restart-durable artifact store backed by `artifact_handles`, `artifact_chunks`,
 * `artifact_chunks_fts` (FTS5 unicode61), and `CasBlobStore`.
 */
class ArtifactHandleStore {
  readonly blobs: CasBlobStore

  constructor(
    private readonly db: Database.Database,
    blobs?: CasBlobStore
  ) {
    this.blobs = blobs ?? new CasBlobStore(db)
  }

  private linkArtifact(sessionId: string, handle: string, meta: ArtifactHandleMeta): void {
    // Some tools spill before the execution ledger settles and supply no run id.
    type ArtifactRun = { id: string; branch_id: string }
    const run = meta.runId
      ? this.db
          .prepare<[string, string], ArtifactRun>(
            'SELECT id, branch_id FROM runs WHERE session_id = ? AND id = ?'
          )
          .get(sessionId, meta.runId)
      : this.db
          .prepare<[string], ArtifactRun>(
            "SELECT id, branch_id FROM runs WHERE session_id = ? AND status = 'running'"
          )
          .get(sessionId)
    if (meta.runId && !run) throw new Error('Artifact run does not belong to this session.')
    this.db
      .prepare(
        `INSERT INTO artifact_run_links(session_id, handle, branch_id, run_id, tool_name)
       SELECT id, ?, COALESCE(?, active_branch_id), ?, ? FROM sessions WHERE id = ?
       ON CONFLICT DO UPDATE SET tool_name = COALESCE(tool_name, excluded.tool_name)`
      )
      .run(handle, run?.branch_id ?? null, run?.id ?? null, meta.toolName ?? null, sessionId)
  }

  put(
    sessionId: string,
    handle: string,
    text: string,
    meta: ArtifactHandleMeta = {}
  ): StoredBlobRef {
    const runPut = this.db.transaction((): StoredBlobRef => {
      const existing = this.db
        .prepare<[string, string], { blob_digest: string }>(
          'SELECT blob_digest FROM artifact_handles WHERE session_id = ? AND handle = ?'
        )
        .get(sessionId, handle)
      if (existing) {
        if (existing.blob_digest !== sha256Buffer(Buffer.from(text, 'utf8'))) {
          throw new Error('The observation handle already belongs to different content.')
        }
        this.linkArtifact(sessionId, handle, meta)
        if (meta.runId || meta.toolCallId || meta.toolName) {
          this.db
            .prepare(
              `UPDATE artifact_handles
               SET run_id = COALESCE(run_id, ?),
                   tool_call_id = COALESCE(tool_call_id, ?),
                   tool_name = COALESCE(tool_name, ?)
               WHERE session_id = ? AND handle = ?`
            )
            .run(
              meta.runId ?? null,
              meta.toolCallId ?? null,
              meta.toolName ?? null,
              sessionId,
              handle
            )
        }
        const stat = this.blobs.stat(existing.blob_digest)
        if (stat) return { ...stat, deduplicated: true }
      }

      const now = meta.now ?? Date.now()
      const txId =
        meta.txId ??
        beginTx(this.db, {
          sessionId,
          actor: 'artifact-store',
          op: 'put_artifact',
          now
        })
      const blob = this.blobs.putText(text, { encoding: 'utf-8', txId, now })
      const preview = buildL0Preview(text)

      this.db
        .prepare(
          `INSERT INTO artifact_handles (
             session_id, handle, run_id, tool_call_id, tool_name, kind,
             blob_digest, l0_preview, byte_length, utf16_length,
             pinned_checkpoint_id, created_tx, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
        )
        .run(
          sessionId,
          handle,
          meta.runId ?? null,
          meta.toolCallId ?? null,
          meta.toolName ?? null,
          meta.kind ?? 'tool_output',
          blob.digest,
          preview,
          blob.rawBytes,
          blob.utf16Length,
          txId,
          now
        )

      this.linkArtifact(sessionId, handle, meta)
      const insertChunk = this.db.prepare(
        `INSERT INTO artifact_chunks (
           session_id, handle, chunk_index, start_line, end_line,
           byte_offset, byte_length, content
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      for (const chunk of chunkTextByLines(text)) {
        insertChunk.run(
          sessionId,
          handle,
          chunk.chunkIndex,
          chunk.startLine,
          chunk.endLine,
          chunk.byteOffset,
          chunk.byteLength,
          chunk.content
        )
      }

      return blob
    })
    return runPut()
  }

  putText(sessionId: string, text: string, meta: ArtifactHandleMeta = {}): StoredArtifactRef {
    const handle = computeArtifactHandle(text)
    const blob = this.put(sessionId, handle, text, meta)
    return { handle, blob }
  }

  private visibleDigest(sessionId: string, handle: string): string | undefined {
    return this.db
      .prepare<[string, string, string], { blob_digest: string }>(
        `SELECT h.blob_digest FROM artifact_handles h WHERE h.session_id = ? AND h.handle = ?
          AND EXISTS (SELECT 1 ${visibleArtifactLink})`
      )
      .get(sessionId, handle, sessionId)?.blob_digest
  }

  get(sessionId: string, handle: string): string | undefined {
    const digest = this.visibleDigest(sessionId, handle)
    return digest === undefined ? undefined : this.blobs.getText(digest)
  }

  has(sessionId: string, handle: string): boolean {
    return this.visibleDigest(sessionId, handle) !== undefined
  }

  pinHandles(sessionId: string, handles: ReadonlySet<string>, checkpointId: string): number {
    if (handles.size === 0) return 0
    const runPin = this.db.transaction((): number => {
      const stmt = this.db.prepare(
        'UPDATE artifact_handles SET pinned_checkpoint_id = ? WHERE session_id = ? AND handle = ?'
      )
      let pinned = 0
      for (const handle of handles) {
        if (!this.has(sessionId, handle)) continue
        pinned += stmt.run(checkpointId, sessionId, handle).changes
      }
      return pinned
    })
    return runPin()
  }

  search(
    sessionId: string,
    query: string,
    options: ArtifactSearchOptions = {}
  ): ArtifactSearchHit[] {
    const ftsQuery = buildFts5Query(query)
    if (!ftsQuery) return []
    const requestedLimit = options.limit ?? DEFAULT_SEARCH_LIMIT
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(requestedLimit)))
      : DEFAULT_SEARCH_LIMIT

    // Filter before ranking and limiting, including when several runs share the same content.
    const rows = this.db
      .prepare<[string, string, string, string | null, string | null, number], SearchChunkRow>(
        `SELECT h.handle, origin.tool_name, h.start_line, h.end_line,
                snippet(artifact_chunks_fts, 0, '[', ']', '...', 24) AS snippet,
                bm25(artifact_chunks_fts) AS rank
         FROM artifact_chunks_fts
         JOIN artifact_chunks h ON h.id = artifact_chunks_fts.rowid
         JOIN artifact_run_links origin ON origin.rowid = (
           SELECT a.rowid ${visibleArtifactLink}
           ORDER BY a.tool_name IS NULL, a.rowid LIMIT 1
         )
         WHERE artifact_chunks_fts MATCH ? AND h.session_id = ? AND (? IS NULL OR h.handle = ?)
         ORDER BY rank ASC, h.handle ASC, h.chunk_index ASC
         LIMIT ?`
      )
      .all(sessionId, ftsQuery, sessionId, options.handle ?? null, options.handle ?? null, limit)

    return rows.map((row) => ({
      handle: row.handle,
      toolName: row.tool_name,
      startLine: row.start_line,
      endLine: row.end_line,
      snippet: row.snippet,
      score: row.rank === 0 ? 0 : -row.rank
    }))
  }

  readLines(
    sessionId: string,
    handle: string,
    startLine: number,
    endLine: number
  ): ArtifactLineSlice | undefined {
    const text = this.get(sessionId, handle)
    if (text === undefined) return undefined
    const lines = splitLines(text)
    const totalLines = lines.length
    const clampedStart = Math.max(1, Math.floor(startLine))
    const clampedEnd = Math.min(totalLines, Math.floor(endLine))
    if (totalLines === 0 || clampedStart > totalLines || clampedEnd < clampedStart) {
      return {
        text: '',
        totalLines,
        startLine: clampedStart,
        endLine: clampedStart - 1
      }
    }
    return {
      text: lines.slice(clampedStart - 1, clampedEnd).join('\n'),
      totalLines,
      startLine: clampedStart,
      endLine: clampedEnd
    }
  }

  searchRegex(
    sessionId: string,
    handle: string,
    pattern: string,
    maxMatches = DEFAULT_REGEX_MAX_MATCHES
  ): ArtifactRegexMatch[] | undefined {
    const text = this.get(sessionId, handle)
    if (text === undefined) return undefined
    const regex = new RegExp(pattern)
    const limit = Number.isFinite(maxMatches)
      ? Math.max(0, Math.floor(maxMatches))
      : DEFAULT_REGEX_MAX_MATCHES
    const lines = splitLines(text)
    const matches: ArtifactRegexMatch[] = []
    for (let i = 0; i < lines.length && matches.length < limit; i++) {
      if (regex.test(lines[i])) {
        matches.push({ line: i + 1, text: lines[i] })
      }
    }
    return matches
  }

  createObservationBackingStore(sessionId: string): ObservationBackingStore {
    return {
      get: (handle) => this.get(sessionId, handle),
      has: (handle) => this.has(sessionId, handle),
      put: (handle, text, meta) => {
        this.put(sessionId, handle, text, meta)
      },
      pinHandles: (handles, checkpointId) => this.pinHandles(sessionId, handles, checkpointId),
      search: (query, options) => this.search(sessionId, query, options),
      readLines: (handle, startLine, endLine) =>
        this.readLines(sessionId, handle, startLine, endLine),
      searchRegex: (handle, pattern, maxMatches) =>
        this.searchRegex(sessionId, handle, pattern, maxMatches)
    }
  }
}

export { ArtifactHandleStore, CasBlobStore, GZIP_THRESHOLD_BYTES, computeArtifactHandle }
export type {
  ArtifactHandleMeta,
  ArtifactLineSlice,
  ArtifactRegexMatch,
  ArtifactSearchHit,
  ArtifactSearchOptions,
  BlobCompression,
  CasJsonValue,
  ObservationBackingStore,
  PutBlobOptions,
  StoredArtifactRef,
  StoredBlobRef
}
