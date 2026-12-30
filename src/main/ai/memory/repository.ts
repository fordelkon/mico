import type { MemoryDatabase } from '@main/data/memory/database'
import type { MemoryRecord } from '@mico/coding-agent/knowledge'
import type { MemoryScope } from '@mico/protocol'
import { MemorySettingsSchema } from '@shared/ipc/schemas/memory'
import * as z from 'zod'
import { verifyMemoryEvidence } from './evidence'
import {
  buildFtsMatchQuery,
  buildWideFtsTokens,
  extractDistinctiveTerms,
  type PackedRecall,
  packRecallSummaries,
  selectRecallRecords
} from './recall'
import {
  CommitSeqRowSchema,
  CountRowSchema,
  EvidenceRowSchema,
  evidenceRowToContract,
  FtsEntryIdRowSchema,
  HeadCheckRowSchema,
  JOINED_VERSION_SELECT,
  type JoinedRecordRow,
  JoinedRecordRowSchema,
  MetaValueRowSchema,
  rowToMemoryRecord,
  rowToVersionRecord,
  SiblingRowSchema
} from './rows'
import type {
  MemoryEvidence,
  MemoryRevisionCheckResult,
  MemoryRevisionDependency,
  MemoryTaskPhase,
  MemoryVersionRecord
} from './schema'
import {
  applyDriftMetadataOnly,
  type BoundScope,
  buildBannerMap,
  computeContentSha256,
  computeRejectedFingerprint,
  DEFAULT_RECALL_SETTINGS,
  RECALL_SETTINGS_META_KEY,
  type RecallSettings,
  type SnapshotVisibility
} from './write-guard'

const FTS_PREFILTER_LIMIT = 64
const MAX_SIBLING_SWEEP_KEYS = 5

interface SqlScopeClause {
  sql: string
  params: string[]
}

interface SqlVisibilityClause {
  sql: string
  params: Array<string | number>
}

function buildScopeFilter(scopes: readonly BoundScope[]): SqlScopeClause {
  const clauses: string[] = []
  const params: string[] = []
  for (const scope of scopes) {
    clauses.push('(e.scope = ? AND e.project_id = ?)')
    params.push(scope.scope, scope.projectId)
  }
  return { sql: `(${clauses.join(' OR ')})`, params }
}

function buildVisibilityFilter(visibility: SnapshotVisibility | 'current'): SqlVisibilityClause {
  if (visibility === 'current') {
    return {
      sql: "e.status = 'active' AND e.current_version_id = v.version_id",
      params: []
    }
  }
  const { pinnedCommitSeq, latestOwnCommit } = visibility
  const snapshot =
    'v.commit_seq <= ? AND (v.superseded_commit_seq IS NULL OR v.superseded_commit_seq > ?)'
  const params = [pinnedCommitSeq, pinnedCommitSeq]
  if (!latestOwnCommit?.size) return { sql: snapshot, params }

  // A foreign commit can separate the pinned version from our write. Replace the
  // entire entry with our latest commit. A forget commit has no version row.
  const entries = Array.from(latestOwnCommit.keys())
  const placeholders = entries.map(() => '?').join(', ')
  return {
    sql: `((${snapshot} AND e.id NOT IN (${placeholders})) OR v.commit_seq IN (${placeholders}))`,
    params: [...params, ...entries, ...latestOwnCommit.values()]
  }
}

/** MVCC SQLite repository handling queries, FTS5 indexing/prefiltering, audit logs, and metadata. */
export class MemoryRepository {
  readonly #database: MemoryDatabase

  constructor(database: MemoryDatabase) {
    this.#database = database
  }

  get isInitialized(): boolean {
    return this.#database.isInitialized
  }

  readSettingsSync(): RecallSettings {
    const row = this.#database.connection
      .prepare('SELECT value FROM memory_meta WHERE key = ?')
      .get(RECALL_SETTINGS_META_KEY)
    if (!row) return { ...DEFAULT_RECALL_SETTINGS }
    try {
      const { value } = MetaValueRowSchema.parse(row)
      return MemorySettingsSchema.parse(JSON.parse(value))
    } catch (error) {
      throw new Error(
        'Cannot read memory preferences. Reset memory settings or repair memory.db and retry.',
        { cause: error }
      )
    }
  }

