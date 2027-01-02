import type { MemoryEvidence, MemoryRecord } from '@mico/protocol'
import {
  MemoryCategorySchema,
  MemoryEnforcementSchema,
  MemoryKnowledgeClassSchema,
  MemorySourceKindSchema,
  MemoryTaintLevelSchema,
  MemoryVerificationStateSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'
import type { MemoryVersionRecord } from '../contracts/schema'

const StringArrayJsonSchema = z.array(z.string())

// Zod row schemas for type-safe SQLite hydration without type assertions.
export const CountRowSchema = z.object({ total: z.number().int() })
export const CommitSeqRowSchema = z.object({ seq: z.number().int().nullable() })
export const MetaValueRowSchema = z.object({ value: z.string() })
export const EntryIdRowSchema = z.object({ id: z.string() })
export const EntryHeadRowSchema = z.object({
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
export const TombstoneRowSchema = z.object({
  entry_id: z.string(),
  revision: z.number().int(),
  rejected_fingerprint: z.string().nullable()
})
export const VersionTextRowSchema = z.object({
  summary: z.string(),
  content: z.string()
})
export const JoinedRecordRowSchema = z.object({
  entry_id: z.string(),
  scope: z.enum(['user', 'project']),
  project_id: z.string(),
  key: z.string(),
  pinned: z.number().int(),
  entry_created_at: z.number().int(),
  version_id: z.string(),
  revision: z.number().int(),
  commit_seq: z.number().int(),
  category: MemoryCategorySchema,
  knowledge_class: MemoryKnowledgeClassSchema,
  enforcement: MemoryEnforcementSchema,
  summary: z.string(),
  content: z.string(),
  content_sha256: z.string(),
  conditions_json: z.string().nullable(),
  exceptions_json: z.string().nullable(),
  verification_state: MemoryVerificationStateSchema.nullable(),
  source_kind: MemorySourceKindSchema.nullable(),
  source_session_id: z.string().nullable(),
  source_event_seq: z.number().int().nullable(),
  source_quote: z.string().nullable(),
  taint_level: MemoryTaintLevelSchema,
  valid_from_at: z.number().int(),
  valid_to_at: z.number().int().nullable(),
  recorded_at: z.number().int(),
  superseded_by_ver: z.string().nullable(),
  superseded_commit_seq: z.number().int().nullable(),
  last_verified_at: z.number().int().nullable()
})
export const EvidenceRowSchema = z.object({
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
export const FtsEntryIdRowSchema = z.object({ entry_id: z.string() })
export const SiblingRowSchema = z.object({
  entry_id: z.string(),
  key: z.string(),
  summary: z.string(),
  content: z.string()
})
export const HeadCheckRowSchema = z.object({
  current_revision: z.number().int(),
  status: z.enum(['active', 'deleted'])
})
export const SourceAnchorRowSchema = z.object({
  sessionId: z.string(),
  sourceEventSeq: z.number().int().positive(),
  sourceQuote: z.string().nullable()
})

export type JoinedRecordRow = z.infer<typeof JoinedRecordRowSchema>
type EvidenceRow = z.infer<typeof EvidenceRowSchema>

export const JOINED_VERSION_SELECT = `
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

export function evidenceRowToContract(row: EvidenceRow): MemoryEvidence {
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

function parseOptionalStringList(raw: string | null): string[] | undefined {
  if (!raw) return undefined
  const parsed = StringArrayJsonSchema.parse(JSON.parse(raw))
  return parsed.length > 0 ? parsed : undefined
}

export function rowToMemoryRecord(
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
  // Only a verified claim has a meaningful verification time.
  if (row.verification_state === 'verified' && row.last_verified_at !== null) {
    record.lastVerifiedAt = new Date(row.last_verified_at).toISOString()
  }
  if (row.verification_state !== null) {
    record.verificationState = row.verification_state
  }
  const provenance = readProvenance(row)
  if (provenance) record.provenance = provenance
  const conditions = parseOptionalStringList(row.conditions_json)
  if (conditions) record.conditions = conditions
  const exceptions = parseOptionalStringList(row.exceptions_json)
  if (exceptions) record.exceptions = exceptions
  if (row.pinned === 1) record.pinned = true
  if (row.source_quote) record.sourceQuote = row.source_quote
  const evidence = evidenceByVersion.get(row.version_id)
  if (evidence?.length) record.evidence = evidence
  return record
}

export function rowToVersionRecord(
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
  const conditions = parseOptionalStringList(row.conditions_json)
  if (conditions) version.conditions = conditions
  const exceptions = parseOptionalStringList(row.exceptions_json)
  if (exceptions) version.exceptions = exceptions
  if (row.verification_state !== null) version.verificationState = row.verification_state
  const provenance = readProvenance(row)
  if (provenance) version.provenance = provenance
  if (row.source_event_seq !== null) version.sourceEventSeq = row.source_event_seq
  if (row.source_quote) version.sourceQuote = row.source_quote
  const evidence = evidenceByVersion.get(row.version_id)
  if (evidence?.length) version.evidence = evidence
  return version
}
