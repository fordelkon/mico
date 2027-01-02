import { canonicalJson } from '@main/data/canonical-json'
import type { CasBlobStore, CasJsonValue } from '@main/data/sessions/cas-blobs'
import type { SessionDatabase } from '@main/data/sessions/database'
import * as z from 'zod'
import { sha256Utf8 } from '../../persistence/primitives'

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
  readonly getBlobs?: () => CasBlobStore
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

const APPROVAL_SELECT_COLUMNS = `
  approval_id, session_id, run_id, goal_id, tool_call_id, tool_name,
  args_sha256, args_blob_digest, cwd, reason, workspace_tree_sha,
  mcp_catalog_revision, idempotency_key, owner_id, claim_epoch, status,
  decision_json, witness_digest, requested_at, expires_at, decided_at,
  discharged_at, created_tx, updated_tx
`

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
  return sha256Utf8(canonicalJson([sessionId, runId ?? '', toolCallId]))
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

export type {
  ClaimDurableApprovalResult,
  DecideDurableApprovalInput,
  DecideDurableApprovalResult,
  DurableApprovalRecord,
  DurableApprovalRow,
  DurableApprovalStatus,
  DurableApprovalStoreOptions,
  HibernatePendingApprovalInput
}
export {
  APPROVAL_SELECT_COLUMNS,
  ApprovalRefusalSafetyError,
  CasJsonSchema,
  computeApprovalIdempotencyKey,
  DEFAULT_DURABLE_APPROVAL_TTL_MS,
  DurableApprovalDecisionSchema,
  DurableApprovalStateError,
  normalizeJsonValue,
  toApprovalRecord
}
