import { randomUUID } from 'node:crypto'
import { CasBlobStore, type CasJsonValue } from '@main/data/sessions/cas-blobs'
import type { SessionDatabase } from '@main/data/sessions/database'
import { beginTx } from '@main/data/sessions/mvcc'
import { prepareCached } from '@main/data/sqlite-database'
import type Database from 'better-sqlite3'
import {
  filterInterruptedApprovalReminders,
  findApprovalForSettlement,
  getApprovalRow,
  listApprovalsByGoal,
  listApprovalsBySession,
  listPendingApprovalsForSession,
  readApprovalArgs,
  sessionHasAnyDurableApprovals
} from './queries'
import {
  cancelApprovedDurableApproval,
  decideDurableApproval,
  dischargeDurableApproval,
  expireApprovalRowInsideTx
} from './transitions'
import {
  APPROVAL_SELECT_COLUMNS,
  type ClaimDurableApprovalResult,
  computeApprovalIdempotencyKey,
  DEFAULT_DURABLE_APPROVAL_TTL_MS,
  type DecideDurableApprovalInput,
  type DecideDurableApprovalResult,
  type DurableApprovalRecord,
  type DurableApprovalRow,
  DurableApprovalStateError,
  type DurableApprovalStoreOptions,
  type HibernatePendingApprovalInput,
  normalizeJsonValue,
  toApprovalRecord
} from './types'

const MAX_NEGATIVE_SESSION_CACHE = 1_024

/**
 * Cross-restart durable approval coordinator backed by `durable_approvals` and CAS `blobs`.
 *
 * Enforces:
 * - Deterministic idempotency per `(sessionId, runId, toolCallId)` and CAS-externalized args.
 * - Single-window ownership claim mutual exclusion via atomic `claim_epoch` fencing.
 * - Atomic TTL expiry (`expireStale`) and fail-closed expiry checks on claim, decide, and discharge.
 * - Pre-wake drift invalidation when `workspace_tree_sha` or `mcp_catalog_revision` changed.
 * - Only a live approval can record a witness. Expiry at settlement cannot undo a tool effect.
 */
class DurableApprovalStore {
  private readonly database: SessionDatabase
  private readonly getBlobs?: () => CasBlobStore
  private readonly createId: () => string
  private readonly now: () => number
  private readonly defaultTtlMs: number
  private readonly sessionsWithoutApprovals = new Set<string>()
  private fallbackBlobs: { connection: Database.Database; store: CasBlobStore } | undefined

  constructor(options: DurableApprovalStoreOptions) {
    this.database = options.database
    this.getBlobs = options.getBlobs
    this.createId = options.createId ?? (() => randomUUID())
    this.now = options.now ?? (() => Date.now())
    this.defaultTtlMs = Math.max(
      1,
      Math.trunc(options.defaultTtlMs ?? DEFAULT_DURABLE_APPROVAL_TTL_MS)
    )
  }

  private resolveBlobs(): CasBlobStore {
    if (this.getBlobs) return this.getBlobs()
    const db = this.database.connection
    if (!this.fallbackBlobs || this.fallbackBlobs.connection !== db) {
      this.fallbackBlobs = { connection: db, store: new CasBlobStore(db) }
    }
    return this.fallbackBlobs.store
  }

  private getRow(approvalId: string): DurableApprovalRow | undefined {
    return getApprovalRow(this.database, approvalId)
  }

