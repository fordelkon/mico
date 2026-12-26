import { canonicalJson } from '@main/data/canonical-json'
import { beginTx } from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import { getApprovalRow } from './queries'
import {
  ApprovalRefusalSafetyError,
  type DecideDurableApprovalInput,
  type DecideDurableApprovalResult,
  DurableApprovalDecisionSchema,
  type DurableApprovalRecord,
  type DurableApprovalRow,
  DurableApprovalStateError,
  type DurableApprovalStatus,
  normalizeJsonValue,
  toApprovalRecord
} from './types'

function expireApprovalRowInsideTx(
  database: SessionDatabase,
  row: DurableApprovalRow,
  now: number
): DurableApprovalRecord {
  const db = database.connection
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
  const updated = getApprovalRow(database, row.approval_id)
  return toApprovalRecord(updated ?? row)
}

function decideDurableApproval(
  database: SessionDatabase,
  approvalId: string,
  ownerId: string,
  input: DecideDurableApprovalInput,
  defaultNow: () => number
): DecideDurableApprovalResult {
  return database.transaction(() => {
    const db = database.connection
    const effectiveNow = input.now ?? defaultNow()
    const decision = DurableApprovalDecisionSchema.parse(input.decision)

    const row = getApprovalRow(database, approvalId)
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
      const expired = expireApprovalRowInsideTx(database, row, effectiveNow)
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
        const updated = getApprovalRow(database, approvalId)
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

    const updated = getApprovalRow(database, approvalId)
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
 * `witness_digest`. Strictly enforces `RefusalSafety` and `NoExecuteAfterExpiry`.
 */
function dischargeDurableApproval(
  database: SessionDatabase,
  approvalId: string,
  witnessDigest: string,
  now: number
): DurableApprovalRecord {
  const trimmedWitness = witnessDigest.trim()
  if (trimmedWitness.length === 0) {
    throw new DurableApprovalStateError(
      approvalId,
      'Cannot discharge an approval with an empty witnessDigest.'
    )
  }

  const outcome = database.transaction(
    ():
      | { readonly kind: 'discharged'; readonly record: DurableApprovalRecord }
      | { readonly kind: 'not_found' }
      | {
          readonly kind: 'refused'
          readonly status: DurableApprovalStatus
          readonly message: string
        }
      | { readonly kind: 'invalid_state'; readonly status: DurableApprovalStatus } => {
      const db = database.connection
      const row = getApprovalRow(database, approvalId)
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

      if (row.expires_at <= now) {
        expireApprovalRowInsideTx(database, row, now)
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
        now
      })
      db.prepare(
        `UPDATE durable_approvals
         SET status = 'discharged',
             owner_id = NULL,
             witness_digest = ?,
             discharged_at = ?,
             updated_tx = ?
         WHERE approval_id = ? AND status = 'approved'`
      ).run(trimmedWitness, now, txId, approvalId)

      const updated = getApprovalRow(database, approvalId)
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
  throw new DurableApprovalStateError(approvalId, `Durable approval "${approvalId}" was not found.`)
}

/**
 * Cancels an `'approved'` authorization that did not execute (e.g., delivery failure or
 * post-approval guard block), matching `CancelApproved` in `DurableApprovalExpiry.tla`.
 */
function cancelApprovedDurableApproval(
  database: SessionDatabase,
  approvalId: string,
  reason: string | undefined,
  now: number
): DurableApprovalRecord | null {
  return database.transaction(() => {
    const db = database.connection
    const row = getApprovalRow(database, approvalId)
    if (!row || row.status !== 'approved') return null
    const txId = beginTx(db, {
      sessionId: row.session_id,
      actor: row.owner_id ?? 'system',
      op: 'durable_approval_cancelled',
      now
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
    const updated = getApprovalRow(database, approvalId)
    return updated ? toApprovalRecord(updated) : null
  })
}

export {
  cancelApprovedDurableApproval,
  decideDurableApproval,
  dischargeDurableApproval,
  expireApprovalRowInsideTx
}
