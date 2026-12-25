import { createHash, randomUUID } from 'node:crypto'

import { canonicalJson } from '@main/data/canonical-json'
import { CasBlobStore, type CasJsonValue } from '@main/data/cas-blob-store'
import { beginTx } from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import * as z from 'zod'

const DEFAULT_DURABLE_APPROVAL_TTL_MS = 24 * 60 * 60_000

const DurableApprovalStatusSchema = z.enum([
  'pending',
  'approved',
  'rejected',
  'expired',
  'discharged',
  'cancelled'
])

const DurableApprovalDecisionSchema = z.enum(['approved', 'rejected', 'cancelled'])

const CasJsonSchema = z.json()

type DurableApprovalStatus = z.infer<typeof DurableApprovalStatusSchema>
type DurableApprovalDecision = z.infer<typeof DurableApprovalDecisionSchema>

type DurableApprovalRow = {
  approval_id: string
  session_id: string
  run_id: string | null
  goal_id: string | null
  tool_call_id: string
  tool_name: string
  args_sha256: string
  args_blob_digest: string | null
  cwd: string
  reason: string
  workspace_tree_sha: string | null
  mcp_catalog_revision: number | null
  idempotency_key: string
  owner_id: string | null
  claim_epoch: number
  status: DurableApprovalStatus
  decision_json: string | null
  witness_digest: string | null
  requested_at: number
  expires_at: number
  decided_at: number | null
  discharged_at: number | null
  created_tx: number
  updated_tx: number
}

interface DurableApprovalRecord {
  readonly approvalId: string
  readonly sessionId: string
  readonly runId: string | null
  readonly goalId: string | null
  readonly toolCallId: string
  readonly toolName: string
  readonly argsSha256: string
  readonly argsBlobDigest: string | null
  readonly cwd: string
  readonly reason: string
  readonly workspaceTreeSha: string | null
  readonly mcpCatalogRevision: number | null
  readonly idempotencyKey: string
  readonly ownerId: string | null
  readonly claimEpoch: number
  readonly status: DurableApprovalStatus
  readonly decisionPayload: CasJsonValue | null
  readonly witnessDigest: string | null
  readonly requestedAt: number
  readonly expiresAt: number
  readonly decidedAt: number | null
  readonly dischargedAt: number | null
  readonly createdTx: number
  readonly updatedTx: number
}

interface DurableApprovalStoreOptions {
  readonly database: SessionDatabase
  readonly createId?: () => string
  readonly now?: () => number
  readonly defaultTtlMs?: number
}

interface HibernatePendingApprovalInput {
  readonly approvalId?: string
  readonly sessionId: string
  readonly runId?: string | null
  readonly goalId?: string | null
  readonly toolCallId: string
  readonly toolName: string
  readonly args: CasJsonValue
  readonly cwd: string
  readonly reason: string
  readonly workspaceTreeSha?: string | null
  readonly mcpCatalogRevision?: number | null
  readonly ownerId?: string | null
  readonly ttlMs?: number
  readonly expiresAt?: number
  readonly now?: number
  readonly actor?: string
}

type ClaimApprovalErrorCode = 'not_found' | 'not_pending' | 'expired' | 'already_claimed'

type ClaimDurableApprovalResult =
  | {
      readonly ok: true
      readonly approval: DurableApprovalRecord
      readonly claimEpoch: number
    }
  | {
      readonly ok: false
      readonly code: ClaimApprovalErrorCode
      readonly message: string
      readonly approval?: DurableApprovalRecord
    }

interface DecideDurableApprovalInput {
  readonly decision: DurableApprovalDecision
  readonly decisionPayload?: CasJsonValue
  readonly currentWorkspaceTreeSha?: string | null
  readonly currentMcpCatalogRevision?: number | null
  readonly now?: number
}

type DecideApprovalErrorCode =
  'not_found' | 'not_pending' | 'owner_mismatch' | 'expired' | 'drift_invalidated'

