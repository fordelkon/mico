import { randomUUID } from 'node:crypto'
import type { MemoryDatabase } from '@main/data/memory/database'
import {
  assertMutationPreconditions,
  assertTombstoneAllowsRecreate,
  type BoundScope,
  computeContentSha256,
  computeRejectedFingerprint,
  type EnrichedEvidenceMetadata,
  type MemoryForgetInput,
  type MemoryReceipt,
  type MemoryRememberInput,
  stampWriteProvenance,
  type WriteAuthority
} from '@mico/coding-agent/knowledge'
import { resolveKnowledgeDefaults } from '@mico/protocol'
import * as z from 'zod'
import type { MemoryRepository } from './repository'
import {
  CountRowSchema,
  EntryHeadRowSchema,
  EvidenceRowSchema,
  JOINED_VERSION_SELECT,
  JoinedRecordRowSchema,
  TombstoneRowSchema
} from './rows'
import { MAX_SQLITE_ACTIVE_RECORDS_PER_SCOPE } from './schema'

export function commitMemoryRollback(
  database: MemoryDatabase,
  repository: MemoryRepository,
  bound: BoundScope,
  key: string,
  targetRevision: number,
  expectedRevision?: number
): MemoryReceipt {
  return database.transaction(() => {
    const entryRaw = database.connection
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
      database.connection
        .prepare(
          `UPDATE memory_versions
           SET valid_to_at = ?, superseded_by_ver = ?, superseded_commit_seq = ?
           WHERE version_id = ?`
        )
        .run(now, newVersionId, commitSeq, entry.current_version_id)
    }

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
      database.connection
        .prepare(
          `SELECT version_id, file_path, file_sha256, symbol, snippet_sha256,
                    normalized_token_sha, start_line, end_line, git_branch
             FROM memory_evidence WHERE version_id = ? ORDER BY id ASC`
        )
        .all(target.version_id)
    )
    const insertEvidence = database.connection.prepare(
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

    database.connection.prepare('DELETE FROM memory_tombstones WHERE entry_id = ?').run(entry.id)

    database.connection
      .prepare(
        `UPDATE memory_entries
         SET current_version_id = ?, current_revision = ?, status = 'active', updated_at = ?
         WHERE id = ?`
      )
      .run(newVersionId, nextRevision, now, entry.id)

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
    const existingRaw = database.connection
      .prepare(
        `SELECT id, scope, project_id, key, current_version_id, current_revision,
                status, pinned, created_at, updated_at
         FROM memory_entries
         WHERE scope = ? AND project_id = ? AND key = ?`
      )
      .get(scope.scope, scope.projectId, input.key)
    const existing = existingRaw ? EntryHeadRowSchema.parse(existingRaw) : undefined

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
      activeCount,
      maxActiveRecords: MAX_SQLITE_ACTIVE_RECORDS_PER_SCOPE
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
      const activeVersion = z
        .object({ summary: z.string(), content: z.string() })
        .parse(activeVersionRaw)

      const commitSeq = repository.insertCommit(
        authority.sessionId ?? null,
        authority.actor,
        'forget',
        now
      )
      database.connection
        .prepare(
          `UPDATE memory_versions
           SET valid_to_at = ?, superseded_commit_seq = ?
           WHERE version_id = ?`
        )
        .run(now, commitSeq, existing.current_version_id)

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

    // Remember (create, update, or recreate from tombstone)
    const commitSeq = repository.insertCommit(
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
    const stamped = stampWriteProvenance(remembered, authority)

    if (existing) {
      if (existing.status === 'active' && existing.current_version_id) {
        database.connection
          .prepare(
            `UPDATE memory_versions
             SET valid_to_at = ?, superseded_by_ver = ?, superseded_commit_seq = ?
             WHERE version_id = ?`
          )
          .run(now, newVersionId, commitSeq, existing.current_version_id)
      }
      database.connection.prepare('DELETE FROM memory_tombstones WHERE entry_id = ?').run(entryId)
      database.connection
        .prepare(
          `UPDATE memory_entries
           SET current_version_id = ?, current_revision = ?, status = 'active',
               pinned = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(newVersionId, nextRevision, pinnedValue, now, entryId)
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
        stamped.sourceKind,
        stamped.sessionId,
        stamped.eventSeq ?? null,
        remembered.sourceQuote ?? null,
        stamped.taintLevel,
        now,
        now,
        remembered.verificationState === 'verified' ? now : null
      )

    if (enrichedEvidence.length > 0) {
      const insertEvidence = database.connection.prepare(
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
