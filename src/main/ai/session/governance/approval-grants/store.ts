import { beginTx } from '@main/data/sessions/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import { prepareCached } from '@main/data/sqlite-database'
import type { ApprovalGrant, ApprovalGrantMatcherKind, ApprovalGrantScope } from '@mico/protocol'
import type { SessionEventLog } from '../../persistence/event-log'
import { ActiveGrantIndex, type ApprovalGrantRow } from './index-cache'
import {
  normalizeCanonicalPath,
  normalizeMatcherValue,
  normalizeOptionalString,
  normalizeOptionalTimestamp,
  VALID_MATCHERS,
  VALID_SCOPES
} from './matcher'

type ApprovalGrantRecord = {
  id: string
  scope: ApprovalGrantScope
  sessionId: string | null
  branchId: string | null
  projectId: string | null
  matcherKind: ApprovalGrantMatcherKind
  matcherValue: string
  canonicalCwd: string | null
  schemaDigest: string
  label: string | null
  createdBy: string
  createdTx: number
  updatedTx: number
  createdAt: number
  updatedAt: number
  expiresAt: number | null
  lastUsedAt: number | null
  useCount: number
  revokedAt: number | null
  revokedReason: string | null
}

type CreateApprovalGrantInput = {
  id?: string
  scope: ApprovalGrantScope
  sessionId?: string | null
  branchId?: string | null
  projectId?: string | null
  matcherKind: ApprovalGrantMatcherKind
  matcherValue: string
  canonicalCwd?: string | null
  schemaDigest?: string | null
  label?: string | null
  createdBy?: string
  expiresAt?: number | null
  now?: number
}

type FindMatchingApprovalGrantInput = {
  sessionId?: string | null
  branchId?: string | null
  projectId?: string | null
  matcherKind: ApprovalGrantMatcherKind
  matcherValue: string
  canonicalCwd?: string | null
  schemaDigest?: string
  now?: number
}

type ListApprovalGrantsOptions = {
  sessionId?: string
  branchId?: string
  projectId?: string
  scope?: ApprovalGrantScope
  includeExpired?: boolean
  includeRevoked?: boolean
  now?: number
}

type RevokeAllApprovalGrantsInput = {
  sessionId?: string
  branchId?: string
  projectId?: string
  scope?: ApprovalGrantScope
  reason?: string
  now?: number
}

interface ApprovalGrantsRepoDependencies {
  readonly database: SessionDatabase
  readonly createId: () => string
  readonly now: () => number
  readonly ownerId: string
  readonly eventLog: SessionEventLog
}

function toApprovalGrantRecord(row: ApprovalGrantRow): ApprovalGrantRecord {
  return {
    id: row.id,
    scope: row.scope,
    sessionId: row.session_id,
    branchId: row.branch_id,
    projectId: row.project_id,
    matcherKind: row.matcher_kind,
    matcherValue: row.matcher_value,
    canonicalCwd: row.canonical_cwd,
    schemaDigest: row.schema_digest,
    label: row.label,
    createdBy: row.created_by,
    createdTx: row.created_tx,
    updatedTx: row.updated_tx,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    useCount: row.use_count,
    revokedAt: row.revoked_at,
    revokedReason: row.revoked_reason
  }
}

function toProtocolApprovalGrant(record: ApprovalGrantRecord): ApprovalGrant {
  const grant: ApprovalGrant = {
    id: record.id,
    scope: record.scope,
    matcherKind: record.matcherKind,
    matcherValue: record.matcherValue,
    createdAt: record.createdAt
  }
  if (record.schemaDigest.length > 0) grant.schemaDigest = record.schemaDigest
  if (record.expiresAt !== null) grant.expiresAt = record.expiresAt
  if (record.sessionId !== null) grant.sessionId = record.sessionId
  if (record.projectId !== null) grant.workspaceId = record.projectId
  if (record.revokedAt !== null) grant.revokedAt = record.revokedAt
  return grant
}

/**
 * Owns durable, scope-layered `approval_grants` persistence with exact
 * `schema_digest` binding (fail-closed on MCP schema drift), canonical path
 * containment, normalized bash prefix-array matching, expiry, audit trail,
 * and a generational in-memory active-grant index.
 */
class ApprovalGrantsRepo {
  private readonly activeIndex = new ActiveGrantIndex()

  constructor(private readonly deps: ApprovalGrantsRepoDependencies) {}

