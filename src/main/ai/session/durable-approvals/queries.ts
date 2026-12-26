import { CasBlobStore, type CasJsonValue } from '@main/data/cas-blob-store'
import type { SessionDatabase } from '@main/data/sessions/database'
import {
  APPROVAL_SELECT_COLUMNS,
  CasJsonSchema,
  type DurableApprovalRecord,
  type DurableApprovalRow,
  DurableApprovalStateError,
  sha256Hex,
  toApprovalRecord
} from './types'

function getApprovalRow(
  database: SessionDatabase,
  approvalId: string
): DurableApprovalRow | undefined {
  return database.connection
    .prepare<[string], DurableApprovalRow>(
      `SELECT ${APPROVAL_SELECT_COLUMNS} FROM durable_approvals WHERE approval_id = ?`
    )
    .get(approvalId)
}

function readApprovalArgs(database: SessionDatabase, approvalId: string): CasJsonValue | undefined {
  const row = getApprovalRow(database, approvalId)
  if (!row || row.args_blob_digest === null) return undefined
  const blobs = new CasBlobStore(database.connection)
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

function findApprovedApprovalForToolCall(
  database: SessionDatabase,
  sessionId: string,
  runId: string | null,
  toolCallId: string
): DurableApprovalRecord | null {
  const row =
    runId !== null
      ? database.connection
          .prepare<[string, string, string], DurableApprovalRow>(
            `SELECT ${APPROVAL_SELECT_COLUMNS}
             FROM durable_approvals
             WHERE session_id = ? AND run_id = ? AND tool_call_id = ? AND status = 'approved'
             ORDER BY requested_at DESC, rowid DESC
             LIMIT 1`
          )
          .get(sessionId, runId, toolCallId)
      : database.connection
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

function listPendingApprovalsForSession(
  database: SessionDatabase,
  sessionId: string
): DurableApprovalRecord[] {
  const rows = database.connection
    .prepare<[string], DurableApprovalRow>(
      `SELECT ${APPROVAL_SELECT_COLUMNS}
       FROM durable_approvals
       WHERE session_id = ? AND status = 'pending'
       ORDER BY requested_at ASC, approval_id ASC`
    )
    .all(sessionId)
  return rows.map(toApprovalRecord)
}

function filterInterruptedApprovalReminders(
  database: SessionDatabase,
  sessionId: string,
  pending: readonly DurableApprovalRecord[]
): DurableApprovalRecord[] {
  if (!pending.length) return []
  const interrupted = database.connection.prepare(
    "SELECT 1 FROM runs WHERE session_id = ? AND id = ? AND status = 'interrupted'"
  )
  return pending.filter(
    (item) =>
      item.goalId === null && item.runId !== null && Boolean(interrupted.get(sessionId, item.runId))
  )
}

function listApprovalsBySession(
  database: SessionDatabase,
  sessionId: string
): DurableApprovalRecord[] {
  const rows = database.connection
    .prepare<[string], DurableApprovalRow>(
      `SELECT ${APPROVAL_SELECT_COLUMNS}
       FROM durable_approvals
       WHERE session_id = ?
       ORDER BY requested_at ASC, approval_id ASC`
    )
    .all(sessionId)
  return rows.map(toApprovalRecord)
}

function listApprovalsByGoal(database: SessionDatabase, goalId: string): DurableApprovalRecord[] {
  const rows = database.connection
    .prepare<[string], DurableApprovalRow>(
      `SELECT ${APPROVAL_SELECT_COLUMNS}
       FROM durable_approvals
       WHERE goal_id = ?
       ORDER BY requested_at ASC, approval_id ASC`
    )
    .all(goalId)
  return rows.map(toApprovalRecord)
}

export {
  filterInterruptedApprovalReminders,
  findApprovedApprovalForToolCall,
  getApprovalRow,
  listApprovalsByGoal,
  listApprovalsBySession,
  listPendingApprovalsForSession,
  readApprovalArgs
}
