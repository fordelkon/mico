/**
 * Persistent main-process MVCC bi-temporal SQLite memory store (`Memories`).
 *
 * Architectural rationale:
 * - MVCC bi-temporal SQLite storage (`memory.db`): every write commits a
 *   monotonically increasing `commit_seq` in `memory_commits` and appends an
 *   immutable row to `memory_versions` while closing the prior active version
 *   (`valid_to_at`, `superseded_by_ver`, `superseded_commit_seq`). Historical
 *   versions are never overwritten, enabling `getVersionHistory`, `asOf`, and
 *   non-destructive `rollback`.
 * - Turn snapshot isolation with read-your-own-writes: `openContext()` pins
 *   `snapshotCommitSeq` so concurrent turns cannot destabilize in-turn reads,
 *   while `checkRevisions()` checks live head revisions for PlanFence drift
 *   detection.
 * - Host provenance & taint hardening: agent `openContext()` writes always
 *   stamp `sourceKind: 'assistant'` and context `taintLevel`, ignoring any
 *   model-supplied `sourceKind: 'user'`, and block `hard_guardrail` writes when
 *   `taintLevel === 'untrusted_context'`. Trusted UI saves via `manage()` stamp
 *   `sourceKind: 'user'`.
 * - Recall settings are stored inside `memory_meta` in `memory.db`, keeping all
 *   memory persistence in a single MVCC SQLite database.
 * - Asymmetric FTS5 candidate prefiltering (`memory_fts MATCH ... LIMIT 64`)
 *   feeds exact BM25 + proximity + drift-penalty scoring (`recall.ts`) so large
 *   corpora (2,000+ memories) query in milliseconds.
 * - `ForgetMemory` sibling sweep queries `memory_fts` for active keys with
 *   overlapping distinctive tokens or matching fingerprints and reports
 *   `relatedActiveKeys` on the receipt.
 */
import { createHash, randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute, posix, relative, resolve, sep } from 'node:path'
import { MemoryDatabase } from '@main/data/memory/database'
import {
  MAX_MEMORY_SEARCH_BYTES,
  type MemoryContext,
  type MemoryForgetInput,
  MemoryForgetInputSchema,
  type MemoryReceipt,
  type MemoryRecord,
  type MemoryRememberInput,
  MemoryRememberInputSchema,
  type MemoryScope,
  MemorySearchInputSchema,
  type MemorySearchResult,
  MemoryVerificationStateSchema
} from '@mico/coding-agent'
import {
  MAX_RECALLED_TOPICS,
  MemoryPreviewSchema,
  MemoryRequestSchema,
  MemorySettingsSchema,
  type MemoryDriftResult,
  type MemoryItem,
  type MemoryRequest,
  type MemoryResult,
  type MemorySettings,
  type MemoryVersionView
} from '@shared/ipc/schemas/memory'
import * as z from 'zod'
import {
  applyEvidenceVerification,
  enrichEvidenceMetadata,
  type MemoryEvidenceVerification,
  recordIdentity,
  verifyMemoryEvidence
} from './evidence'
import {
  buildFtsMatchQuery,
  buildWideFtsTokens,
  extractDistinctiveTerms,
  packRecallSummaries,
  rankSearchRecordsDetailed,
  selectRecallRecords
} from './recall'
import { assertSafeMemoryWrite } from './safety'
import {
  MAX_SQLITE_ACTIVE_RECORDS_PER_SCOPE,
  MemoryCategoryEnumSchema,
  MemoryEnforcementEnumSchema,
  type MemoryEvidence,
  MemoryKnowledgeClassEnumSchema,
  type MemoryQueryOptions,
  type MemoryRevisionCheckResult,
  type MemoryRevisionDependency,
  type MemoryTaintLevel,
  MemoryTaintLevelEnumSchema,
  type MemoryTaskPhase,
  type MemoryVersionRecord,
  resolveKnowledgeDefaults
} from './schema'

const NO_PROJECT_WORKSPACE = '(no project workspace)'
const RECALL_SETTINGS_META_KEY = 'recall_settings'
const MAX_FILE_PATH_MEMORIES = 3
const FTS_PREFILTER_THRESHOLD = 64
const FTS_PREFILTER_LIMIT = 64
const MAX_SIBLING_SWEEP_KEYS = 5

const FILE_LOOKUP_CATEGORY_PRIORITY = {
  feedback: 0,
  project: 1,
  reference: 2,
  user: 3
} satisfies Record<MemoryRecord['category'], number>

interface MemoriesOptions {
  directory: string
}

interface MemoryBinding {
  projectId?: string | null
  cwd?: string | null
  sessionId?: string | null
  getSourceEventSeq?: () => number | undefined
  sourceText?: string
  taintLevel?: MemoryTaintLevel
  getTaintLevel?: () => MemoryTaintLevel
  snapshotCommitSeq?: number
}

interface BoundScope {
  scope: MemoryScope
  projectId: string
}

interface SnapshotVisibility {
  pinnedCommitSeq: number
  ownCommitSeqs: ReadonlySet<number>
}

interface WriteAuthority {
  actor: 'user' | 'assistant'
  sessionId?: string
  sourceEventSeq?: number
  taintLevel: MemoryTaintLevel
  cwd?: string | null
}

type RecallSettings = MemorySettings

const DEFAULT_RECALL_SETTINGS: RecallSettings = {
  automatic: true,
  project: true,
  fileReminders: true,
  topics: MAX_RECALLED_TOPICS
}

// Zod row schemas for type-safe SQLite hydration without type assertions.
const CountRowSchema = z.object({ total: z.number().int() })
const CommitSeqRowSchema = z.object({ seq: z.number().int().nullable() })
const MetaValueRowSchema = z.object({ value: z.string() })
const StringArrayJsonSchema = z.array(z.string())
const EntryHeadRowSchema = z.object({
  id: z.string(),
  scope: z.enum(['user', 'project']),
  project_id: z.string(),
  key: z.string(),
  current_version_id: z.string().nullable(),
  current_revision: z.number().int(),
  status: z.enum(['active', 'deleted']),
  pinned: z.number().int(),
  created_at: z.number().int(),
  updated_at: z.number().int()
})
const TombstoneRowSchema = z.object({
  entry_id: z.string(),
  revision: z.number().int(),
  rejected_fingerprint: z.string().nullable()
})
const JoinedRecordRowSchema = z.object({
  entry_id: z.string(),
  scope: z.enum(['user', 'project']),
  project_id: z.string(),
  key: z.string(),
  pinned: z.number().int(),
  entry_created_at: z.number().int(),
  version_id: z.string(),
  revision: z.number().int(),
  commit_seq: z.number().int(),
  category: MemoryCategoryEnumSchema,
  knowledge_class: MemoryKnowledgeClassEnumSchema,
  enforcement: MemoryEnforcementEnumSchema,
  summary: z.string(),
  content: z.string(),
  content_sha256: z.string(),
  conditions_json: z.string().nullable(),
  exceptions_json: z.string().nullable(),
  verification_state: MemoryVerificationStateSchema.nullable(),
  source_kind: z.enum(['user', 'assistant']).nullable(),
  source_session_id: z.string().nullable(),
  source_event_seq: z.number().int().nullable(),
  source_quote: z.string().nullable(),
  taint_level: MemoryTaintLevelEnumSchema,
  valid_from_at: z.number().int(),
  valid_to_at: z.number().int().nullable(),
  recorded_at: z.number().int(),
  superseded_by_ver: z.string().nullable(),
  superseded_commit_seq: z.number().int().nullable(),
  last_verified_at: z.number().int().nullable()
})
const EvidenceRowSchema = z.object({
  version_id: z.string(),
  file_path: z.string(),
  file_sha256: z.string(),
  symbol: z.string().nullable(),
  snippet_sha256: z.string().nullable(),
  normalized_token_sha: z.string().nullable(),
  start_line: z.number().int().nullable(),
  end_line: z.number().int().nullable(),
  git_branch: z.string().nullable()
})
const FtsEntryIdRowSchema = z.object({ entry_id: z.string() })
const SiblingRowSchema = z.object({
  entry_id: z.string(),
  key: z.string(),
  summary: z.string(),
  content: z.string()
})