  invalidateCache(): void {
    this.activeIndex.invalidate()
  }

  getGrant(grantId: string): ApprovalGrantRecord | null {
    const row = prepareCached<[string], ApprovalGrantRow>(
      this.deps.database.connection,
      'SELECT * FROM approval_grants WHERE id = ?'
    ).get(grantId)
    return row ? toApprovalGrantRecord(row) : null
  }

  createGrant(input: CreateApprovalGrantInput): ApprovalGrantRecord {
    if (!VALID_SCOPES.has(input.scope)) {
      throw new Error(`Unsupported approval grant scope "${input.scope}".`)
    }
    if (!VALID_MATCHERS.has(input.matcherKind)) {
      throw new Error(`Unsupported approval grant matcher kind "${input.matcherKind}".`)
    }

    const sessionId = normalizeOptionalString(input.sessionId)
    const branchId = normalizeOptionalString(input.branchId)
    const projectId = normalizeOptionalString(input.projectId)

    if (input.scope === 'turn' || input.scope === 'session') {
      if (!sessionId) {
        throw new Error('Turn and session approval grants require a sessionId.')
      }
    } else if (input.scope === 'workspace') {
      if (!projectId) {
        throw new Error('Workspace approval grants require a projectId.')
      }
      if (sessionId !== null) {
        throw new Error('Workspace approval grants cannot bind to a sessionId.')
      }
    } else {
      if (sessionId !== null || projectId !== null) {
        throw new Error('Global approval grants cannot bind to a sessionId or projectId.')
      }
    }

    const matcherValue = normalizeMatcherValue(input.matcherKind, input.matcherValue)
    const rawCwd = normalizeOptionalString(input.canonicalCwd)
    const canonicalCwd = rawCwd ? normalizeCanonicalPath(rawCwd) : null
    const schemaDigest = input.schemaDigest?.trim() ?? ''
    const label = normalizeOptionalString(input.label)
    const createdBy = normalizeOptionalString(input.createdBy) ?? 'user'
    const expiresAt = normalizeOptionalTimestamp(input.expiresAt)
    const storedBranchId = input.scope === 'turn' || input.scope === 'session' ? branchId : null

    this.invalidateCache()
    return this.deps.database.transaction(() => {
      try {
        const db = this.deps.database.connection
        const now = input.now ?? this.deps.now()

        const existing = prepareCached<
          [string, string, string, string, string, string, string, string],
          ApprovalGrantRow
        >(
          db,
          `SELECT * FROM approval_grants
           WHERE revoked_at IS NULL
             AND scope = ?
             AND COALESCE(session_id, '') = ?
             AND COALESCE(branch_id, '') = ?
             AND COALESCE(project_id, '') = ?
             AND matcher_kind = ?
             AND matcher_value = ?
             AND COALESCE(canonical_cwd, '') = ?
             AND schema_digest = ?
           LIMIT 1`
        ).get(
          input.scope,
          sessionId ?? '',
          storedBranchId ?? '',
          projectId ?? '',
          input.matcherKind,
          matcherValue,
          canonicalCwd ?? '',
          schemaDigest
        )

        let activeExisting: ApprovalGrantRow | undefined = existing
        if (existing && existing.expires_at !== null && existing.expires_at <= now) {
          const expireTxId = beginTx(db, {
            sessionId: existing.session_id,
            actor: this.deps.ownerId,
            op: 'approval_grant_expired',
            now
          })
          prepareCached<[number, number, number, string]>(
            db,
            `UPDATE approval_grants
             SET revoked_at = ?, revoked_reason = 'expired', updated_tx = ?, updated_at = ?
             WHERE id = ? AND revoked_at IS NULL`
          ).run(now, expireTxId, now, existing.id)
          this.deps.eventLog.recordAudit({
            txId: expireTxId,
            sessionId: existing.session_id,
            branchId: existing.branch_id,
            actor: this.deps.ownerId,
            action: 'approval_grant_expired',
            targetKind: 'approval_grant',
            targetId: existing.id,
            details: {
              scope: existing.scope,
              matcherKind: existing.matcher_kind,
              matcherValue: existing.matcher_value,
              expiresAt: existing.expires_at
            },
            now
          })
          activeExisting = undefined
        }

        const txId = beginTx(db, {
          sessionId,
          actor: createdBy,
          op: 'approval_grant_created',
          now
        })

        if (activeExisting) {
          const nextLabel = input.label !== undefined ? label : activeExisting.label
          const nextExpiresAt =
            input.expiresAt !== undefined ? expiresAt : activeExisting.expires_at
          const updated = prepareCached<
            [string | null, number | null, number, number, string],
            ApprovalGrantRow
          >(
            db,
            `UPDATE approval_grants
             SET label = ?, expires_at = ?, updated_tx = ?, updated_at = ?
             WHERE id = ?
             RETURNING *`
          ).get(nextLabel, nextExpiresAt, txId, now, activeExisting.id)
          this.deps.eventLog.recordAudit({
            txId,
            sessionId,
            branchId: storedBranchId,
            actor: createdBy,
            action: 'approval_grant_created',
            targetKind: 'approval_grant',
            targetId: activeExisting.id,
            details: {
              scope: input.scope,
              matcherKind: input.matcherKind,
              matcherValue,
              projectId,
              schemaDigest,
              expiresAt: nextExpiresAt,
              upserted: true
            },
            now
          })
          if (!updated) throw new Error('Approval grant disappeared during upsert.')
          return toApprovalGrantRecord(updated)
        }

        const id = input.id ?? this.deps.createId()
        const inserted = prepareCached<
          [
            string,
            ApprovalGrantScope,
            string | null,
            string | null,
            string | null,
            ApprovalGrantMatcherKind,
            string,
            string | null,
            string,
            string | null,
            string,
            number,
            number,
            number,
            number,
            number | null
          ],
          ApprovalGrantRow
        >(
          db,
          `INSERT INTO approval_grants (
             id, scope, session_id, branch_id, project_id, matcher_kind, matcher_value,
             canonical_cwd, schema_digest, label, created_by, created_tx, updated_tx,
             created_at, updated_at, expires_at, last_used_at, use_count, revoked_at, revoked_reason
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL)
           RETURNING *`
        ).get(
          id,
          input.scope,
          sessionId,
          storedBranchId,
          projectId,
          input.matcherKind,
          matcherValue,
          canonicalCwd,
          schemaDigest,
          label,
          createdBy,
          txId,
          txId,
          now,
          now,
          expiresAt
        )
        this.deps.eventLog.recordAudit({
          txId,
          sessionId,
          branchId: storedBranchId,
          actor: createdBy,
          action: 'approval_grant_created',
          targetKind: 'approval_grant',
          targetId: id,
          details: {
            scope: input.scope,
            matcherKind: input.matcherKind,
            matcherValue,
            projectId,
            schemaDigest,
            expiresAt,
            upserted: false
          },
          now
        })

        if (!inserted) throw new Error('Approval grant failed to persist.')
        return toApprovalGrantRecord(inserted)
      } finally {
        this.invalidateCache()
      }
    })
  }