  hibernatePending(input: HibernatePendingApprovalInput): DurableApprovalRecord {
    this.sessionsWithoutApprovals.delete(input.sessionId)
    return this.database.transaction(() => {
      const db = this.database.connection
      const now = input.now ?? this.now()
      const idempotencyKey = computeApprovalIdempotencyKey(
        input.sessionId,
        input.runId,
        input.toolCallId
      )

      const existing = prepareCached<[string, string], DurableApprovalRow>(
        db,
        `SELECT ${APPROVAL_SELECT_COLUMNS}
         FROM durable_approvals
         WHERE session_id = ? AND idempotency_key = ?
         ORDER BY requested_at ASC
         LIMIT 1`
      ).get(input.sessionId, idempotencyKey)
      if (existing) {
        return toApprovalRecord(existing)
      }

      const approvalId = input.approvalId ?? this.createId()
      const txId = beginTx(db, {
        sessionId: input.sessionId,
        actor: input.actor ?? 'system',
        op: 'durable_approval_created',
        now
      })

      const normalizedArgs = normalizeJsonValue(input.args)
      const blobRef = this.resolveBlobs().putJson(normalizedArgs, { txId, now })
      const argsSha256 = blobRef.digest

      const ttlMs = Math.max(1, Math.trunc(input.ttlMs ?? this.defaultTtlMs))
      const expiresAt = input.expiresAt ?? now + ttlMs
      const initialOwnerId = input.ownerId ?? null
      const initialClaimEpoch = initialOwnerId !== null ? 1 : 0

      prepareCached<
        [
          string,
          string,
          string | null,
          string | null,
          string,
          string,
          string,
          string,
          string,
          string,
          string | null,
          number | null,
          string,
          string | null,
          number,
          number,
          number,
          number,
          number
        ]
      >(
        db,
        `INSERT INTO durable_approvals (
           approval_id, session_id, run_id, goal_id, tool_call_id, tool_name,
           args_sha256, args_blob_digest, cwd, reason, workspace_tree_sha,
           mcp_catalog_revision, idempotency_key, owner_id, claim_epoch, status,
           decision_json, witness_digest, requested_at, expires_at, decided_at,
           discharged_at, created_tx, updated_tx
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, NULL, NULL, ?, ?)`
      ).run(
        approvalId,
        input.sessionId,
        input.runId ?? null,
        input.goalId ?? null,
        input.toolCallId,
        input.toolName,
        argsSha256,
        blobRef.digest,
        input.cwd,
        input.reason,
        input.workspaceTreeSha ?? null,
        input.mcpCatalogRevision ?? null,
        idempotencyKey,
        initialOwnerId,
        initialClaimEpoch,
        now,
        expiresAt,
        txId,
        txId
      )

      const inserted = this.getRow(approvalId)
      if (!inserted) {
        throw new DurableApprovalStateError(
          approvalId,
          `Failed to read back hibernated durable approval "${approvalId}".`
        )
      }
      return toApprovalRecord(inserted)
    })
  }

  get(approvalId: string): DurableApprovalRecord | null {
    const row = this.getRow(approvalId)
    return row ? toApprovalRecord(row) : null
  }

  readArgs(approvalId: string): CasJsonValue | undefined {
    return readApprovalArgs(this.database, this.resolveBlobs(), approvalId)
  }

  expireStale(now?: number): number {
    return this.database.transaction(() => {
      const db = this.database.connection
      const effectiveNow = now ?? this.now()
      const staleCount = db
        .prepare<[number], { count: number }>(
          `SELECT COUNT(*) AS count
           FROM durable_approvals
           WHERE status = 'pending' AND expires_at <= ?`
        )
        .get(effectiveNow)
      if (!staleCount || staleCount.count === 0) return 0

      const txId = beginTx(db, {
        sessionId: null,
        actor: 'system',
        op: 'durable_approval_expired',
        now: effectiveNow
      })
      const result = db
        .prepare(
          `UPDATE durable_approvals
           SET status = 'expired',
               owner_id = NULL,
               decided_at = ?,
               updated_tx = ?
           WHERE status = 'pending' AND expires_at <= ?`
        )
        .run(effectiveNow, txId, effectiveNow)
      return result.changes
    })
  }

  claimOwner(approvalId: string, ownerId: string, now?: number): ClaimDurableApprovalResult {
    return this.database.transaction(() => {
      const db = this.database.connection
      const effectiveNow = now ?? this.now()
      const row = this.getRow(approvalId)
      if (!row) {
        return {
          ok: false,
          code: 'not_found',
          message: `Durable approval "${approvalId}" was not found.`
        }
      }

      if (row.status !== 'pending') {
        return {
          ok: false,
          code: 'not_pending',
          message: `Durable approval "${approvalId}" cannot be claimed in status "${row.status}".`,
          approval: toApprovalRecord(row)
        }
      }

      if (row.expires_at <= effectiveNow) {
        const expired = expireApprovalRowInsideTx(this.database, row, effectiveNow)
        return {
          ok: false,
          code: 'expired',
          message: `Durable approval "${approvalId}" expired at ${row.expires_at}.`,
          approval: expired
        }
      }

      if (row.owner_id !== null && row.owner_id !== ownerId) {
        return {
          ok: false,
          code: 'already_claimed',
          message: `Durable approval "${approvalId}" is already claimed by owner "${row.owner_id}".`,
          approval: toApprovalRecord(row)
        }
      }

      const txId = beginTx(db, {
        sessionId: row.session_id,
        actor: ownerId,
        op: 'durable_approval_claimed',
        now: effectiveNow
      })
      const nextEpoch = row.claim_epoch + 1
      const result = db
        .prepare(
          `UPDATE durable_approvals
           SET owner_id = ?,
               claim_epoch = ?,
               updated_tx = ?
           WHERE approval_id = ?
             AND status = 'pending'
             AND claim_epoch = ?
             AND (owner_id IS NULL OR owner_id = ?)`
        )
        .run(ownerId, nextEpoch, txId, approvalId, row.claim_epoch, ownerId)

      const updated = this.getRow(approvalId)
      if (!result.changes || !updated) {
        if (updated) {
          return {
            ok: false,
            code: 'already_claimed',
            message: `Durable approval "${approvalId}" claim raced with another owner.`,
            approval: toApprovalRecord(updated)
          }
        }
        return {
          ok: false,
          code: 'already_claimed',
          message: `Durable approval "${approvalId}" claim raced with another owner.`
        }
      }

      return {
        ok: true,
        approval: toApprovalRecord(updated),
        claimEpoch: updated.claim_epoch
      }
    })
  }

