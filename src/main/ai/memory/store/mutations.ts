import { randomUUID } from 'node:crypto'
import type { MemoryDatabase } from '@main/data/memory/database'
import {
  assertMutationPreconditions,
  assertTombstoneAllowsRecreate,
  type BoundScope,
  computeContentSha256,
  computeRejectedFingerprint,
  type EnrichedEvidenceMetadata,
  resolveMemoryWritePolicy,
  stampWriteProvenance,
  type WriteAuthority
} from '@mico/coding-agent/knowledge'
import type {
  MemoryCategory,
  MemoryEnforcement,
  MemoryForgetInput,
  MemoryKnowledgeClass,
  MemoryReceipt,
  MemoryRememberInput,
  MemorySourceKind,
  MemoryTaintLevel,
  MemoryVerificationState
} from '@mico/protocol'
import * as z from 'zod'
import type { MemoryRepository } from './repository'
import {
  CountRowSchema,
  EntryHeadRowSchema,
  EvidenceRowSchema,
  JOINED_VERSION_SELECT,
  JoinedRecordRowSchema,
  TombstoneRowSchema,
  VersionTextRowSchema
} from './rows'

interface VersionInsertRow {
  versionId: string
  entryId: string
  revision: number
  commitSeq: number
  category: MemoryCategory
  knowledgeClass: MemoryKnowledgeClass
  enforcement: MemoryEnforcement
  summary: string
  content: string
  contentSha256: string
  conditionsJson: string | null
  exceptionsJson: string | null
  verificationState: MemoryVerificationState | null
  sourceKind: MemorySourceKind | null
  sourceSessionId: string | null
  sourceEventSeq: number | null
  sourceQuote: string | null
  taintLevel: MemoryTaintLevel
  validFromAt: number
  recordedAt: number
  lastVerifiedAt: number | null
}

interface EvidenceInsertRow {
  filePath: string
  fileSha256: string
  symbol: string | null
  snippetSha256: string | null
  normalizedTokenSha: string | null
  startLine: number | null
  endLine: number | null
  gitBranch: string | null
  lastDriftState?: 'fresh' | null
  lastCheckedMtimeMs?: number | null
  lastCheckedSize?: number | null
  lastCheckedAt?: number | null
}

function findEntryHead(database: MemoryDatabase, scope: BoundScope, key: string) {
  const raw = database.connection
    .prepare(
      `SELECT id, scope, project_id, key, current_version_id, current_revision,
              status, pinned, created_at, updated_at
       FROM memory_entries
       WHERE scope = ? AND project_id = ? AND key = ?`
    )
    .get(scope.scope, scope.projectId, key)
  return raw ? EntryHeadRowSchema.parse(raw) : undefined
}

function supersedeVersion(
  database: MemoryDatabase,
  versionId: string,
  validToAt: number,
  commitSeq: number,
  supersededByVer: string | null
): void {
  if (supersededByVer !== null) {
    database.connection
      .prepare(
        `UPDATE memory_versions
         SET valid_to_at = ?, superseded_by_ver = ?, superseded_commit_seq = ?
         WHERE version_id = ?`
      )
      .run(validToAt, supersededByVer, commitSeq, versionId)
    return
  }
  database.connection
    .prepare(
      `UPDATE memory_versions
       SET valid_to_at = ?, superseded_commit_seq = ?
       WHERE version_id = ?`
    )
    .run(validToAt, commitSeq, versionId)
}

function insertVersionRow(database: MemoryDatabase, row: VersionInsertRow): void {
  database.connection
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
      row.versionId,
      row.entryId,
      row.revision,
      row.commitSeq,
      row.category,
      row.knowledgeClass,
      row.enforcement,
      row.summary,
      row.content,
      row.contentSha256,
      row.conditionsJson,
      row.exceptionsJson,
      row.verificationState,
      row.sourceKind,
      row.sourceSessionId,
      row.sourceEventSeq,
      row.sourceQuote,
      row.taintLevel,
      row.validFromAt,
      row.recordedAt,
      row.lastVerifiedAt
    )
}