type DecideDurableApprovalResult =
  | {
      readonly ok: true
      readonly approval: DurableApprovalRecord
    }
  | {
      readonly ok: false
      readonly code: DecideApprovalErrorCode
      readonly message: string
      readonly approval?: DurableApprovalRecord
    }

/**
 * Raised when execution or discharge is attempted on a refused, expired, cancelled,
 * or drift-invalidated authorization (`RefusalSafety`).
 */
class ApprovalRefusalSafetyError extends Error {
  readonly approvalId: string
  readonly status: DurableApprovalStatus

  constructor(approvalId: string, status: DurableApprovalStatus, message: string) {
    super(message)
    this.name = 'ApprovalRefusalSafetyError'
    this.approvalId = approvalId
    this.status = status
  }
}

/**
 * Raised when a durable approval transition violates lifecycle preconditions
 * (missing row, pending row not yet approved, duplicate discharge, or empty witness).
 */
class DurableApprovalStateError extends Error {
  readonly approvalId: string

  constructor(approvalId: string, message: string) {
    super(message)
    this.name = 'DurableApprovalStateError'
    this.approvalId = approvalId
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function normalizeJsonValue(value: CasJsonValue): CasJsonValue {
  return CasJsonSchema.parse(JSON.parse(JSON.stringify(value)))
}

/**
 * Deterministic SHA-256 idempotency key over `(sessionId, runId, toolCallId)`.
 */
function computeApprovalIdempotencyKey(
  sessionId: string,
  runId: string | null | undefined,
  toolCallId: string
): string {
  return sha256Hex(canonicalJson([sessionId, runId ?? '', toolCallId]))
}

function computeApprovalArgsSha256(args: CasJsonValue): string {
  return sha256Hex(canonicalJson(normalizeJsonValue(args)))
}

function toApprovalRecord(row: DurableApprovalRow): DurableApprovalRecord {
  const status = DurableApprovalStatusSchema.parse(row.status)
  const decisionPayload =
    row.decision_json !== null ? CasJsonSchema.parse(JSON.parse(row.decision_json)) : null
  return {
    approvalId: row.approval_id,
    sessionId: row.session_id,
    runId: row.run_id,
    goalId: row.goal_id,
    toolCallId: row.tool_call_id,
    toolName: row.tool_name,
    argsSha256: row.args_sha256,
    argsBlobDigest: row.args_blob_digest,
    cwd: row.cwd,
    reason: row.reason,
    workspaceTreeSha: row.workspace_tree_sha,
    mcpCatalogRevision: row.mcp_catalog_revision,
    idempotencyKey: row.idempotency_key,
    ownerId: row.owner_id,
    claimEpoch: row.claim_epoch,
    status,
    decisionPayload,
    witnessDigest: row.witness_digest,
    requestedAt: row.requested_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    dischargedAt: row.discharged_at,
    createdTx: row.created_tx,
    updatedTx: row.updated_tx
  }
}

const APPROVAL_SELECT_COLUMNS = `
  approval_id, session_id, run_id, goal_id, tool_call_id, tool_name,
  args_sha256, args_blob_digest, cwd, reason, workspace_tree_sha,
  mcp_catalog_revision, idempotency_key, owner_id, claim_epoch, status,
  decision_json, witness_digest, requested_at, expires_at, decided_at,
  discharged_at, created_tx, updated_tx
`

/**
 * Cross-restart durable approval coordinator backed by `durable_approvals` and CAS `blobs`.
 *
 * Enforces:
 * - Deterministic idempotency per `(sessionId, runId, toolCallId)` and CAS-externalized args.
 * - Single-window ownership claim mutual exclusion via atomic `claim_epoch` fencing.
 * - Atomic TTL expiry (`expireStale`) and fail-closed expiry checks on claim, decide, and discharge.
 * - Pre-wake drift invalidation when `workspace_tree_sha` or `mcp_catalog_revision` changed.
 * - Bounded Authorization Completeness (`approved -> discharged` with `witness_digest`) and
 *   `RefusalSafety` (rejected / expired / cancelled approvals can never discharge or execute).
 */
class DurableApprovalStore {
  private readonly database: SessionDatabase
  private readonly createId: () => string
  private readonly now: () => number
  private readonly defaultTtlMs: number

  constructor(options: DurableApprovalStoreOptions) {
    this.database = options.database
    this.createId = options.createId ?? (() => randomUUID())
    this.now = options.now ?? (() => Date.now())
    this.defaultTtlMs = Math.max(
      1,
      Math.trunc(options.defaultTtlMs ?? DEFAULT_DURABLE_APPROVAL_TTL_MS)
    )
  }

  private getRow(approvalId: string): DurableApprovalRow | undefined {
    return this.database.connection
      .prepare<[string], DurableApprovalRow>(
        `SELECT ${APPROVAL_SELECT_COLUMNS} FROM durable_approvals WHERE approval_id = ?`
      )
      .get(approvalId)
  }

  private expireRowInsideTx(row: DurableApprovalRow, now: number): DurableApprovalRecord {
    const db = this.database.connection
    const txId = beginTx(db, {
      sessionId: row.session_id,
      actor: 'system',
      op: 'durable_approval_expired',
      now
    })
    db.prepare(
      `UPDATE durable_approvals
       SET status = 'expired',
           owner_id = NULL,
           decided_at = ?,
           updated_tx = ?
       WHERE approval_id = ? AND status IN ('pending', 'approved')`
    ).run(now, txId, row.approval_id)
    const updated = this.getRow(row.approval_id)
    return toApprovalRecord(updated ?? row)
  }

  hibernatePending(input: HibernatePendingApprovalInput): DurableApprovalRecord {
    return this.database.transaction(() => {
      const db = this.database.connection
      const now = input.now ?? this.now()
      const idempotencyKey = computeApprovalIdempotencyKey(
        input.sessionId,
        input.runId,
        input.toolCallId
      )

      const existing = db
        .prepare<[string, string], DurableApprovalRow>(
          `SELECT ${APPROVAL_SELECT_COLUMNS}
           FROM durable_approvals
           WHERE session_id = ? AND idempotency_key = ?
           ORDER BY requested_at ASC
           LIMIT 1`
        )
        .get(input.sessionId, idempotencyKey)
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
      const blobs = new CasBlobStore(db)
      const blobRef = blobs.putJson(normalizedArgs, { txId, now })
      const argsSha256 = blobRef.digest

      const ttlMs = Math.max(1, Math.trunc(input.ttlMs ?? this.defaultTtlMs))
      const expiresAt = input.expiresAt ?? now + ttlMs
      const initialOwnerId = input.ownerId ?? null
      const initialClaimEpoch = initialOwnerId !== null ? 1 : 0

      db.prepare(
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
    const row = this.getRow(approvalId)
    if (!row || row.args_blob_digest === null) return undefined
    const blobs = new CasBlobStore(this.database.connection)
    const rawText = blobs.getText(row.args_blob_digest)
    if (rawText === undefined) return undefined
    const actualDigest = sha256Hex(rawText)
    if (actualDigest !== row.args_sha256) {
      throw new DurableApprovalStateError(
        approvalId,
        `Durable approval "${approvalId}" args blob failed SHA-256 integrity verification.`
      )
    }
    return CasJsonSchema.parse(JSON.parse(rawText))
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
        const expired = this.expireRowInsideTx(row, effectiveNow)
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
    return this.database.transaction(() => {
      const db = this.database.connection
      const effectiveNow = input.now ?? this.now()
      const decision = DurableApprovalDecisionSchema.parse(input.decision)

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
          message: `Durable approval "${approvalId}" is no longer pending (current status: "${row.status}").`,
          approval: toApprovalRecord(row)
        }
      }

      if (row.owner_id !== ownerId) {
        return {
          ok: false,
          code: 'owner_mismatch',
          message: `Durable approval "${approvalId}" is owned by "${row.owner_id ?? 'none'}", not "${ownerId}".`,
          approval: toApprovalRecord(row)
        }
      }

      if (row.expires_at <= effectiveNow) {
        const expired = this.expireRowInsideTx(row, effectiveNow)
        return {
          ok: false,
          code: 'expired',
          message: `Durable approval "${approvalId}" expired at ${row.expires_at} and cannot be decided.`,
          approval: expired
        }
      }

      if (decision === 'approved') {
        const driftReasons: string[] = []
        if (
          row.workspace_tree_sha !== null &&
          input.currentWorkspaceTreeSha !== undefined &&
          input.currentWorkspaceTreeSha !== row.workspace_tree_sha
        ) {
          driftReasons.push(
            `workspace_tree_sha drifted (${row.workspace_tree_sha} -> ${input.currentWorkspaceTreeSha ?? 'null'})`
          )
        }
        if (
          row.mcp_catalog_revision !== null &&
          input.currentMcpCatalogRevision !== undefined &&
          input.currentMcpCatalogRevision !== row.mcp_catalog_revision
        ) {
          driftReasons.push(
            `mcp_catalog_revision drifted (${row.mcp_catalog_revision} -> ${String(input.currentMcpCatalogRevision)})`
          )
        }

        if (driftReasons.length > 0) {
          const reason = `Approval invalidated before wake: ${driftReasons.join('; ')}.`
          const txId = beginTx(db, {
            sessionId: row.session_id,
            actor: ownerId,
            op: 'durable_approval_decided',
            now: effectiveNow
          })
          const driftPayload = canonicalJson({
            driftInvalidated: true,
            reason
          })
          db.prepare(
            `UPDATE durable_approvals
             SET status = 'cancelled',
                 owner_id = NULL,
                 decision_json = ?,
                 decided_at = ?,
                 updated_tx = ?
             WHERE approval_id = ? AND status = 'pending'`
          ).run(driftPayload, effectiveNow, txId, approvalId)
          const updated = this.getRow(approvalId)
          return {
            ok: false,
            code: 'drift_invalidated',
            message: reason,
            approval: toApprovalRecord(updated ?? row)
          }
        }
      }

      const txId = beginTx(db, {
        sessionId: row.session_id,
        actor: ownerId,
        op: 'durable_approval_decided',
        now: effectiveNow
      })
      const decisionJson =
        input.decisionPayload !== undefined
          ? canonicalJson(normalizeJsonValue(input.decisionPayload))
          : null

      db.prepare(
        `UPDATE durable_approvals
         SET status = ?,
             decision_json = ?,
             decided_at = ?,
             updated_tx = ?
         WHERE approval_id = ? AND status = 'pending' AND owner_id = ?`
      ).run(decision, decisionJson, effectiveNow, txId, approvalId, ownerId)

      const updated = this.getRow(approvalId)
      if (!updated) {
        return {
          ok: false,
          code: 'not_found',
          message: `Durable approval "${approvalId}" disappeared during update.`
        }
      }

      return {
        ok: true,
        approval: toApprovalRecord(updated)
      }
    })
  }

  /**
   * Transitions an `'approved'` authorization to `'discharged'` recording its execution
   * `witness_digest`. Strictly enforces `RefusalSafety` and `NoExecuteAfterExpiry`:
   * `'rejected'`, `'expired'`, and `'cancelled'` rows can NEVER be discharged or executed.
   */
  discharge(approvalId: string, witnessDigest: string, now?: number): DurableApprovalRecord {
    const trimmedWitness = witnessDigest.trim()
    if (trimmedWitness.length === 0) {
      throw new DurableApprovalStateError(
        approvalId,
        'Cannot discharge an approval with an empty witnessDigest.'
      )
    }

    const outcome = this.database.transaction(
      ():
        | { readonly kind: 'discharged'; readonly record: DurableApprovalRecord }
        | { readonly kind: 'not_found' }
        | {
            readonly kind: 'refused'
            readonly status: DurableApprovalStatus
            readonly message: string
          }
        | { readonly kind: 'invalid_state'; readonly status: DurableApprovalStatus } => {
        const db = this.database.connection
        const effectiveNow = now ?? this.now()
        const row = this.getRow(approvalId)
        if (!row) {
          return { kind: 'not_found' }
        }

        if (row.status === 'rejected' || row.status === 'expired' || row.status === 'cancelled') {
          return {
            kind: 'refused',
            status: row.status,
            message: `RefusalSafety violation: durable approval "${approvalId}" has terminal refused status "${row.status}" and can never be discharged or executed.`
          }
        }

        if (row.status !== 'approved') {
          return { kind: 'invalid_state', status: row.status }
        }

        if (row.expires_at <= effectiveNow) {
          this.expireRowInsideTx(row, effectiveNow)
          return {
            kind: 'refused',
            status: 'expired',
            message: `RefusalSafety violation: durable approval "${approvalId}" expired at ${row.expires_at} before discharge and cannot execute.`
          }
        }

        const txId = beginTx(db, {
          sessionId: row.session_id,
          actor: row.owner_id ?? 'system',
          op: 'durable_approval_discharged',
          now: effectiveNow
        })
        db.prepare(
          `UPDATE durable_approvals
           SET status = 'discharged',
               owner_id = NULL,
               witness_digest = ?,
               discharged_at = ?,
               updated_tx = ?
           WHERE approval_id = ? AND status = 'approved'`
        ).run(trimmedWitness, effectiveNow, txId, approvalId)

        const updated = this.getRow(approvalId)
        if (!updated) {
          return { kind: 'not_found' }
        }
        return { kind: 'discharged', record: toApprovalRecord(updated) }
      }
    )

    if (outcome.kind === 'discharged') {
      return outcome.record
    }
    if (outcome.kind === 'refused') {
      throw new ApprovalRefusalSafetyError(approvalId, outcome.status, outcome.message)
    }
    if (outcome.kind === 'invalid_state') {
      throw new DurableApprovalStateError(
        approvalId,
        `Durable approval "${approvalId}" cannot be discharged from status "${outcome.status}".`
      )
    }
    throw new DurableApprovalStateError(
      approvalId,
      `Durable approval "${approvalId}" was not found.`
    )
  }

  /**
   * Finds the latest `'approved'` durable approval matching `(sessionId, runId, toolCallId)`.
   */
  findApprovedForToolCall(
    sessionId: string,
    runId: string | null,
    toolCallId: string
  ): DurableApprovalRecord | null {
    const row =
      runId !== null
        ? this.database.connection
            .prepare<[string, string, string], DurableApprovalRow>(
              `SELECT ${APPROVAL_SELECT_COLUMNS}
               FROM durable_approvals
               WHERE session_id = ? AND run_id = ? AND tool_call_id = ? AND status = 'approved'
               ORDER BY requested_at DESC, rowid DESC
               LIMIT 1`
            )
            .get(sessionId, runId, toolCallId)
        : this.database.connection
            .prepare<[string, string], DurableApprovalRow>(
              `SELECT ${APPROVAL_SELECT_COLUMNS}
               FROM durable_approvals
               WHERE session_id = ? AND run_id IS NULL AND tool_call_id = ? AND status = 'approved'
               ORDER BY requested_at DESC, rowid DESC
               LIMIT 1`
            )
            .get(sessionId, toolCallId)
    return row ? toApprovalRecord(row) : null
  }

  /**
   * Cancels an `'approved'` authorization that did not execute (e.g., delivery failure or
   * post-approval guard block), matching `CancelApproved` in `DurableApprovalExpiry.tla`.
   */
  cancelApproved(approvalId: string, reason?: string, now?: number): DurableApprovalRecord | null {
    return this.database.transaction(() => {
      const db = this.database.connection
      const effectiveNow = now ?? this.now()
      const row = this.getRow(approvalId)
      if (!row || row.status !== 'approved') return null
      const txId = beginTx(db, {
        sessionId: row.session_id,
        actor: row.owner_id ?? 'system',
        op: 'durable_approval_cancelled',
        now: effectiveNow
      })
      const cancelJson = reason
        ? canonicalJson({ cancelledBeforeExecution: true, reason })
        : row.decision_json
      db.prepare(
        `UPDATE durable_approvals
         SET status = 'cancelled',
             owner_id = NULL,
             decision_json = ?,
             updated_tx = ?
         WHERE approval_id = ? AND status = 'approved'`
      ).run(cancelJson, txId, approvalId)
      const updated = this.getRow(approvalId)
      return updated ? toApprovalRecord(updated) : null
    })
  }

  /**
   * Expires all stale pending approvals atomically, then returns active recoverable
   * pending approvals for `sessionId` in deterministic request order.
   */
  listPendingForRecovery(sessionId: string, now?: number): DurableApprovalRecord[] {
    return this.database.transaction(() => {
      const effectiveNow = now ?? this.now()
      this.expireStale(effectiveNow)
      const rows = this.database.connection
        .prepare<[string], DurableApprovalRow>(
          `SELECT ${APPROVAL_SELECT_COLUMNS}
           FROM durable_approvals
           WHERE session_id = ? AND status = 'pending'
           ORDER BY requested_at ASC, approval_id ASC`
        )
        .all(sessionId)
      return rows.map(toApprovalRecord)
    })
  }

  /** Only the host's interrupted interactive runs can leave dismissible window approvals. */
  listInterruptedReminders(sessionId: string): DurableApprovalRecord[] {
    const pending = this.listPendingForRecovery(sessionId)
    if (!pending.length) return []
    const interrupted = this.database.connection.prepare(
      "SELECT 1 FROM runs WHERE session_id = ? AND id = ? AND status = 'interrupted'"
    )
    return pending.filter(
      (item) =>
        item.goalId === null &&
        item.runId !== null &&
        Boolean(interrupted.get(sessionId, item.runId))
    )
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
    const rows = this.database.connection
      .prepare<[string], DurableApprovalRow>(
        `SELECT ${APPROVAL_SELECT_COLUMNS}
         FROM durable_approvals
         WHERE session_id = ?
         ORDER BY requested_at ASC, approval_id ASC`
      )
      .all(sessionId)
    return rows.map(toApprovalRecord)
  }

  listByGoal(goalId: string): DurableApprovalRecord[] {
    const rows = this.database.connection
      .prepare<[string], DurableApprovalRow>(
        `SELECT ${APPROVAL_SELECT_COLUMNS}
         FROM durable_approvals
         WHERE goal_id = ?
         ORDER BY requested_at ASC, approval_id ASC`
      )
      .all(goalId)
    return rows.map(toApprovalRecord)
  }
}

export {
  ApprovalRefusalSafetyError,
  DEFAULT_DURABLE_APPROVAL_TTL_MS,
  DurableApprovalDecisionSchema,
  DurableApprovalStateError,
  DurableApprovalStatusSchema,
  DurableApprovalStore,
  computeApprovalArgsSha256,
  computeApprovalIdempotencyKey
}
export type {
  ClaimApprovalErrorCode,
  ClaimDurableApprovalResult,
  DecideApprovalErrorCode,
  DecideDurableApprovalInput,
  DecideDurableApprovalResult,
  DurableApprovalDecision,
  DurableApprovalRecord,
  DurableApprovalStatus,
  DurableApprovalStoreOptions,
  HibernatePendingApprovalInput
}