  releaseOwner(approvalId: string, ownerId: string, now?: number): boolean {
    return this.database.transaction(() => {
      const db = this.database.connection
      const effectiveNow = now ?? this.now()
      const row = this.getRow(approvalId)
      if (!row || row.status !== 'pending' || row.owner_id !== ownerId) return false
      const txId = beginTx(db, {
        sessionId: row.session_id,
        actor: ownerId,
        op: 'durable_approval_owner_released',
        now: effectiveNow
      })
      const result = db
        .prepare(
          `UPDATE durable_approvals
           SET owner_id = NULL,
               claim_epoch = claim_epoch + 1,
               updated_tx = ?
           WHERE approval_id = ? AND status = 'pending' AND owner_id = ?`
        )
        .run(txId, approvalId, ownerId)
      return result.changes > 0
    })
  }

  decide(
    approvalId: string,
    ownerId: string,
    input: DecideDurableApprovalInput
  ): DecideDurableApprovalResult {
    return decideDurableApproval(this.database, approvalId, ownerId, input, this.now)
  }

  discharge(approvalId: string, witnessDigest: string, now?: number): DurableApprovalRecord {
    return dischargeDurableApproval(this.database, approvalId, witnessDigest, now ?? this.now())
  }

  findForSettlement(
    sessionId: string,
    runId: string,
    toolCallId: string
  ): DurableApprovalRecord | null {
    if (this.sessionsWithoutApprovals.has(sessionId)) return null
    const matched = findApprovalForSettlement(this.database, sessionId, runId, toolCallId)
    if (matched) return matched
    if (!sessionHasAnyDurableApprovals(this.database, sessionId)) {
      if (this.sessionsWithoutApprovals.size >= MAX_NEGATIVE_SESSION_CACHE) {
        const oldest = this.sessionsWithoutApprovals.values().next().value
        if (oldest !== undefined) this.sessionsWithoutApprovals.delete(oldest)
      }
      this.sessionsWithoutApprovals.add(sessionId)
    }
    return null
  }

  cancelApproved(approvalId: string, reason?: string, now?: number): DurableApprovalRecord | null {
    return cancelApprovedDurableApproval(this.database, approvalId, reason, now ?? this.now())
  }

  listPendingForRecovery(sessionId: string, now?: number): DurableApprovalRecord[] {
    return this.database.transaction(() => {
      const effectiveNow = now ?? this.now()
      this.expireStale(effectiveNow)
      return listPendingApprovalsForSession(this.database, sessionId)
    })
  }

  /** Only the host's interrupted interactive runs can leave dismissible window approvals. */
  listInterruptedReminders(sessionId: string): DurableApprovalRecord[] {
    const pending = this.listPendingForRecovery(sessionId)
    return filterInterruptedApprovalReminders(this.database, sessionId, pending)
  }

  dismissReminder(sessionId: string, approvalId: string): void {
    this.database.transaction(() => {
      const item = this.listInterruptedReminders(sessionId).find(
        (entry) => entry.approvalId === approvalId
      )
      if (!item) throw new Error('This approval is no longer available.')
      // Process recovery has already terminated the run. A former window's claim
      // may only be transferred for cancellation inside this same transaction.
      if (item.ownerId !== null && !this.releaseOwner(approvalId, item.ownerId))
        throw new Error('This approval changed. Refresh the conversation and try again.')
      const owner = 'desktop-recovery'
      const claim = this.claimOwner(approvalId, owner)
      if (!claim.ok) throw new Error(claim.message)
      const result = this.decide(approvalId, owner, { decision: 'cancelled' })
      if (!result.ok) throw new Error(result.message)
    })
  }

  listBySession(sessionId: string): DurableApprovalRecord[] {
    return listApprovalsBySession(this.database, sessionId)
  }

  listByGoal(goalId: string): DurableApprovalRecord[] {
    return listApprovalsByGoal(this.database, goalId)
  }
}

export { DurableApprovalStore }