function insertEvidenceRows(
  database: MemoryDatabase,
  versionId: string,
  rows: readonly EvidenceInsertRow[]
): void {
  if (!rows.length) return
  const stmt = database.connection.prepare(
    `INSERT INTO memory_evidence (
      version_id, file_path, file_sha256, symbol, snippet_sha256,
      normalized_token_sha, start_line, end_line, git_branch,
      last_drift_state, last_checked_mtime_ms, last_checked_size, last_checked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  for (const row of rows) {
    stmt.run(
      versionId,
      row.filePath,
      row.fileSha256,
      row.symbol,
      row.snippetSha256,
      row.normalizedTokenSha,
      row.startLine,
      row.endLine,
      row.gitBranch,
      row.lastDriftState ?? null,
      row.lastCheckedMtimeMs ?? null,
      row.lastCheckedSize ?? null,
      row.lastCheckedAt ?? null
    )
  }
}

function deleteTombstone(database: MemoryDatabase, entryId: string): void {
  database.connection.prepare('DELETE FROM memory_tombstones WHERE entry_id = ?').run(entryId)
}

function updateActiveEntryHead(
  database: MemoryDatabase,
  entryId: string,
  versionId: string,
  revision: number,
  pinned: number,
  updatedAt: number
): void {
  database.connection
    .prepare(
      `UPDATE memory_entries
       SET current_version_id = ?, current_revision = ?, status = 'active',
           pinned = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(versionId, revision, pinned, updatedAt, entryId)
}

export function commitMemoryRollback(
  database: MemoryDatabase,
  repository: MemoryRepository,
  bound: BoundScope,
  key: string,
  targetRevision: number,
  expectedRevision?: number
): MemoryReceipt {
  return database.transaction(() => {
    const entry = findEntryHead(database, bound, key)
    if (!entry) {
      throw new Error(`Memory "${key}" was not found in ${bound.scope} memory.`)
    }
    if (
      expectedRevision !== undefined &&
      (entry.current_revision !== expectedRevision || entry.status !== 'active')
    ) {
      throw new Error('The memory changed. Refresh its history before restoring a revision.')
    }
    const targetRaw = database.connection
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
    const commitSeq = repository.insertCommit(null, 'user', 'rollback', now)
    const newVersionId = randomUUID()
    const nextRevision = entry.current_revision + 1

    if (entry.status === 'active' && entry.current_version_id) {
      supersedeVersion(database, entry.current_version_id, now, commitSeq, newVersionId)
    }

    insertVersionRow(database, {
      versionId: newVersionId,
      entryId: entry.id,
      revision: nextRevision,
      commitSeq,
      category: target.category,
      knowledgeClass: target.knowledge_class,
      enforcement: target.enforcement,
      summary: target.summary,
      content: target.content,
      contentSha256: target.content_sha256,
      conditionsJson: target.conditions_json,
      exceptionsJson: target.exceptions_json,
      verificationState: target.verification_state,
      sourceKind: 'user',
      sourceSessionId: target.source_session_id,
      sourceEventSeq: target.source_event_seq,
      sourceQuote: target.source_quote,
      taintLevel: target.taint_level,
      validFromAt: now,
      recordedAt: now,
      lastVerifiedAt: target.verification_state === 'verified' ? target.last_verified_at : null
    })

    const targetEvidence = z.array(EvidenceRowSchema).parse(
      database.connection
        .prepare(
          `SELECT version_id, file_path, file_sha256, symbol, snippet_sha256,
                    normalized_token_sha, start_line, end_line, git_branch
             FROM memory_evidence WHERE version_id = ? ORDER BY id ASC`
        )
        .all(target.version_id)
    )
    insertEvidenceRows(
      database,
      newVersionId,
      targetEvidence.map((ev) => ({
        filePath: ev.file_path,
        fileSha256: ev.file_sha256,
        symbol: ev.symbol,
        snippetSha256: ev.snippet_sha256,
        normalizedTokenSha: ev.normalized_token_sha,
        startLine: ev.start_line,
        endLine: ev.end_line,
        gitBranch: ev.git_branch
      }))
    )

    deleteTombstone(database, entry.id)
    updateActiveEntryHead(database, entry.id, newVersionId, nextRevision, entry.pinned, now)

    repository.upsertFtsRow(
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
}

export type MemoryMutationCommand =
  | { readonly deleted: false; readonly input: MemoryRememberInput }
  | { readonly deleted: true; readonly input: MemoryForgetInput }

export interface CommittedMutation {
  receipt: MemoryReceipt
  entryId: string
  commitSeq: number
}

export function commitMemoryMutation(params: {
  database: MemoryDatabase
  repository: MemoryRepository
  scope: BoundScope
  command: MemoryMutationCommand
  authority: WriteAuthority
  enrichedEvidence: readonly EnrichedEvidenceMetadata[]
}): CommittedMutation {
  const { database, repository, scope, command, authority, enrichedEvidence } = params
  const { deleted, input } = command

  return database.transaction(() => {
    const existing = findEntryHead(database, scope, input.key)

    let activeCount: number | undefined
    if (!existing && !deleted) {
      const activeCountRow = CountRowSchema.parse(
        database.connection
          .prepare(
            `SELECT COUNT(*) AS total FROM memory_entries
             WHERE scope = ? AND project_id = ? AND status = 'active'`
          )
          .get(scope.scope, scope.projectId)
      )
      activeCount = activeCountRow.total
    }

    assertMutationPreconditions({
      existing: existing
        ? { currentRevision: existing.current_revision, status: existing.status }
        : undefined,
      deleted,
      scope,
      input,
      activeCount
    })

    const revision = existing?.current_revision ?? 0
    const isExistingDeleted = existing?.status === 'deleted'

    if (!command.deleted && existing && isExistingDeleted) {
      const tombstoneRaw = database.connection
        .prepare(
          'SELECT entry_id, revision, rejected_fingerprint FROM memory_tombstones WHERE entry_id = ?'
        )
        .get(existing.id)
      if (tombstoneRaw) {
        const tombstone = TombstoneRowSchema.parse(tombstoneRaw)
        assertTombstoneAllowsRecreate(tombstone.rejected_fingerprint, command.input)
      }
    }

    const now = Date.now()
    const nextRevision = revision + 1

    if (command.deleted) {
      if (!existing || !existing.current_version_id) {
        throw new Error(
          `Memory "${input.key}" was not found in ${scope.scope} memory. Check the key and scope with SearchMemory.`
        )
      }
      const activeVersionRaw = database.connection
        .prepare('SELECT summary, content FROM memory_versions WHERE version_id = ?')
        .get(existing.current_version_id)
      const activeVersion = VersionTextRowSchema.parse(activeVersionRaw)

      const commitSeq = repository.insertCommit(
        authority.sessionId ?? null,
        authority.actor,
        'forget',
        now
      )
      supersedeVersion(database, existing.current_version_id, now, commitSeq, null)

      database.connection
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
      database.connection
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

      repository.deleteFtsRow(existing.id)

      const relatedActiveKeys = repository.findRelatedActiveSiblingKeys(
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
      return { receipt, entryId: existing.id, commitSeq }
    }

    const remembered = command.input
    const { knowledgeClass, enforcement, pinned } = resolveMemoryWritePolicy(
      remembered,
      authority.taintLevel,
      existing?.pinned === 1
    )
    const pinnedValue = Number(pinned)

    // Remember (create, update, or recreate from tombstone)
    const commitSeq = repository.insertCommit(
      authority.sessionId ?? null,
      authority.actor,
      existing ? 'update' : 'create',
      now
    )
    const entryId = existing?.id ?? randomUUID()
    const newVersionId = randomUUID()
    const stamped = stampWriteProvenance(remembered, authority)

    if (existing) {
      if (existing.status === 'active' && existing.current_version_id) {
        supersedeVersion(database, existing.current_version_id, now, commitSeq, newVersionId)
      }
      deleteTombstone(database, entryId)
      updateActiveEntryHead(database, entryId, newVersionId, nextRevision, pinnedValue, now)
    } else {
      database.connection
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

    insertVersionRow(database, {
      versionId: newVersionId,
      entryId,
      revision: nextRevision,
      commitSeq,
      category: remembered.category,
      knowledgeClass,
      enforcement,
      summary: remembered.summary,
      content: remembered.content,
      contentSha256: computeContentSha256(remembered.content),
      conditionsJson: remembered.conditions?.length ? JSON.stringify(remembered.conditions) : null,
      exceptionsJson: remembered.exceptions?.length ? JSON.stringify(remembered.exceptions) : null,
      verificationState: remembered.verificationState ?? null,
      sourceKind: stamped.sourceKind,
      sourceSessionId: stamped.sessionId,
      sourceEventSeq: stamped.eventSeq ?? null,
      sourceQuote: remembered.sourceQuote ?? null,
      taintLevel: stamped.taintLevel,
      validFromAt: now,
      recordedAt: now,
      lastVerifiedAt: remembered.verificationState === 'verified' ? now : null
    })

    insertEvidenceRows(
      database,
      newVersionId,
      enrichedEvidence.map((item) => ({
        filePath: item.evidence.filePath,
        fileSha256: item.evidence.sha256,
        symbol: item.evidence.symbol ?? null,
        snippetSha256: item.evidence.snippetSha256 ?? null,
        normalizedTokenSha: item.evidence.normalizedTokenSha ?? null,
        startLine: item.startLine ?? null,
        endLine: item.endLine ?? null,
        gitBranch: item.evidence.gitBranch ?? null,
        lastDriftState: 'fresh',
        lastCheckedMtimeMs: item.mtimeMs ?? null,
        lastCheckedSize: item.size ?? null,
        lastCheckedAt: now
      }))
    )

    repository.upsertFtsRow(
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
      entryId,
      commitSeq
    }
  })
}
