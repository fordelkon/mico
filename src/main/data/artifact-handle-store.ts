import type Database from 'better-sqlite3'

import {
  buildFts5Query,
  buildL0Preview,
  chunkTextByLines,
  computeArtifactHandle,
  splitLines
} from './artifact-chunker'
import { CasBlobStore, sha256Buffer, type StoredBlobRef } from './cas-blobs'
import { beginTx } from './mvcc'
import { visibleRuns } from './sessions/branch-history'
import { prepareCached } from './sqlite-database'

const DEFAULT_SEARCH_LIMIT = 10
const MAX_SEARCH_LIMIT = 100
const DEFAULT_REGEX_MAX_MATCHES = 50

type ArtifactHandleMeta = {
  toolName?: string
  toolCallId?: string
  runId?: string
  kind?: string
  txId?: number
  now?: number
  /** Optional caller-computed SHA-256 hex digest of `text` to avoid re-hashing large outputs. */
  precomputedBlobDigest?: string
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
      ? prepareCached<[string, string], ArtifactRun>(
          this.db,
          'SELECT id, branch_id FROM runs WHERE session_id = ? AND id = ?'
        ).get(sessionId, meta.runId)
      : prepareCached<[string], ArtifactRun>(
          this.db,
          "SELECT id, branch_id FROM runs WHERE session_id = ? AND status = 'running'"
        ).get(sessionId)
    if (meta.runId && !run) throw new Error('Artifact run does not belong to this session.')
    prepareCached<[string, string | null, string | null, string | null, string]>(
      this.db,
      `INSERT INTO artifact_run_links(session_id, handle, branch_id, run_id, tool_name)
       SELECT id, ?, COALESCE(?, active_branch_id), ?, ? FROM sessions WHERE id = ?
       ON CONFLICT DO UPDATE SET tool_name = COALESCE(tool_name, excluded.tool_name)`
    ).run(handle, run?.branch_id ?? null, run?.id ?? null, meta.toolName ?? null, sessionId)
  }

  put(
    sessionId: string,
    handle: string,
    text: string,
    meta: ArtifactHandleMeta = {}
  ): StoredBlobRef {
    const runPut = this.db.transaction((): StoredBlobRef => {
      const existing = prepareCached<[string, string], { blob_digest: string }>(
        this.db,
        'SELECT blob_digest FROM artifact_handles WHERE session_id = ? AND handle = ?'
      ).get(sessionId, handle)
      if (existing) {
        const expectedDigest = meta.precomputedBlobDigest ?? sha256Buffer(Buffer.from(text, 'utf8'))
        if (existing.blob_digest !== expectedDigest) {
          throw new Error('The observation handle already belongs to different content.')
        }
        this.linkArtifact(sessionId, handle, meta)
        if (meta.runId || meta.toolCallId || meta.toolName) {
          prepareCached<[string | null, string | null, string | null, string, string]>(
            this.db,
            `UPDATE artifact_handles
             SET run_id = COALESCE(run_id, ?),
                 tool_call_id = COALESCE(tool_call_id, ?),
                 tool_name = COALESCE(tool_name, ?)
             WHERE session_id = ? AND handle = ?`
          ).run(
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
      const blob = this.blobs.putText(text, {
        encoding: 'utf-8',
        txId,
        now,
        precomputedDigest: meta.precomputedBlobDigest
      })
      const preview = buildL0Preview(text)

      prepareCached<
        [
          string,
          string,
          string | null,
          string | null,
          string | null,
          string,
          string,
          string,
          number,
          number,
          number,
          number
        ]
      >(
        this.db,
        `INSERT INTO artifact_handles (
           session_id, handle, run_id, tool_call_id, tool_name, kind,
           blob_digest, l0_preview, byte_length, utf16_length,
           pinned_checkpoint_id, created_tx, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
      ).run(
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
      const insertChunk = prepareCached<
        [string, string, number, number, number, number, number, string]
      >(
        this.db,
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
    return prepareCached<[string, string, string], { blob_digest: string }>(
      this.db,
      `SELECT h.blob_digest FROM artifact_handles h WHERE h.session_id = ? AND h.handle = ?
          AND EXISTS (SELECT 1 ${visibleArtifactLink})`
    ).get(sessionId, handle, sessionId)?.blob_digest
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
      const stmt = prepareCached<[string, string, string]>(
        this.db,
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
    const rows = prepareCached<
      [string, string, string, string | null, string | null, number],
      SearchChunkRow
    >(
      this.db,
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
    ).all(sessionId, ftsQuery, sessionId, options.handle ?? null, options.handle ?? null, limit)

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

export { ArtifactHandleStore }
export type {
  ArtifactHandleMeta,
  ArtifactLineSlice,
  ArtifactRegexMatch,
  ArtifactSearchHit,
  ArtifactSearchOptions,
  ObservationBackingStore,
  StoredArtifactRef
}