  writeSettingsSync(settings: RecallSettings): void {
    this.#database.transaction(() => {
      this.#database.connection
        .prepare('INSERT OR REPLACE INTO memory_meta (key, value) VALUES (?, ?)')
        .run(RECALL_SETTINGS_META_KEY, JSON.stringify(settings))
    })
  }

  currentCommitSeq(): number {
    const row = CommitSeqRowSchema.parse(
      this.#database.connection.prepare('SELECT MAX(commit_seq) AS seq FROM memory_commits').get()
    )
    return row.seq ?? 0
  }

  insertCommit(sessionId: string | null, actor: string, opKind: string, createdAt: number): number {
    const info = this.#database.connection
      .prepare(
        'INSERT INTO memory_commits (session_id, actor, op_kind, created_at) VALUES (?, ?, ?, ?)'
      )
      .run(sessionId, actor, opKind, createdAt)
    return Number(info.lastInsertRowid)
  }

  upsertFtsRow(
    entryId: string,
    scope: MemoryScope,
    projectId: string,
    key: string,
    summary: string,
    content: string
  ): void {
    this.#database.connection.prepare('DELETE FROM memory_fts WHERE entry_id = ?').run(entryId)
    this.#database.connection
      .prepare(
        `INSERT INTO memory_fts (
          entry_id, scope, project_id, key_tokens, summary_tokens, content_tokens
        ) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        entryId,
        scope,
        projectId,
        buildWideFtsTokens(key),
        buildWideFtsTokens(summary),
        buildWideFtsTokens(content)
      )
  }

  deleteFtsRow(entryId: string): void {
    this.#database.connection.prepare('DELETE FROM memory_fts WHERE entry_id = ?').run(entryId)
  }

  loadEvidenceForVersions(versionIds: readonly string[]): Map<string, MemoryEvidence[]> {
    const map = new Map<string, MemoryEvidence[]>()
    if (!versionIds.length) return map
    const placeholders = versionIds.map(() => '?').join(', ')
    const rows = z.array(EvidenceRowSchema).parse(
      this.#database.connection
        .prepare(
          `SELECT version_id, file_path, file_sha256, symbol, snippet_sha256,
                    normalized_token_sha, start_line, end_line, git_branch
             FROM memory_evidence
             WHERE version_id IN (${placeholders})
             ORDER BY id ASC`
        )
        .all(...versionIds)
    )
    for (const row of rows) {
      const existing = map.get(row.version_id)
      const entry = evidenceRowToContract(row)
      if (existing) existing.push(entry)
      else map.set(row.version_id, [entry])
    }
    return map
  }

  #hydrateJoinedRows(rows: readonly JoinedRecordRow[]): MemoryRecord[] {
    if (!rows.length) return []
    const evidenceByVersion = this.loadEvidenceForVersions(rows.map((row) => row.version_id))
    return rows.map((row) => rowToMemoryRecord(row, evidenceByVersion))
  }

  queryRecords(
    scopes: readonly BoundScope[],
    visibility: SnapshotVisibility | 'current',
    entryIds?: readonly string[]
  ): MemoryRecord[] {
    if (!scopes.length) return []
    if (entryIds && entryIds.length === 0) return []
    const scopeFilter = buildScopeFilter(scopes)
    const visFilter = buildVisibilityFilter(visibility)
    const params: Array<string | number> = [...scopeFilter.params, ...visFilter.params]
    let entryFilterSql = ''
    if (entryIds) {
      entryFilterSql = ` AND e.id IN (${entryIds.map(() => '?').join(', ')})`
      params.push(...entryIds)
    }
    const sql = `
      ${JOINED_VERSION_SELECT}
      WHERE ${scopeFilter.sql}
        AND ${visFilter.sql}
        ${entryFilterSql}
      ORDER BY CASE WHEN e.scope = 'project' THEN 0 ELSE 1 END ASC,
               v.recorded_at DESC,
               e.key ASC
    `
    const rows = z
      .array(JoinedRecordRowSchema)
      .parse(this.#database.connection.prepare(sql).all(...params))
    return this.#hydrateJoinedRows(rows)
  }

  countActiveInScopes(scopes: readonly BoundScope[]): number {
    if (!scopes.length) return 0
    const scopeFilter = buildScopeFilter(scopes)
    const row = CountRowSchema.parse(
      this.#database.connection
        .prepare(
          `SELECT COUNT(*) AS total FROM memory_entries e WHERE ${scopeFilter.sql} AND e.status = 'active'`
        )
        .get(...scopeFilter.params)
    )
    return row.total
  }

  prefilterSearchCandidateIds(scopes: readonly BoundScope[], query: string): string[] | null {
    const ftsQuery = buildFtsMatchQuery(query)
    if (!ftsQuery) return null
    const scopeClauses: string[] = []
    const scopeParams: string[] = []
    for (const scope of scopes) {
      scopeClauses.push('(scope = ? AND project_id = ?)')
      scopeParams.push(scope.scope, scope.projectId)
    }
    const normalizedKey = query.normalize('NFKC').trim().toLowerCase()
    const ids = new Set<string>()

    // Always include exact key matches via UNIQUE(scope, project_id, key).
    const exactRows = z.array(z.object({ id: z.string() })).parse(
      this.#database.connection
        .prepare(
          `SELECT id FROM memory_entries
             WHERE (${scopeClauses.join(' OR ')}) AND key = ?`
        )
        .all(...scopeParams, normalizedKey)
    )
    for (const row of exactRows) ids.add(row.id)

    try {
      const ftsRows = z.array(FtsEntryIdRowSchema).parse(
        this.#database.connection
          .prepare(
            `SELECT entry_id FROM memory_fts
               WHERE memory_fts MATCH ?
                 AND (${scopeClauses.join(' OR ')})
               ORDER BY bm25(memory_fts, 0.0, 0.0, 0.0, 3.0, 2.0, 1.0)
               LIMIT ?`
          )
          .all(ftsQuery, ...scopeParams, FTS_PREFILTER_LIMIT)
      )
      for (const row of ftsRows) ids.add(row.entry_id)
    } catch {
      return null
    }
    return Array.from(ids)
  }

  findRelatedActiveSiblingKeys(
    scope: BoundScope,
    forgottenEntryId: string,
    forgottenKey: string,
    forgottenSummary: string,
    forgottenContent: string,
    rejectedFingerprint: string
  ): string[] {
    const sourceTerms = new Set(extractDistinctiveTerms(`${forgottenKey} ${forgottenSummary}`))
    const candidateIds = new Set<string>()

    // 1. Query FTS5 for active siblings in the same scope sharing distinctive terms.
    if (sourceTerms.size > 0) {
      const ftsClauses = Array.from(sourceTerms)
        .slice(0, 8)
        .map((term) => `"${term.replaceAll('"', '""')}"`)
        .join(' OR ')
      try {
        const ftsRows = z.array(FtsEntryIdRowSchema).parse(
          this.#database.connection
            .prepare(
              `SELECT entry_id FROM memory_fts
                 WHERE memory_fts MATCH ?
                   AND scope = ? AND project_id = ?
                 ORDER BY bm25(memory_fts, 0.0, 0.0, 0.0, 3.0, 2.0, 1.0)
                 LIMIT 16`
            )
            .all(ftsClauses, scope.scope, scope.projectId)
        )
        for (const row of ftsRows) {
          if (row.entry_id !== forgottenEntryId) candidateIds.add(row.entry_id)
        }
      } catch {
        // Ignore FTS parse issues; exact fingerprint check still runs below.
      }
    }

    // 2. Also inspect any active sibling matching the exact content SHA-256.
    const sameContentRows = z.array(z.object({ id: z.string() })).parse(
      this.#database.connection
        .prepare(
          `SELECT e.id FROM memory_entries e
             JOIN memory_versions v ON v.version_id = e.current_version_id
             WHERE e.scope = ? AND e.project_id = ? AND e.status = 'active'
               AND e.id != ? AND v.content_sha256 = ?
             LIMIT 8`
        )
        .all(scope.scope, scope.projectId, forgottenEntryId, computeContentSha256(forgottenContent))
    )
    for (const row of sameContentRows) candidateIds.add(row.id)

    if (!candidateIds.size) return []

    const ids = Array.from(candidateIds)
    const placeholders = ids.map(() => '?').join(', ')
    const siblings = z.array(SiblingRowSchema).parse(
      this.#database.connection
        .prepare(
          `SELECT e.id AS entry_id, e.key AS key, v.summary AS summary, v.content AS content
             FROM memory_entries e
             JOIN memory_versions v ON v.version_id = e.current_version_id
             WHERE e.status = 'active' AND e.id IN (${placeholders})`
        )
        .all(...ids)
    )

    const scored: Array<{ key: string; score: number }> = []
    for (const sibling of siblings) {
      const siblingFp = computeRejectedFingerprint(sibling.summary, sibling.content)
      if (siblingFp === rejectedFingerprint) {
        scored.push({ key: sibling.key, score: 100 })
        continue
      }
      if (sourceTerms.size === 0) continue
      const siblingTerms = new Set(extractDistinctiveTerms(`${sibling.key} ${sibling.summary}`))
      if (siblingTerms.size === 0) continue
      let overlap = 0
      for (const term of sourceTerms) {
        if (siblingTerms.has(term)) overlap += 1
      }
      if (overlap === 0) continue
      const union = sourceTerms.size + siblingTerms.size - overlap
      const jaccard = union > 0 ? overlap / union : 0
      if (overlap >= 2 || jaccard >= 0.45) {
        scored.push({ key: sibling.key, score: overlap + jaccard })
      }
    }

    scored.sort(
      (left, right) => right.score - left.score || left.key.localeCompare(right.key, 'en')
    )
    return scored.slice(0, MAX_SIBLING_SWEEP_KEYS).map(({ key }) => key)
  }

  async packRecall(
    scopes: readonly BoundScope[],
    visibility: SnapshotVisibility,
    requestText: string,
    cwd: string | null | undefined,
    taskPhase: MemoryTaskPhase,
    topics: number
  ): Promise<PackedRecall> {
    const records = this.queryRecords(scopes, visibility)
    const verifications = await verifyMemoryEvidence(records, cwd)
    const annotated = records.map((record) => applyDriftMetadataOnly(record, verifications))
    const selected = selectRecallRecords(annotated, requestText, { taskPhase })
    return packRecallSummaries(selected, buildBannerMap(verifications), topics)
  }

  recordRecallAudit(
    sessionId: string | null,
    snapshotCommitSeq: number,
    taskPhase: MemoryTaskPhase,
    recalledLines: string,
    recalledRecords: readonly MemoryRecord[]
  ): void {
    try {
      const now = Date.now()
      const recalledPayload = recalledRecords.map(({ scope, key, revision }) => ({
        scope,
        key,
        revision
      }))
      const bytesInjected = Buffer.byteLength(recalledLines, 'utf8')
      this.#database.transaction(() => {
        this.#database.connection
          .prepare(
            `INSERT INTO memory_recall_log (
            session_id, snapshot_commit_seq, task_phase, query_text,
            recalled_json, corpus_missing_json, bytes_injected, created_at
          ) VALUES (?, ?, ?, '', ?, NULL, ?, ?)`
          )
          .run(
            sessionId,
            snapshotCommitSeq,
            taskPhase,
            JSON.stringify(recalledPayload),
            bytesInjected,
            now
          )

        if (recalledRecords.length > 0) {
          const updateRecall = this.#database.connection.prepare(
            `UPDATE memory_entries
           SET recall_count = recall_count + 1, last_recalled_at = ?
           WHERE scope = ? AND project_id = ? AND key = ?`
          )
          for (const record of recalledRecords) {
            updateRecall.run(now, record.scope, record.projectId ?? '', record.key)
          }
        }
      })
    } catch {
      // Audit logging must never block prompt recall.
    }
  }

  getSourceAnchor(
    bound: BoundScope,
    key: string,
    revision: number
  ): { sessionId: string; sourceEventSeq: number; sourceQuote?: string } | null {
    if (!this.#database.isInitialized) return null
    const row = this.#database.connection
      .prepare<
        [MemoryScope, string, string, number],
        { sessionId: string; sourceEventSeq: number; sourceQuote: string | null }
      >(`SELECT v.source_session_id AS sessionId, v.source_event_seq AS sourceEventSeq, v.source_quote AS sourceQuote
       FROM memory_entries e JOIN memory_versions v ON v.entry_id = e.id
       WHERE e.scope = ? AND e.project_id = ? AND e.key = ? AND e.status = 'active'
         AND v.revision = ? AND v.source_session_id IS NOT NULL AND v.source_event_seq > 0`)
      .get(bound.scope, bound.projectId, key, revision)
    if (!row) return null
    const { sessionId, sourceEventSeq, sourceQuote } = row
    return sourceQuote ? { sessionId, sourceEventSeq, sourceQuote } : { sessionId, sourceEventSeq }
  }

  getVersionHistory(bound: BoundScope, key: string): MemoryVersionRecord[] {
    const rows = z.array(JoinedRecordRowSchema).parse(
      this.#database.connection
        .prepare(
          `${JOINED_VERSION_SELECT}
             WHERE e.scope = ? AND e.project_id = ? AND e.key = ?
             ORDER BY v.revision ASC`
        )
        .all(bound.scope, bound.projectId, key)
    )
    if (!rows.length) return []
    const evidenceByVersion = this.loadEvidenceForVersions(rows.map((row) => row.version_id))
    return rows.map((row) => rowToVersionRecord(row, evidenceByVersion))
  }

  checkHeadRevisions(
    deps: readonly MemoryRevisionDependency[],
    select: (scope: MemoryScope) => BoundScope
  ): readonly MemoryRevisionCheckResult[] {
    const lookupStmt = this.#database.connection.prepare(
      `SELECT current_revision, status FROM memory_entries
       WHERE scope = ? AND project_id = ? AND key = ?`
    )
    return deps.map((dep) => {
      const bound = select(dep.scope)
      const raw = lookupStmt.get(bound.scope, bound.projectId, dep.key)
      if (!raw) {
        return {
          scope: dep.scope,
          key: dep.key,
          expectedRevision: dep.revision,
          currentRevision: null,
          stale: dep.revision !== 0
        }
      }
      const head = HeadCheckRowSchema.parse(raw)
      const stale =
        head.current_revision !== dep.revision || (dep.revision > 0 && head.status === 'deleted')
      return {
        scope: dep.scope,
        key: dep.key,
        expectedRevision: dep.revision,
        currentRevision: head.current_revision,
        stale
      }
    })
  }
}