  findMatchingGrant(input: FindMatchingApprovalGrantInput): ApprovalGrantRecord | null {
    const rawCwd = normalizeOptionalString(input.canonicalCwd)
    const matched = this.activeIndex.findMatchingRow(this.deps.database.connection, {
      sessionId: normalizeOptionalString(input.sessionId),
      branchId: normalizeOptionalString(input.branchId),
      projectId: normalizeOptionalString(input.projectId),
      matcherKind: input.matcherKind,
      matcherValue: input.matcherValue,
      normalizedCwd: rawCwd ? normalizeCanonicalPath(rawCwd) : null,
      schemaDigest: input.schemaDigest?.trim() ?? '',
      now: input.now ?? this.deps.now()
    })
    return matched ? toApprovalGrantRecord(matched) : null
  }

  recordUse(grantId: string, now?: number): ApprovalGrantRecord | null {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const effectiveNow = now ?? this.deps.now()
      const updated = prepareCached<[number, number, string, number], ApprovalGrantRow>(
        db,
        `UPDATE approval_grants
         SET use_count = use_count + 1,
             last_used_at = ?,
             updated_at = ?
         WHERE id = ?
           AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)
         RETURNING *`
      ).get(effectiveNow, effectiveNow, grantId, effectiveNow)
      if (!updated) return null
      this.activeIndex.updateRow(updated)
      return toApprovalGrantRecord(updated)
    })
  }

  listGrants(options: ListApprovalGrantsOptions = {}): ApprovalGrantRecord[] {
    const conditions: string[] = []
    const params: Array<string | number> = []

    if (options.sessionId !== undefined) {
      conditions.push('session_id = ?')
      params.push(options.sessionId)
    }
    if (options.branchId !== undefined) {
      conditions.push('branch_id = ?')
      params.push(options.branchId)
    }
    if (options.projectId !== undefined) {
      conditions.push('project_id = ?')
      params.push(options.projectId)
    }
    if (options.scope !== undefined) {
      conditions.push('scope = ?')
      params.push(options.scope)
    }
    if (!options.includeRevoked) {
      conditions.push('revoked_at IS NULL')
    }
    if (!options.includeExpired) {
      const effectiveNow = options.now ?? this.deps.now()
      conditions.push('(expires_at IS NULL OR expires_at > ?)')
      params.push(effectiveNow)
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = prepareCached<Array<string | number>, ApprovalGrantRow>(
      this.deps.database.connection,
      `SELECT * FROM approval_grants
       ${whereClause}
       ORDER BY created_at DESC, id ASC`
    ).all(...params)
    return rows.map(toApprovalGrantRecord)
  }

  revokeGrant(grantId: string, reason = 'user_revoked', now?: number): boolean {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const existing = prepareCached<[string], ApprovalGrantRow>(
        db,
        'SELECT * FROM approval_grants WHERE id = ? AND revoked_at IS NULL'
      ).get(grantId)
      if (!existing) return false

      const effectiveNow = now ?? this.deps.now()
      const normalizedReason = normalizeOptionalString(reason) ?? 'user_revoked'
      const txId = beginTx(db, {
        sessionId: existing.session_id,
        actor: this.deps.ownerId,
        op: 'approval_grant_revoked',
        now: effectiveNow
      })
      const result = prepareCached<[number, string, number, number, string]>(
        db,
        `UPDATE approval_grants
         SET revoked_at = ?, revoked_reason = ?, updated_tx = ?, updated_at = ?
         WHERE id = ? AND revoked_at IS NULL`
      ).run(effectiveNow, normalizedReason, txId, effectiveNow, grantId)
      if (result.changes === 0) return false

      this.invalidateCache()
      this.deps.eventLog.recordAudit({
        txId,
        sessionId: existing.session_id,
        branchId: existing.branch_id,
        actor: this.deps.ownerId,
        action: 'approval_grant_revoked',
        targetKind: 'approval_grant',
        targetId: existing.id,
        details: {
          scope: existing.scope,
          matcherKind: existing.matcher_kind,
          matcherValue: existing.matcher_value,
          reason: normalizedReason
        },
        now: effectiveNow
      })
      return true
    })
  }

  revokeAllGrants(input: RevokeAllApprovalGrantsInput = {}): number {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const conditions: string[] = ['revoked_at IS NULL']
      const params: Array<string | number> = []

      if (input.sessionId !== undefined) {
        conditions.push('session_id = ?')
        params.push(input.sessionId)
      }
      if (input.branchId !== undefined) {
        conditions.push('branch_id = ?')
        params.push(input.branchId)
      }
      if (input.projectId !== undefined) {
        conditions.push('project_id = ?')
        params.push(input.projectId)
      }
      if (input.scope !== undefined) {
        conditions.push('scope = ?')
        params.push(input.scope)
      }

      const whereClause = `WHERE ${conditions.join(' AND ')}`
      const matching = prepareCached<Array<string | number>, ApprovalGrantRow>(
        db,
        `SELECT * FROM approval_grants ${whereClause}`
      ).all(...params)
      if (matching.length === 0) return 0

      const effectiveNow = input.now ?? this.deps.now()
      const normalizedReason = normalizeOptionalString(input.reason) ?? 'user_revoked'
      const txId = beginTx(db, {
        sessionId: input.sessionId ?? null,
        actor: this.deps.ownerId,
        op: 'approval_grant_revoked',
        now: effectiveNow
      })
      const result = prepareCached<Array<string | number>>(
        db,
        `UPDATE approval_grants
         SET revoked_at = ?, revoked_reason = ?, updated_tx = ?, updated_at = ?
         ${whereClause}`
      ).run(effectiveNow, normalizedReason, txId, effectiveNow, ...params)
      this.invalidateCache()

      for (const row of matching) {
        this.deps.eventLog.recordAudit({
          txId,
          sessionId: row.session_id,
          branchId: row.branch_id,
          actor: this.deps.ownerId,
          action: 'approval_grant_revoked',
          targetKind: 'approval_grant',
          targetId: row.id,
          details: {
            scope: row.scope,
            matcherKind: row.matcher_kind,
            matcherValue: row.matcher_value,
            reason: normalizedReason
          },
          now: effectiveNow
        })
      }
      return result.changes
    })
  }

  revokeBySchemaDrift(
    matcherKind: ApprovalGrantMatcherKind,
    matcherValue: string,
    currentSchemaDigest: string,
    now?: number
  ): number {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const normalizedValue =
        matcherKind === 'network_domain'
          ? matcherValue.trim().toLowerCase()
          : matcherKind === 'file_dir'
            ? normalizeCanonicalPath(matcherValue)
            : matcherValue.trim()
      const trimmedDigest = currentSchemaDigest.trim()

      const matching = prepareCached<[string, string, string], ApprovalGrantRow>(
        db,
        `SELECT * FROM approval_grants
         WHERE revoked_at IS NULL
           AND matcher_kind = ?
           AND matcher_value = ?
           AND schema_digest != ?`
      ).all(matcherKind, normalizedValue, trimmedDigest)
      if (matching.length === 0) return 0

      const effectiveNow = now ?? this.deps.now()
      const txId = beginTx(db, {
        sessionId: null,
        actor: this.deps.ownerId,
        op: 'approval_grant_revoked',
        now: effectiveNow
      })
      const result = prepareCached<[number, number, number, string, string, string]>(
        db,
        `UPDATE approval_grants
         SET revoked_at = ?, revoked_reason = 'schema_drift', updated_tx = ?, updated_at = ?
         WHERE revoked_at IS NULL
           AND matcher_kind = ?
           AND matcher_value = ?
           AND schema_digest != ?`
      ).run(effectiveNow, txId, effectiveNow, matcherKind, normalizedValue, trimmedDigest)
      this.invalidateCache()

      for (const row of matching) {
        this.deps.eventLog.recordAudit({
          txId,
          sessionId: row.session_id,
          branchId: row.branch_id,
          actor: this.deps.ownerId,
          action: 'approval_grant_revoked',
          targetKind: 'approval_grant',
          targetId: row.id,
          details: {
            scope: row.scope,
            matcherKind: row.matcher_kind,
            matcherValue: row.matcher_value,
            previousSchemaDigest: row.schema_digest,
            currentSchemaDigest: trimmedDigest,
            reason: 'schema_drift'
          },
          now: effectiveNow
        })
      }
      return result.changes
    })
  }

  expireStale(now?: number): number {
    return this.deps.database.transaction(() => {
      const db = this.deps.database.connection
      const effectiveNow = now ?? this.deps.now()
      const expired = prepareCached<[number], ApprovalGrantRow>(
        db,
        `SELECT * FROM approval_grants
         WHERE revoked_at IS NULL
           AND expires_at IS NOT NULL
           AND expires_at <= ?`
      ).all(effectiveNow)
      if (expired.length === 0) return 0

      const txId = beginTx(db, {
        sessionId: null,
        actor: this.deps.ownerId,
        op: 'approval_grant_expired',
        now: effectiveNow
      })
      const result = prepareCached<[number, number, number, number]>(
        db,
        `UPDATE approval_grants
         SET revoked_at = ?, revoked_reason = 'expired', updated_tx = ?, updated_at = ?
         WHERE revoked_at IS NULL
           AND expires_at IS NOT NULL
           AND expires_at <= ?`
      ).run(effectiveNow, txId, effectiveNow, effectiveNow)
      this.invalidateCache()

      for (const row of expired) {
        this.deps.eventLog.recordAudit({
          txId,
          sessionId: row.session_id,
          branchId: row.branch_id,
          actor: this.deps.ownerId,
          action: 'approval_grant_expired',
          targetKind: 'approval_grant',
          targetId: row.id,
          details: {
            scope: row.scope,
            matcherKind: row.matcher_kind,
            matcherValue: row.matcher_value,
            expiresAt: row.expires_at
          },
          now: effectiveNow
        })
      }
      return result.changes
    })
  }
}

export type {
  ApprovalGrantRecord,
  ApprovalGrantsRepoDependencies,
  CreateApprovalGrantInput,
  FindMatchingApprovalGrantInput,
  ListApprovalGrantsOptions,
  RevokeAllApprovalGrantsInput
}
export { ApprovalGrantsRepo, toProtocolApprovalGrant }