type JoinedRecordRow = z.infer<typeof JoinedRecordRowSchema>
type EvidenceRow = z.infer<typeof EvidenceRowSchema>

function computeRejectedFingerprint(summary: string, content: string): string {
  const normalized = `${summary}\n${content}`
    .normalize('NFKC')
    .replace(/\r\n/g, '\n')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

function computeContentSha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

interface SqlScopeClause {
  sql: string
  params: string[]
}

interface SqlVisibilityClause {
  sql: string
  params: number[]
}

function normalizePosixEvidencePath(rawPath: string): string | null {
  const normalizedSlashes = rawPath.trim().replaceAll('\\', '/')
  if (!normalizedSlashes) return null
  const normalized = posix.normalize(normalizedSlashes).replace(/^\.\//, '')
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return null
  }
  return normalized
}

async function normalizeLookupFilePath(
  rawPath: string,
  cwd: string | null | undefined
): Promise<string | null> {
  const trimmed = rawPath.trim()
  if (!trimmed) return null
  const normalizedSlashes = trimmed.replaceAll('\\', '/')
  if (!isAbsolute(trimmed) && !normalizedSlashes.startsWith('/')) {
    return normalizePosixEvidencePath(trimmed)
  }
  if (!cwd || cwd === NO_PROJECT_WORKSPACE) return null
  const lexicalRoot = resolve(cwd)
  const lexicalCandidate = resolve(trimmed)
  const lexicalRel = relative(lexicalRoot, lexicalCandidate)
  if (
    lexicalRel &&
    !lexicalRel.startsWith(`..${sep}`) &&
    !lexicalRel.startsWith('../') &&
    !lexicalRel.startsWith('..\\') &&
    lexicalRel !== '..' &&
    !isAbsolute(lexicalRel)
  ) {
    return normalizePosixEvidencePath(lexicalRel.split(sep).join('/'))
  }
  // Handle macOS /var -> /private/var symlink prefixes via canonical realpath comparison.
  try {
    const canonicalRoot = await realpath(lexicalRoot)
    const canonicalCandidate = await realpath(lexicalCandidate)
    const canonicalRel = relative(canonicalRoot, canonicalCandidate)
    if (
      canonicalRel &&
      !canonicalRel.startsWith(`..${sep}`) &&
      !canonicalRel.startsWith('../') &&
      !canonicalRel.startsWith('..\\') &&
      canonicalRel !== '..' &&
      !isAbsolute(canonicalRel)
    ) {
      return normalizePosixEvidencePath(canonicalRel.split(sep).join('/'))
    }
  } catch {
    return null
  }
  return null
}

function evidenceRowToContract(row: EvidenceRow): MemoryEvidence {
  const entry: MemoryEvidence = {
    filePath: row.file_path,
    sha256: row.file_sha256
  }
  if (row.symbol) entry.symbol = row.symbol
  if (row.snippet_sha256) entry.snippetSha256 = row.snippet_sha256
  if (row.normalized_token_sha) entry.normalizedTokenSha = row.normalized_token_sha
  if (row.git_branch) entry.gitBranch = row.git_branch
  return entry
}

function readProvenance(row: JoinedRecordRow): MemoryRecord['provenance'] {
  if (!row.source_kind && !row.source_session_id) return undefined
  const provenance: NonNullable<MemoryRecord['provenance']> = {}
  if (row.source_kind) provenance.sourceKind = row.source_kind
  if (row.source_session_id) {
    provenance.sourceSessionId = row.source_session_id
    if (row.source_event_seq !== null) provenance.sourceEventSeq = row.source_event_seq
  }
  return provenance
}

function evidenceView(ev: MemoryEvidence): NonNullable<MemoryItem['evidence']>[number] {
  const view: NonNullable<MemoryItem['evidence']>[number] = {
    filePath: ev.filePath,
    sha256: ev.sha256
  }
  if (ev.symbol !== undefined) view.symbol = ev.symbol
  if (ev.gitBranch !== undefined) view.gitBranch = ev.gitBranch
  return view
}

function rowToMemoryRecord(
  row: JoinedRecordRow,
  evidenceByVersion: ReadonlyMap<string, MemoryEvidence[]>
): MemoryRecord {
  const record: MemoryRecord = {
    scope: row.scope,
    key: row.key,
    category: row.category,
    summary: row.summary,
    content: row.content,
    revision: row.revision,
    updatedAt: row.recorded_at,
    createdAt: new Date(row.entry_created_at).toISOString(),
    knowledgeClass: row.knowledge_class,
    enforcement: row.enforcement,
    taintLevel: row.taint_level
  }
  if (row.scope === 'project' && row.project_id) {
    record.projectId = row.project_id
  }
  // Legacy versions assigned the save timestamp even if nobody marked the claim verified.
  if (row.verification_state === 'verified' && row.last_verified_at !== null) {
    record.lastVerifiedAt = new Date(row.last_verified_at).toISOString()
  }
  if (row.verification_state !== null) {
    record.verificationState = row.verification_state
  }
  const provenance = readProvenance(row)
  if (provenance) record.provenance = provenance
  if (row.conditions_json) {
    const parsed = StringArrayJsonSchema.parse(JSON.parse(row.conditions_json))
    if (parsed.length) record.conditions = parsed
  }
  if (row.exceptions_json) {
    const parsed = StringArrayJsonSchema.parse(JSON.parse(row.exceptions_json))
    if (parsed.length) record.exceptions = parsed
  }
  if (row.pinned === 1) record.pinned = true
  if (row.source_quote) record.sourceQuote = row.source_quote
  const evidence = evidenceByVersion.get(row.version_id)
  if (evidence?.length) record.evidence = evidence
  return record
}

function rowToVersionRecord(
  row: JoinedRecordRow,
  evidenceByVersion: ReadonlyMap<string, MemoryEvidence[]>
): MemoryVersionRecord {
  const version: MemoryVersionRecord = {
    versionId: row.version_id,
    entryId: row.entry_id,
    scope: row.scope,
    key: row.key,
    revision: row.revision,
    commitSeq: row.commit_seq,
    category: row.category,
    knowledgeClass: row.knowledge_class,
    enforcement: row.enforcement,
    summary: row.summary,
    content: row.content,
    contentSha256: row.content_sha256,
    taintLevel: row.taint_level,
    validFromAt: row.valid_from_at,
    validToAt: row.valid_to_at,
    recordedAt: row.recorded_at,
    supersededByVer: row.superseded_by_ver,
    supersededCommitSeq: row.superseded_commit_seq,
    lastVerifiedAt: row.verification_state === 'verified' ? row.last_verified_at : null
  }
  if (row.scope === 'project' && row.project_id) version.projectId = row.project_id
  if (row.conditions_json) {
    const parsed = StringArrayJsonSchema.parse(JSON.parse(row.conditions_json))
    if (parsed.length) version.conditions = parsed
  }
  if (row.exceptions_json) {
    const parsed = StringArrayJsonSchema.parse(JSON.parse(row.exceptions_json))
    if (parsed.length) version.exceptions = parsed
  }
  if (row.verification_state !== null) version.verificationState = row.verification_state
  const provenance = readProvenance(row)
  if (provenance) version.provenance = provenance
  if (row.source_event_seq !== null) version.sourceEventSeq = row.source_event_seq
  if (row.source_quote) version.sourceQuote = row.source_quote
  const evidence = evidenceByVersion.get(row.version_id)
  if (evidence?.length) version.evidence = evidence
  return version
}

function applyDriftMetadataOnly(
  record: MemoryRecord,
  verifications: ReadonlyMap<string, MemoryEvidenceVerification>
): MemoryRecord {
  const outcome = verifications.get(recordIdentity(record))
  if (!outcome) return record
  const next: MemoryRecord = { ...record, driftState: outcome.driftState }
  if (outcome.driftDetail) next.driftDetail = outcome.driftDetail
  if (outcome.resolvedFilePath) next.resolvedFilePath = outcome.resolvedFilePath
  if (outcome.resolvedSymbol) next.resolvedSymbol = outcome.resolvedSymbol
  return next
}

function buildBannerMap(
  verifications: ReadonlyMap<string, MemoryEvidenceVerification>
): Map<string, string> {
  const banners = new Map<string, string>()
  for (const [id, outcome] of verifications) {
    if (outcome.banner) banners.set(id, outcome.banner)
  }
  return banners
}

const JOINED_VERSION_SELECT = `
  SELECT
    e.id AS entry_id,
    e.scope AS scope,
    e.project_id AS project_id,
    e.key AS key,
    e.pinned AS pinned,
    e.created_at AS entry_created_at,
    v.version_id AS version_id,
    v.revision AS revision,
    v.commit_seq AS commit_seq,
    v.category AS category,
    v.knowledge_class AS knowledge_class,
    v.enforcement AS enforcement,
    v.summary AS summary,
    v.content AS content,
    v.content_sha256 AS content_sha256,
    v.conditions_json AS conditions_json,
    v.exceptions_json AS exceptions_json,
    v.verification_state AS verification_state,
    v.source_kind AS source_kind,
    v.source_session_id AS source_session_id,
    v.source_event_seq AS source_event_seq,
    v.source_quote AS source_quote,
    v.taint_level AS taint_level,
    v.valid_from_at AS valid_from_at,
    v.valid_to_at AS valid_to_at,
    v.recorded_at AS recorded_at,
    v.superseded_by_ver AS superseded_by_ver,
    v.superseded_commit_seq AS superseded_commit_seq,
    v.last_verified_at AS last_verified_at
  FROM memory_entries e
  JOIN memory_versions v ON v.entry_id = e.id
`

/** One main-process MVCC SQLite owner per directory. */
class Memories {
  readonly #directory: string
  readonly #database: MemoryDatabase
  #initPromise?: Promise<void>
  #writeQueue: Promise<void> = Promise.resolve()

  constructor({ directory }: MemoriesOptions) {
    this.#directory = directory === ':memory:' ? ':memory:' : resolve(directory)
    this.#database = new MemoryDatabase({ directory: this.#directory })
  }

  /** Eagerly opens `memory.db` and applies schema migrations if needed. */
  async initialize(): Promise<void> {
    this.#initPromise ??= this.#database.initialize()
    try {
      await this.#initPromise
    } catch (error) {
      this.#initPromise = undefined
      throw error
    }
  }

  /** Closes the underlying SQLite connection and resets cached handles cleanly. */
  close(): void {
    this.#database.close()
    this.#initPromise = undefined
  }

  #readSettingsSync(): RecallSettings {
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

  async #readSettings(): Promise<RecallSettings> {
    await this.initialize()
    return this.#readSettingsSync()
  }

  #bind(projectId?: string | null) {
    if (
      projectId !== undefined &&
      projectId !== null &&
      (!projectId.trim() || projectId.length > 512)
    )
      throw new Error(
        'The memory project identity is invalid. Select a registered project and retry.'
      )
    const user: BoundScope = { scope: 'user', projectId: '' }
    const project: BoundScope | undefined = projectId ? { scope: 'project', projectId } : undefined
    const scopes = project ? [project, user] : [user]
    const select = (scope: MemoryScope): BoundScope => {
      if (scope === 'user') return user
      if (!project)
        throw new Error(
          'Project memory is unavailable here. Select a registered project and retry.'
        )
      return project
    }
    return { user, project, scopes, select }
  }

  #enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#writeQueue.then(operation, operation)
    this.#writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  #currentCommitSeq(): number {
    const row = CommitSeqRowSchema.parse(
      this.#database.connection.prepare('SELECT MAX(commit_seq) AS seq FROM memory_commits').get()
    )
    return row.seq ?? 0
  }

  #insertCommit(
    sessionId: string | null,
    actor: string,
    opKind: string,
    createdAt: number
  ): number {
    const info = this.#database.connection
      .prepare(
        'INSERT INTO memory_commits (session_id, actor, op_kind, created_at) VALUES (?, ?, ?, ?)'
      )
      .run(sessionId, actor, opKind, createdAt)
    return Number(info.lastInsertRowid)
  }

  #upsertFtsRow(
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

  #deleteFtsRow(entryId: string): void {
    this.#database.connection.prepare('DELETE FROM memory_fts WHERE entry_id = ?').run(entryId)
  }

  #loadEvidenceForVersions(versionIds: readonly string[]): Map<string, MemoryEvidence[]> {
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
    const evidenceByVersion = this.#loadEvidenceForVersions(rows.map((row) => row.version_id))
    return rows.map((row) => rowToMemoryRecord(row, evidenceByVersion))
  }

  #buildScopeFilter(scopes: readonly BoundScope[]): SqlScopeClause {
    const clauses: string[] = []
    const params: string[] = []
    for (const scope of scopes) {
      clauses.push('(e.scope = ? AND e.project_id = ?)')
      params.push(scope.scope, scope.projectId)
    }
    return { sql: `(${clauses.join(' OR ')})`, params }
  }

  #buildVisibilityFilter(visibility: SnapshotVisibility | 'current'): SqlVisibilityClause {
    if (visibility === 'current') {
      return {
        sql: "e.status = 'active' AND e.current_version_id = v.version_id",
        params: []
      }
    }
    const own = Array.from(visibility.ownCommitSeqs)
    if (own.length === 0) {
      return {
        sql: 'v.commit_seq <= ? AND (v.superseded_commit_seq IS NULL OR v.superseded_commit_seq > ?)',
        params: [visibility.pinnedCommitSeq, visibility.pinnedCommitSeq]
      }
    }
    const placeholders = own.map(() => '?').join(', ')
    return {
      sql: `(v.commit_seq <= ? OR v.commit_seq IN (${placeholders})) AND (v.superseded_commit_seq IS NULL OR NOT (v.superseded_commit_seq <= ? OR v.superseded_commit_seq IN (${placeholders})))`,
      params: [visibility.pinnedCommitSeq, ...own, visibility.pinnedCommitSeq, ...own]
    }
  }

  #queryRecords(
    scopes: readonly BoundScope[],
    visibility: SnapshotVisibility | 'current',
    entryIds?: readonly string[]
  ): MemoryRecord[] {
    if (!scopes.length) return []
    if (entryIds && entryIds.length === 0) return []
    const scopeFilter = this.#buildScopeFilter(scopes)
    const visFilter = this.#buildVisibilityFilter(visibility)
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

  #countActiveInScopes(scopes: readonly BoundScope[]): number {
    if (!scopes.length) return 0
    const scopeFilter = this.#buildScopeFilter(scopes)
    const row = CountRowSchema.parse(
      this.#database.connection
        .prepare(
          `SELECT COUNT(*) AS total FROM memory_entries e WHERE ${scopeFilter.sql} AND e.status = 'active'`
        )
        .get(...scopeFilter.params)
    )
    return row.total
  }

  #prefilterSearchCandidateIds(scopes: readonly BoundScope[], query: string): string[] | null {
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

  #findRelatedActiveSiblingKeys(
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

  async #packRecall(
    scopes: readonly BoundScope[],
    visibility: SnapshotVisibility,
    requestText: string,
    cwd: string | null | undefined,
    taskPhase: MemoryTaskPhase,
    topics: number
  ) {
    const records = this.#queryRecords(scopes, visibility)
    const verifications = await verifyMemoryEvidence(records, cwd)
    const annotated = records.map((record) => applyDriftMetadataOnly(record, verifications))
    const selected = selectRecallRecords(annotated, requestText, { taskPhase })
    return packRecallSummaries(selected, buildBannerMap(verifications), topics)
  }

  #recordRecallAudit(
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

  /** Resolve only the host-bound citation. A forgotten entry cannot disclose old chat links. */
  getSourceAnchor(input: {
    scope: MemoryScope
    projectId?: string | null
    key: string
    revision: number
  }): { sessionId: string; sourceEventSeq: number; sourceQuote?: string } | null {
    if (!this.#database.isInitialized) return null
    const bound = this.#bind(input.scope === 'project' ? input.projectId : undefined).select(
      input.scope
    )
    const row = this.#database.connection
      .prepare<
        [MemoryScope, string, string, number],
        { sessionId: string; sourceEventSeq: number; sourceQuote: string | null }
      >(`SELECT v.source_session_id AS sessionId, v.source_event_seq AS sourceEventSeq, v.source_quote AS sourceQuote
       FROM memory_entries e JOIN memory_versions v ON v.entry_id = e.id
       WHERE e.scope = ? AND e.project_id = ? AND e.key = ? AND e.status = 'active'
         AND v.revision = ? AND v.source_session_id IS NOT NULL AND v.source_event_seq > 0`)
      .get(bound.scope, bound.projectId, input.key, input.revision)
    if (!row) return null
    const { sessionId, sourceEventSeq, sourceQuote } = row
    return sourceQuote ? { sessionId, sourceEventSeq, sourceQuote } : { sessionId, sourceEventSeq }
  }

  /** Returns the complete bi-temporal version history for a key ordered by revision ascending. */
  async getVersionHistory(
    scope: MemoryScope,
    projectId: string | null | undefined,
    key: string
  ): Promise<MemoryVersionRecord[]> {
    const { select } = this.#bind(scope === 'project' ? projectId : undefined)
    const bound = select(scope)
    await this.initialize()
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
    const evidenceByVersion = this.#loadEvidenceForVersions(rows.map((row) => row.version_id))
    return rows.map((row) => rowToVersionRecord(row, evidenceByVersion))
  }

  /** Returns active memories visible as of a specific MVCC `commitSeq`. */
  async asOf(
    commitSeq: number,
    options: { projectId?: string | null; scope?: MemoryScope } = {}
  ): Promise<MemoryRecord[]> {
    const { scopes, select } = this.#bind(options.projectId)
    const targetScopes = options.scope ? [select(options.scope)] : scopes
    await this.initialize()
    return this.#queryRecords(targetScopes, {
      pinnedCommitSeq: commitSeq,
      ownCommitSeqs: new Set<number>()
    })
  }

  /**
   * Non-destructively rolls a key back to `targetRevision` by appending a new
   * version copying the historical revision's payload and evidence.
   */
  async rollback(
    scope: MemoryScope,
    projectId: string | null | undefined,
    key: string,
    targetRevision: number,
    expectedRevision?: number
  ): Promise<MemoryReceipt> {
    if (!Number.isInteger(targetRevision) || targetRevision <= 0) {
      throw new Error('Target revision must be a positive integer.')
    }
    const { select } = this.#bind(scope === 'project' ? projectId : undefined)
    const bound = select(scope)
    return this.#enqueueWrite(async () => {
      await this.initialize()
      return this.#database.transaction(() => {
        const entryRaw = this.#database.connection
          .prepare(
            `SELECT id, scope, project_id, key, current_version_id, current_revision,
                    status, pinned, created_at, updated_at
             FROM memory_entries
             WHERE scope = ? AND project_id = ? AND key = ?`
          )
          .get(bound.scope, bound.projectId, key)
        if (!entryRaw) {
          throw new Error(`Memory "${key}" was not found in ${bound.scope} memory.`)
        }
        const entry = EntryHeadRowSchema.parse(entryRaw)
        if (
          expectedRevision !== undefined &&
          (entry.current_revision !== expectedRevision || entry.status !== 'active')
        ) {
          throw new Error('The memory changed. Refresh its history before restoring a revision.')
        }
        const targetRaw = this.#database.connection
          .prepare(
            `${JOINED_VERSION_SELECT}
             WHERE e.id = ? AND v.revision = ?`
          )
          .get(entry.id, targetRevision)
        if (!targetRaw) {
          throw new Error(`Revision ${targetRevision} was not found for memory "${key}".`)
        }
        const target = JoinedRecordRowSchema.parse(targetRaw)
        if (entry.current_revision === Number.MAX_SAFE_INTEGER) {
          throw new Error('This memory reached its revision limit. Use a new memory key.')
        }

        const now = Date.now()
        const commitSeq = this.#insertCommit(null, 'user', 'rollback', now)
        const newVersionId = randomUUID()
        const nextRevision = entry.current_revision + 1

        if (entry.status === 'active' && entry.current_version_id) {
          this.#database.connection
            .prepare(
              `UPDATE memory_versions
               SET valid_to_at = ?, superseded_by_ver = ?, superseded_commit_seq = ?
               WHERE version_id = ?`
            )
            .run(now, newVersionId, commitSeq, entry.current_version_id)
        }

        this.#database.connection
          .prepare(
            `INSERT INTO memory_versions (
              version_id, entry_id, revision, commit_seq, category, knowledge_class,
              enforcement, summary, content, content_sha256, conditions_json, exceptions_json,
              verification_state, source_kind, source_session_id, source_event_seq,
              source_quote, taint_level, valid_from_at, valid_to_at, recorded_at,
              superseded_by_ver, superseded_commit_seq, last_verified_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?)`
          )
          .run(
            newVersionId,
            entry.id,
            nextRevision,
            commitSeq,
            target.category,
            target.knowledge_class,
            target.enforcement,
            target.summary,
            target.content,
            target.content_sha256,
            target.conditions_json,
            target.exceptions_json,
            target.verification_state,
            'user',
            target.source_session_id,
            target.source_event_seq,
            target.source_quote,
            target.taint_level,
            now,
            now,
            target.verification_state === 'verified' ? target.last_verified_at : null
          )

        const targetEvidence = z.array(EvidenceRowSchema).parse(
          this.#database.connection
            .prepare(
              `SELECT version_id, file_path, file_sha256, symbol, snippet_sha256,
                        normalized_token_sha, start_line, end_line, git_branch
                 FROM memory_evidence WHERE version_id = ? ORDER BY id ASC`
            )
            .all(target.version_id)
        )
        const insertEvidence = this.#database.connection.prepare(
          `INSERT INTO memory_evidence (
            version_id, file_path, file_sha256, symbol, snippet_sha256,
            normalized_token_sha, start_line, end_line, git_branch
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        for (const ev of targetEvidence) {
          insertEvidence.run(
            newVersionId,
            ev.file_path,
            ev.file_sha256,
            ev.symbol,
            ev.snippet_sha256,
            ev.normalized_token_sha,
            ev.start_line,
            ev.end_line,
            ev.git_branch
          )
        }

        this.#database.connection
          .prepare('DELETE FROM memory_tombstones WHERE entry_id = ?')
          .run(entry.id)

        this.#database.connection
          .prepare(
            `UPDATE memory_entries
             SET current_version_id = ?, current_revision = ?, status = 'active', updated_at = ?
             WHERE id = ?`
          )
          .run(newVersionId, nextRevision, now, entry.id)

        this.#upsertFtsRow(
          entry.id,
          bound.scope,
          bound.projectId,
          entry.key,
          target.summary,
          target.content
        )

        return {
          scope: bound.scope,
          key: entry.key,
          revision: nextRevision,
          deleted: false
        }
      })
    })
  }

  async manage(rawRequest: MemoryRequest, cwd?: string): Promise<MemoryResult> {
    const request = MemoryRequestSchema.parse(rawRequest)
    const { projectId } = request
    const { user, project, scopes, select } = this.#bind(projectId)

    const toMemoryItem = (record: MemoryRecord): MemoryItem => {
      const item: MemoryItem = {
        key: record.key,
        scope: record.scope,
        summary: record.summary,
        content: record.content,
        category: record.category,
        revision: record.revision,
        updatedAt: record.updatedAt
      }
      if (record.createdAt !== undefined) item.createdAt = record.createdAt
      if (record.lastVerifiedAt !== undefined) item.lastVerifiedAt = record.lastVerifiedAt
      if (record.knowledgeClass !== undefined) item.knowledgeClass = record.knowledgeClass
      if (record.enforcement !== undefined) item.enforcement = record.enforcement
      if (record.pinned !== undefined) item.pinned = record.pinned
      if (record.conditions !== undefined) item.conditions = record.conditions
      if (record.exceptions !== undefined) item.exceptions = record.exceptions
      if (record.sourceQuote !== undefined) item.sourceQuote = record.sourceQuote
      if (record.taintLevel !== undefined) item.taintLevel = record.taintLevel
      if (record.evidence !== undefined) item.evidence = record.evidence.map(evidenceView)
      if (record.provenance !== undefined) item.provenance = record.provenance
      if (record.verificationState !== undefined) item.verificationState = record.verificationState
      if (record.driftState !== undefined) item.driftState = record.driftState
      if (record.driftDetail !== undefined) item.driftDetail = record.driftDetail
      if (record.resolvedFilePath !== undefined) item.resolvedFilePath = record.resolvedFilePath
      if (record.resolvedSymbol !== undefined) item.resolvedSymbol = record.resolvedSymbol
      return item
    }

    if (request.action === 'configure') {
      const nextSettings = MemorySettingsSchema.parse(request.settings)
      await this.#enqueueWrite(async () => {
        await this.initialize()
        this.#database.transaction(() => {
          this.#database.connection
            .prepare('INSERT OR REPLACE INTO memory_meta (key, value) VALUES (?, ?)')
            .run(RECALL_SETTINGS_META_KEY, JSON.stringify(nextSettings))
        })
      })
      return { kind: 'settings', settings: this.#readSettingsSync() }
    }

    if (request.action === 'preview') {
      await this.initialize()
      const settings = this.#readSettingsSync()
      if (!settings.automatic) return { kind: 'preview', settings, preview: [] }
      const { summaries } = await this.#packRecall(
        settings.project ? scopes : [user],
        { pinnedCommitSeq: this.#currentCommitSeq(), ownCommitSeqs: new Set() },
        request.query,
        cwd,
        request.taskPhase,
        settings.topics
      )
      const items = summaries.map(({ projectId: _projectId, ...item }) => item)
      return {
        kind: 'preview',
        settings,
        preview: MemoryPreviewSchema.parse(items)
      }
    }

    if (request.action === 'save') {
      const {
        key,
        scope,
        summary,
        content,
        category,
        expectedRevision,
        knowledgeClass,
        enforcement,
        pinned,
        conditions,
        exceptions,
        sourceQuote,
        verificationState
      } = request
      if (!content.trim() || Buffer.byteLength(content) > 4096)
        throw new Error('Enter memory content between 1 byte and 4 KiB.')
      await this.initialize()
      const previous = expectedRevision
        ? this.#queryRecords([select(scope)], 'current').find((item) => item.key === key)
        : undefined
      if (expectedRevision && !previous)
        throw new Error('This memory was removed. Refresh the list and choose another memory.')

      const rememberPayload: MemoryRememberInput = {
        key,
        scope,
        summary,
        content,
        category,
        expectedRevision,
        provenance: { sourceKind: 'user' },
        verificationState: verificationState ?? previous?.verificationState ?? 'unverified'
      }
      const resolvedKnowledgeClass =
        knowledgeClass === undefined ? previous?.knowledgeClass : knowledgeClass
      if (resolvedKnowledgeClass != null) {
        rememberPayload.knowledgeClass = resolvedKnowledgeClass
      }
      const resolvedEnforcement = enforcement === undefined ? previous?.enforcement : enforcement
      if (resolvedEnforcement != null) {
        rememberPayload.enforcement = resolvedEnforcement
      }
      const resolvedPinned = pinned ?? previous?.pinned
      if (resolvedPinned !== undefined) {
        rememberPayload.pinned = resolvedPinned
      }
      const resolvedConditions = conditions ?? previous?.conditions
      if (resolvedConditions && resolvedConditions.length > 0) {
        rememberPayload.conditions = resolvedConditions
      }
      const resolvedExceptions = exceptions ?? previous?.exceptions
      if (resolvedExceptions && resolvedExceptions.length > 0) {
        rememberPayload.exceptions = resolvedExceptions
      }
      const resolvedSourceQuote =
        sourceQuote === undefined
          ? previous?.sourceQuote
          : sourceQuote && sourceQuote.trim()
            ? sourceQuote.trim()
            : undefined
      if (resolvedSourceQuote !== undefined) {
        rememberPayload.sourceQuote = resolvedSourceQuote
      }
      // An edit is user-authored, but an unchanged citation still refers to the original turn.
      if (previous?.provenance && resolvedSourceQuote === previous.sourceQuote) {
        rememberPayload.provenance = { ...previous.provenance, sourceKind: 'user' }
      }
      if (previous?.evidence && previous.evidence.length > 0) {
        rememberPayload.evidence = previous.evidence
      }

      const parsed = MemoryRememberInputSchema.parse(rememberPayload)
      await this.#mutate(
        select(scope),
        parsed,
        false,
        { actor: 'user', taintLevel: 'clean', cwd },
        undefined
      )
      const savedRecord = this.#queryRecords([select(scope)], 'current').find(
        (item) => item.key === key
      )
      if (!savedRecord) throw new Error('Saved memory could not be loaded.')
      return {
        kind: 'saved',
        settings: this.#readSettingsSync(),
        record: toMemoryItem(savedRecord)
      }
    }

    if (request.action === 'forget') {
      const { key, scope, expectedRevision } = request
      const parsed = MemoryForgetInputSchema.parse({ key, scope, expectedRevision })
      const { receipt } = await this.#mutate(
        select(scope),
        parsed,
        true,
        { actor: 'user', taintLevel: 'clean', cwd },
        undefined
      )
      const result: Extract<MemoryResult, { kind: 'forgotten' }> = {
        kind: 'forgotten',
        settings: this.#readSettingsSync(),
        scope: receipt.scope,
        key: receipt.key,
        revision: receipt.revision
      }
      if (receipt.relatedActiveKeys?.length) {
        result.relatedActiveKeys = receipt.relatedActiveKeys.slice(0, 5)
      }
      return result
    }

    if (request.action === 'history') {
      const history = await this.getVersionHistory(request.scope, projectId, request.key)
      const newestFirst = [...history].reverse()
      const currentRevision = newestFirst[0]?.revision ?? 0
      const versions: MemoryVersionView[] = newestFirst.slice(0, request.limit).map((item) => {
        const view: MemoryVersionView = {
          revision: item.revision,
          commitSeq: item.commitSeq,
          summary: item.summary,
          content: item.content,
          category: item.category,
          recordedAt: item.recordedAt,
          supersededAt: item.validToAt
        }
        if (item.knowledgeClass !== undefined) view.knowledgeClass = item.knowledgeClass
        if (item.enforcement !== undefined) view.enforcement = item.enforcement
        if (item.verificationState !== undefined) view.verificationState = item.verificationState
        if (item.provenance !== undefined) view.provenance = item.provenance
        if (item.sourceQuote !== undefined) view.sourceQuote = item.sourceQuote
        if (item.evidence) view.evidence = item.evidence.map(evidenceView)
        if (item.lastVerifiedAt !== null)
          view.lastVerifiedAt = new Date(item.lastVerifiedAt).toISOString()
        if (item.conditions) view.conditions = item.conditions
        if (item.exceptions) view.exceptions = item.exceptions
        view.taintLevel = item.taintLevel
        return view
      })
      return {
        kind: 'history',
        scope: request.scope,
        key: request.key,
        currentRevision,
        versions
      }
    }

    if (request.action === 'rollback') {
      await this.rollback(
        request.scope,
        projectId,
        request.key,
        request.targetRevision,
        request.expectedRevision
      )
      const restored = this.#queryRecords([select(request.scope)], 'current').find(
        (item) => item.key === request.key
      )
      if (!restored) throw new Error('Restored memory could not be loaded.')
      return {
        kind: 'rolled-back',
        settings: this.#readSettingsSync(),
        record: toMemoryItem(restored),
        targetRevision: request.targetRevision
      }
    }

    if (request.action === 'verify') {
      await this.initialize()
      const allActive = this.#queryRecords(scopes, 'current')
      const targetKeys = new Set(request.targets.map((item) => `${item.scope}:${item.key}`))
      const matched = allActive.filter((record) => targetKeys.has(`${record.scope}:${record.key}`))
      const verifications = await verifyMemoryEvidence(matched, cwd)
      const results: MemoryDriftResult[] = matched.map((record) => {
        const verified = applyEvidenceVerification(record, verifications)
        const item: MemoryDriftResult = {
          scope: record.scope,
          key: record.key,
          revision: record.revision,
          driftState: verified.driftState ?? 'unverified'
        }
        if (verified.driftDetail !== undefined) item.driftDetail = verified.driftDetail
        if (verified.resolvedFilePath !== undefined)
          item.resolvedFilePath = verified.resolvedFilePath
        if (verified.resolvedSymbol !== undefined) item.resolvedSymbol = verified.resolvedSymbol
        return item
      })
      return { kind: 'verified', results }
    }

    // action === 'list'
    await this.initialize()
    const userCount = this.#countActiveInScopes([user])
    const projectCount = project ? this.#countActiveInScopes([project]) : 0
    const targetScopes = request.scope ? [select(request.scope)] : scopes
    const allRecords = this.#queryRecords(targetScopes, 'current')
    const searchLower = request.search?.trim().toLowerCase() ?? ''

    const filtered = allRecords.filter((record) => {
      if (request.category && record.category !== request.category) return false
      if (request.knowledgeClass && record.knowledgeClass !== request.knowledgeClass) return false
      if (request.verificationState && record.verificationState !== request.verificationState)
        return false
      if (request.pinnedOnly && !record.pinned) return false
      if (searchLower) {
        const hay = `${record.key} ${record.summary} ${record.content}`.toLowerCase()
        if (!hay.includes(searchLower)) return false
      }
      return true
    })

    // Sort pinned guardrails first within each scope, then newest first.
    filtered.sort((left, right) => {
      if (Boolean(left.pinned) !== Boolean(right.pinned)) return left.pinned ? -1 : 1
      if (left.scope !== right.scope) return left.scope === 'project' ? -1 : 1
      return right.updatedAt - left.updatedAt || left.key.localeCompare(right.key, 'en')
    })

    const totalCount = filtered.length
    const pageRecords = filtered.slice(request.offset, request.offset + request.limit)
    const finalRecords =
      request.verifyDrift && pageRecords.length > 0
        ? (() => {
            return verifyMemoryEvidence(pageRecords, cwd).then((verifications) =>
              pageRecords.map((record) => applyEvidenceVerification(record, verifications))
            )
          })()
        : Promise.resolve(pageRecords)

    const hydrated = await finalRecords
    return {
      kind: 'page',
      settings: this.#readSettingsSync(),
      records: hydrated.map(toMemoryItem),
      totalCount,
      scopeCounts: { user: userCount, project: projectCount },
      offset: request.offset,
      limit: request.limit,
      hasMore: request.offset + hydrated.length < totalCount
    }
  }

  openContext({
    projectId,
    cwd,
    sessionId,
    sourceText,
    getSourceEventSeq,
    taintLevel,
    getTaintLevel,
    snapshotCommitSeq
  }: MemoryBinding = {}): MemoryContext {
    const { user, project, scopes, select } = this.#bind(projectId)
    const resolveEffectiveTaint = (): MemoryTaintLevel => getTaintLevel?.() ?? taintLevel ?? 'clean'
    const normalizedSessionId = sessionId?.trim() ? sessionId.trim() : undefined
    const validateSourceQuote = (quote: string): string | null =>
      sourceText?.includes(quote)
        ? null
        : 'The memory source quote must match the current user message exactly. Omit it if no exact excerpt applies.'
    let pinnedCommitSeq: number | undefined =
      snapshotCommitSeq !== undefined
        ? snapshotCommitSeq
        : this.#database.isInitialized
          ? this.#currentCommitSeq()
          : undefined
    const ownCommitSeqs = new Set<number>()

    const resolveVisibility = async (overrideCommitSeq?: number): Promise<SnapshotVisibility> => {
      await this.initialize()
      if (overrideCommitSeq !== undefined) {
        return { pinnedCommitSeq: overrideCommitSeq, ownCommitSeqs: new Set<number>() }
      }
      if (pinnedCommitSeq === undefined) {
        pinnedCommitSeq = this.#currentCommitSeq()
      }
      return { pinnedCommitSeq, ownCommitSeqs }
    }

    return {
      validateSourceQuote,
      preferences: async (requestText = '', options?: MemoryQueryOptions) => {
        const settings = await this.#readSettings()
        if (!settings.automatic) return ''
        const activeScopes = settings.project ? scopes : [user]
        const visibility = await resolveVisibility(options?.snapshotCommitSeq)
        const taskPhase: MemoryTaskPhase = options?.taskPhase ?? 'planning_or_qa'
        const { output, records: recalledRecords } = await this.#packRecall(
          activeScopes,
          visibility,
          requestText,
          options?.cwd ?? cwd,
          taskPhase,
          settings.topics
        )
        if (!options?.dryRun) {
          this.#recordRecallAudit(
            normalizedSessionId ?? null,
            visibility.pinnedCommitSeq,
            taskPhase,
            output,
            recalledRecords
          )
        }
        return output
      },
      search: async (input, options?: MemoryQueryOptions) => {
        const { query, scope, limit = 10 } = MemorySearchInputSchema.parse(input)
        const targetScopes = scope ? [select(scope)] : scopes
        const visibility = await resolveVisibility(options?.snapshotCommitSeq)
        return this.#search(
          query,
          limit,
          targetScopes,
          visibility,
          options?.cwd ?? cwd,
          options?.snapshotCommitSeq === undefined
        )
      },
      remember: async (input, signal) => {
        signal?.throwIfAborted()
        const parsed = MemoryRememberInputSchema.parse(input)
        assertSafeMemoryWrite(parsed)
        const citationError = parsed.sourceQuote && validateSourceQuote(parsed.sourceQuote)
        if (citationError) throw new Error(citationError)
        const effectiveTaint = resolveEffectiveTaint()
        if (effectiveTaint === 'untrusted_context' && parsed.enforcement === 'hard_guardrail') {
          throw new Error(
            'Memory write blocked: untrusted context cannot save hard_guardrail enforcement memories.'
          )
        }
        const boundScope = select(parsed.scope)
        // Ensure turn snapshot is pinned before committing our own write so concurrent writes stay isolated.
        const preCapture =
          pinnedCommitSeq === undefined && this.#database.isInitialized
            ? this.#currentCommitSeq()
            : pinnedCommitSeq
        const { receipt, commitSeq } = await this.#mutate(
          boundScope,
          parsed,
          false,
          {
            actor: 'assistant',
            sessionId: normalizedSessionId,
            sourceEventSeq: normalizedSessionId ? getSourceEventSeq?.() : undefined,
            taintLevel: effectiveTaint,
            cwd
          },
          signal
        )
        if (pinnedCommitSeq === undefined) {
          pinnedCommitSeq = preCapture ?? Math.max(0, commitSeq - 1)
        }
        ownCommitSeqs.add(commitSeq)
        return receipt
      },
      forget: async (input, signal) => {
        signal?.throwIfAborted()
        const parsed = MemoryForgetInputSchema.parse(input)
        const boundScope = select(parsed.scope)
        const preCapture =
          pinnedCommitSeq === undefined && this.#database.isInitialized
            ? this.#currentCommitSeq()
            : pinnedCommitSeq
        const { receipt, commitSeq } = await this.#mutate(
          boundScope,
          parsed,
          true,
          {
            actor: 'assistant',
            sessionId: normalizedSessionId,
            taintLevel: resolveEffectiveTaint(),
            cwd
          },
          signal
        )
        if (pinnedCommitSeq === undefined) {
          pinnedCommitSeq = preCapture ?? Math.max(0, commitSeq - 1)
        }
        ownCommitSeqs.add(commitSeq)
        return receipt
      },
      forFilePath: async (filePath, options?: MemoryQueryOptions) => {
        if (!project) return []
        const settings = await this.#readSettings()
        if (!settings.automatic || !settings.project || !settings.fileReminders) return []
        const activeCwd = options?.cwd ?? cwd
        const normalizedTarget = await normalizeLookupFilePath(filePath, activeCwd)
        if (!normalizedTarget) return []
        const visibility = await resolveVisibility(options?.snapshotCommitSeq)
        const projectRecords = this.#queryRecords([project], visibility)
        const matching = projectRecords
          .filter((record) =>
            record.evidence?.some(
              (entry) => normalizePosixEvidencePath(entry.filePath) === normalizedTarget
            )
          )
          .sort(
            (left, right) =>
              FILE_LOOKUP_CATEGORY_PRIORITY[left.category] -
                FILE_LOOKUP_CATEGORY_PRIORITY[right.category] ||
              right.updatedAt - left.updatedAt ||
              left.key.localeCompare(right.key, 'en')
          )
          .slice(0, MAX_FILE_PATH_MEMORIES)
        if (!matching.length) return []
        const verifications = await verifyMemoryEvidence(matching, activeCwd)
        return matching.map((record) => applyEvidenceVerification(record, verifications))
      },
      checkRevisions: async (
        deps: readonly MemoryRevisionDependency[]
      ): Promise<readonly MemoryRevisionCheckResult[]> => {
        if (!deps.length) return []
        for (const dep of deps) {
          select(dep.scope)
        }
        await this.initialize()

        const lookupStmt = this.#database.connection.prepare(
          `SELECT current_revision, status FROM memory_entries
           WHERE scope = ? AND project_id = ? AND key = ?`
        )
        const HeadCheckSchema = z.object({
          current_revision: z.number().int(),
          status: z.enum(['active', 'deleted'])
        })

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
          const head = HeadCheckSchema.parse(raw)
          const stale =
            head.current_revision !== dep.revision ||
            (dep.revision > 0 && head.status === 'deleted')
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
  }

  async #search(
    query: string,
    limit: number,
    scopes: readonly BoundScope[],
    visibility: SnapshotVisibility,
    cwd: string | null | undefined,
    allowFtsPrefilter: boolean
  ): Promise<MemorySearchResult> {
    let candidates: MemoryRecord[]
    const activeCount = this.#countActiveInScopes(scopes)
    // FTS indexes only the current head. After an intervening foreign write it can
    // omit still-visible historical content, even when the latest write was ours.
    if (
      allowFtsPrefilter &&
      activeCount > FTS_PREFILTER_THRESHOLD &&
      visibility.pinnedCommitSeq + visibility.ownCommitSeqs.size === this.#currentCommitSeq()
    ) {
      const ftsIds = this.#prefilterSearchCandidateIds(scopes, query)
      candidates =
        ftsIds !== null
          ? this.#queryRecords(scopes, visibility, ftsIds)
          : this.#queryRecords(scopes, visibility)
    } else {
      candidates = this.#queryRecords(scopes, visibility)
    }

    // Verify evidence on candidates so drift penalties apply cleanly without
    // polluting BM25 text with synthetic `[Stale memory: ...]` banners.
    const preRanked = rankSearchRecordsDetailed(candidates, query)
    if (preRanked.abstained || preRanked.records.length === 0) {
      const abstainedResult: MemorySearchResult = {
        records: [],
        truncated: false,
        abstained: true,
        unmatchedTerms: preRanked.unmatchedTerms,
        corpusMissing: preRanked.corpusMissing,
        termFrequencies: preRanked.termFrequencies
      }
      if (Object.keys(preRanked.perRecordMissingTerms).length > 0) {
        abstainedResult.perRecordMissingTerms = preRanked.perRecordMissingTerms
      }
      return abstainedResult
    }

    const verifications = await verifyMemoryEvidence(preRanked.records, cwd)
    const driftEnriched = preRanked.records.map((record) =>
      applyDriftMetadataOnly(record, verifications)
    )
    // Re-rank with verified driftState so fresh/moved outrank changed/unresolved/missing.
    const finalRanked = verifications.size
      ? rankSearchRecordsDetailed(driftEnriched, query)
      : preRanked

    const result: MemorySearchResult = { records: [], truncated: false }
    if (Object.keys(finalRanked.termFrequencies).length > 0) {
      result.termFrequencies = finalRanked.termFrequencies
    }
    // Reserve the longer 'false' flag. An untruncated response must fit too.
    let bytes = Buffer.byteLength(JSON.stringify(result))
    for (const rawRecord of finalRanked.records) {
      if (result.records.length >= limit) {
        result.truncated = true
        break
      }
      const record = applyEvidenceVerification(rawRecord, verifications)
      const size = Buffer.byteLength(JSON.stringify(record)) + (result.records.length ? 1 : 0)
      if (bytes + size > MAX_MEMORY_SEARCH_BYTES) {
        result.truncated = true
        continue
      }
      result.records.push(record)
      bytes += size
    }
    return result
  }

  #mutate(
    scope: BoundScope,
    input: MemoryRememberInput | MemoryForgetInput,
    deleted: boolean,
    authority: WriteAuthority,
    signal?: AbortSignal
  ): Promise<{ receipt: MemoryReceipt; commitSeq: number }> {
    return this.#enqueueWrite(async () => {
      signal?.throwIfAborted()
      const remembered = deleted ? undefined : MemoryRememberInputSchema.parse(input)
      if (remembered) {
        assertSafeMemoryWrite(remembered)
        if (
          authority.taintLevel === 'untrusted_context' &&
          remembered.enforcement === 'hard_guardrail'
        ) {
          throw new Error(
            'Memory write blocked: untrusted context cannot save hard_guardrail enforcement memories.'
          )
        }
      }

      await this.initialize()
      signal?.throwIfAborted()

      // Best-effort workspace evidence enrichment (normalizedTokenSha + line bounds) outside SQLite tx.
      const enrichedEvidence =
        remembered?.evidence?.length && !deleted
          ? await enrichEvidenceMetadata(remembered.evidence, authority.cwd)
          : []
      signal?.throwIfAborted()

      return this.#database.transaction(() => {
        const existingRaw = this.#database.connection
          .prepare(
            `SELECT id, scope, project_id, key, current_version_id, current_revision,
                    status, pinned, created_at, updated_at
             FROM memory_entries
             WHERE scope = ? AND project_id = ? AND key = ?`
          )
          .get(scope.scope, scope.projectId, input.key)
        const existing = existingRaw ? EntryHeadRowSchema.parse(existingRaw) : undefined

        if (!existing && !deleted) {
          const activeCountRow = CountRowSchema.parse(
            this.#database.connection
              .prepare(
                `SELECT COUNT(*) AS total FROM memory_entries
                 WHERE scope = ? AND project_id = ? AND status = 'active'`
              )
              .get(scope.scope, scope.projectId)
          )
          if (activeCountRow.total >= MAX_SQLITE_ACTIVE_RECORDS_PER_SCOPE) {
            throw new Error(
              `This memory scope has reached its ${MAX_SQLITE_ACTIVE_RECORDS_PER_SCOPE}-record active limit. Update or forget an existing key instead.`
            )
          }
        }

        const revision = existing?.current_revision ?? 0
        const isExistingDeleted = existing?.status === 'deleted'
        if ((input.expectedRevision ?? 0) !== revision || (deleted && isExistingDeleted)) {
          if (isExistingDeleted) {
            throw new Error(
              `Memory "${input.key}" was deleted (current revision ${revision}). Only recreate it when explicitly requested by the user, using expectedRevision ${revision}.`
            )
          }
          throw new Error(
            `Memory "${input.key}" changed (current revision ${revision}). Search again and retry with its revision.`
          )
        }
        if (deleted && !existing) {
          throw new Error(
            `Memory "${input.key}" was not found in ${scope.scope} memory. Check the key and scope with SearchMemory.`
          )
        }
        if (revision === Number.MAX_SAFE_INTEGER) {
          throw new Error('This memory reached its revision limit. Use a new memory key.')
        }

        if (!deleted && remembered && existing && isExistingDeleted) {
          const tombstoneRaw = this.#database.connection
            .prepare(
              'SELECT entry_id, revision, rejected_fingerprint FROM memory_tombstones WHERE entry_id = ?'
            )
            .get(existing.id)
          if (tombstoneRaw) {
            const tombstone = TombstoneRowSchema.parse(tombstoneRaw)
            if (tombstone.rejected_fingerprint) {
              const incomingFingerprint = computeRejectedFingerprint(
                remembered.summary,
                remembered.content
              )
              if (
                tombstone.rejected_fingerprint === incomingFingerprint &&
                remembered.verificationState !== 'verified'
              ) {
                throw new Error(
                  `Memory "${input.key}" matches a previously forgotten conclusion. Update the summary or content, or pass verificationState: "verified" after verifying it is still valid.`
                )
              }
            }
          }
        }

        const now = Date.now()
        const nextRevision = revision + 1

        if (deleted || !remembered) {
          if (!existing || !existing.current_version_id) {
            throw new Error(
              `Memory "${input.key}" was not found in ${scope.scope} memory. Check the key and scope with SearchMemory.`
            )
          }
          const activeVersionRaw = this.#database.connection
            .prepare('SELECT summary, content FROM memory_versions WHERE version_id = ?')
            .get(existing.current_version_id)
          const activeVersion = z
            .object({ summary: z.string(), content: z.string() })
            .parse(activeVersionRaw)

          const commitSeq = this.#insertCommit(
            authority.sessionId ?? null,
            authority.actor,
            'forget',
            now
          )
          this.#database.connection
            .prepare(
              `UPDATE memory_versions
               SET valid_to_at = ?, superseded_commit_seq = ?
               WHERE version_id = ?`
            )
            .run(now, commitSeq, existing.current_version_id)

          this.#database.connection
            .prepare(
              `UPDATE memory_entries
               SET current_version_id = NULL, current_revision = ?, status = 'deleted', updated_at = ?
               WHERE id = ?`
            )
            .run(nextRevision, now, existing.id)

          const rejectedFingerprint = computeRejectedFingerprint(
            activeVersion.summary,
            activeVersion.content
          )
          this.#database.connection
            .prepare(
              `INSERT OR REPLACE INTO memory_tombstones (
                entry_id, scope, project_id, key, revision, commit_seq,
                rejected_fingerprint, reason, deleted_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`
            )
            .run(
              existing.id,
              scope.scope,
              scope.projectId,
              existing.key,
              nextRevision,
              commitSeq,
              rejectedFingerprint,
              now
            )

          this.#deleteFtsRow(existing.id)

          const relatedActiveKeys = this.#findRelatedActiveSiblingKeys(
            scope,
            existing.id,
            existing.key,
            activeVersion.summary,
            activeVersion.content,
            rejectedFingerprint
          )
          const receipt: MemoryReceipt = {
            scope: scope.scope,
            key: existing.key,
            revision: nextRevision,
            deleted: true
          }
          if (relatedActiveKeys.length > 0) {
            receipt.relatedActiveKeys = relatedActiveKeys
          }
          return { receipt, commitSeq }
        }

        // Remember (create, update, or recreate from tombstone)
        const commitSeq = this.#insertCommit(
          authority.sessionId ?? null,
          authority.actor,
          existing ? 'update' : 'create',
          now
        )
        const entryId = existing?.id ?? randomUUID()
        const newVersionId = randomUUID()
        const { knowledgeClass, enforcement } = resolveKnowledgeDefaults(
          remembered.category,
          remembered.knowledgeClass,
          remembered.enforcement
        )
        const pinnedValue =
          remembered.pinned !== undefined ? (remembered.pinned ? 1 : 0) : (existing?.pinned ?? 0)

        // Authoritative provenance & taint stamping: agent contexts always stamp
        // `sourceKind: 'assistant'` and cannot spoof `sourceKind: 'user'`.
        const stampedSourceKind: 'user' | 'assistant' =
          authority.actor === 'user' ? 'user' : 'assistant'
        const stampedSessionId =
          authority.actor === 'user'
            ? (remembered.provenance?.sourceSessionId ?? null)
            : (authority.sessionId ?? null)
        const stampedEventSeq =
          authority.actor === 'user'
            ? remembered.provenance?.sourceEventSeq
            : authority.sourceEventSeq
        const stampedTaintLevel: MemoryTaintLevel =
          authority.actor === 'user' ? (remembered.taintLevel ?? 'clean') : authority.taintLevel

        if (existing) {
          if (existing.status === 'active' && existing.current_version_id) {
            this.#database.connection
              .prepare(
                `UPDATE memory_versions
                 SET valid_to_at = ?, superseded_by_ver = ?, superseded_commit_seq = ?
                 WHERE version_id = ?`
              )
              .run(now, newVersionId, commitSeq, existing.current_version_id)
          }
          this.#database.connection
            .prepare('DELETE FROM memory_tombstones WHERE entry_id = ?')
            .run(entryId)
          this.#database.connection
            .prepare(
              `UPDATE memory_entries
               SET current_version_id = ?, current_revision = ?, status = 'active',
                   pinned = ?, updated_at = ?
               WHERE id = ?`
            )
            .run(newVersionId, nextRevision, pinnedValue, now, entryId)
        } else {
          this.#database.connection
            .prepare(
              `INSERT INTO memory_entries (
                id, scope, project_id, key, current_version_id, current_revision,
                status, pinned, recall_count, helpful_count, misleading_count,
                last_recalled_at, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, 0, 0, 0, NULL, ?, ?)`
            )
            .run(
              entryId,
              scope.scope,
              scope.projectId,
              remembered.key,
              newVersionId,
              nextRevision,
              pinnedValue,
              now,
              now
            )
        }

        this.#database.connection
          .prepare(
            `INSERT INTO memory_versions (
              version_id, entry_id, revision, commit_seq, category, knowledge_class,
              enforcement, summary, content, content_sha256, conditions_json, exceptions_json,
              verification_state, source_kind, source_session_id, source_event_seq,
              source_quote, taint_level, valid_from_at, valid_to_at, recorded_at,
              superseded_by_ver, superseded_commit_seq, last_verified_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?)`
          )
          .run(
            newVersionId,
            entryId,
            nextRevision,
            commitSeq,
            remembered.category,
            knowledgeClass,
            enforcement,
            remembered.summary,
            remembered.content,
            computeContentSha256(remembered.content),
            remembered.conditions?.length ? JSON.stringify(remembered.conditions) : null,
            remembered.exceptions?.length ? JSON.stringify(remembered.exceptions) : null,
            remembered.verificationState ?? null,
            stampedSourceKind,
            stampedSessionId,
            stampedEventSeq ?? null,
            remembered.sourceQuote ?? null,
            stampedTaintLevel,
            now,
            now,
            remembered.verificationState === 'verified' ? now : null
          )

        if (enrichedEvidence.length > 0) {
          const insertEvidence = this.#database.connection.prepare(
            `INSERT INTO memory_evidence (
              version_id, file_path, file_sha256, symbol, snippet_sha256,
              normalized_token_sha, start_line, end_line, git_branch,
              last_drift_state, last_checked_mtime_ms, last_checked_size, last_checked_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'fresh', ?, ?, ?)`
          )
          for (const item of enrichedEvidence) {
            insertEvidence.run(
              newVersionId,
              item.evidence.filePath,
              item.evidence.sha256,
              item.evidence.symbol ?? null,
              item.evidence.snippetSha256 ?? null,
              item.evidence.normalizedTokenSha ?? null,
              item.startLine ?? null,
              item.endLine ?? null,
              item.evidence.gitBranch ?? null,
              item.mtimeMs ?? null,
              item.size ?? null,
              now
            )
          }
        }

        this.#upsertFtsRow(
          entryId,
          scope.scope,
          scope.projectId,
          remembered.key,
          remembered.summary,
          remembered.content
        )

        return {
          receipt: {
            scope: scope.scope,
            key: remembered.key,
            revision: nextRevision,
            deleted: false
          },
          commitSeq
        }
      })
    })
  }
}

export type { MemoriesOptions, MemoryBinding }
export { Memories }
