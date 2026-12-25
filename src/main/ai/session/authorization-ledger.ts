import { createHash, randomUUID } from 'node:crypto'

import { canonicalJson } from '@main/data/canonical-json'
import { beginTx } from '@main/data/mvcc'
import { visibleRuns } from '@main/data/sessions/branch-history'
import type { SessionDatabase } from '@main/data/sessions/database'
import type { PermissionResponse } from '@mico/coding-agent/contracts'
import * as z from 'zod'

type PermissionSessionRule = NonNullable<PermissionResponse['sessionRule']>

type AuthorizationLedgerDecision =
  | 'auto_approved'
  | 'user_approved'
  | 'user_modified'
  | 'session_rule_approved'
  | 'user_denied'
  | 'policy_blocked'
  | 'approval_expired'
  | 'approval_cancelled'

type AuthorizationDecisionSource = 'policy' | 'user' | 'classifier'

type AuthorizationLedgerDependencies = {
  database: SessionDatabase
  createId?: () => string
  now?: () => number
}

type RecordAuthorizationDecisionInput = {
  id?: string
  sessionId: string
  runId?: string | null
  stepIndex?: number | null
  approvalId?: string | null
  toolCallId: string
  toolName: string
  argsSha256: string
  decision: AuthorizationLedgerDecision
  reason: string
  intent?: string | null
  sandboxMode?: string | null
  actor?: string
  ruleScope?: PermissionSessionRule | null
  modifiedArgsSha256?: string | null
  feedback?: string | null
  decisionSource?: AuthorizationDecisionSource | null
  rationale?: string | null
  createdAt?: number
}

type AuthorizationDecisionRecord = {
  id: string
  txId: number
  sessionId: string
  runId: string | null
  stepIndex: number | null
  approvalId: string | null
  toolCallId: string
  toolName: string
  argsSha256: string
  decision: AuthorizationLedgerDecision
  reason: string
  intent: string | null
  sandboxMode: string | null
  actor: string
  ruleScope: PermissionSessionRule | null
  modifiedArgsSha256: string | null
  feedback: string | null
  decisionSource: AuthorizationDecisionSource | null
  rationale: string | null
  dischargedAt: number | null
  witnessDigest: string | null
  prevHash: string | null
  entryHash: string
  createdAt: number
}

type AuthorizationChainVerification = {
  valid: boolean
  count: number
  brokenAtId?: string
  reason?: string
}

type SessionTaintRecord = {
  sessionId: string
  privateDataRead: boolean
  untrustedExternalIngested: boolean
  taintedAtTx: number
  updatedAt: number
}

type SessionTaintUpdate = {
  privateDataRead?: boolean
  untrustedExternalIngested?: boolean
  actor?: string
  now?: number
}

type DecisionRow = {
  id: string
  tx_id: number
  session_id: string
  run_id: string | null
  step_index: number | null
  approval_id: string | null
  tool_call_id: string
  tool_name: string
  args_sha256: string
  decision: AuthorizationLedgerDecision
  reason: string
  intent: string | null
  sandbox_mode: string | null
  actor: string
  rule_scope_json: string | null
  modified_args_sha256: string | null
  feedback: string | null
  decision_source: AuthorizationDecisionSource | null
  rationale: string | null
  discharged_at: number | null
  witness_digest: string | null
  prev_hash: string | null
  entry_hash: string
  created_at: number
}

type SessionTaintRow = {
  session_id: string
  private_data_read: number
  untrusted_external_ingested: number
  tainted_at_tx: number
  updated_at: number
}

const AUTHORIZED_LEDGER_DECISIONS = new Set<AuthorizationLedgerDecision>([
  'auto_approved',
  'user_approved',
  'user_modified',
  'session_rule_approved'
])

type DischargeDecisionForToolCallInput = {
  sessionId: string
  runId: string
  toolCallId: string
  witnessDigest: string
  dischargedAt?: number
}

const StoredRuleScopeSchema = z.strictObject({
  scope: z.enum(['bash_prefix', 'file_dir', 'mcp_tool']),
  value: z.string().min(1)
})

function parseStoredRuleScope(jsonText: string | null): PermissionSessionRule | null {
  if (jsonText === null) return null
  try {
    const parsed = StoredRuleScopeSchema.safeParse(JSON.parse(jsonText))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

type DecisionHashPayload = {
  id: string
  txId: number
  sessionId: string
  runId: string | null
  stepIndex: number | null
  approvalId: string | null
  toolCallId: string
  toolName: string
  argsSha256: string
  decision: AuthorizationLedgerDecision
  reason: string
  intent: string | null
  sandboxMode: string | null
  actor: string
  ruleScopeJson: string | null
  modifiedArgsSha256: string | null
  feedback: string | null
  decisionSource: AuthorizationDecisionSource | null
  rationale: string | null
  createdAt: number
}

function computeDecisionEntryHash(prevHash: string | null, payload: DecisionHashPayload): string {
  const basePayload = {
    id: payload.id,
    txId: payload.txId,
    sessionId: payload.sessionId,
    runId: payload.runId,
    stepIndex: payload.stepIndex,
    approvalId: payload.approvalId,
    toolCallId: payload.toolCallId,
    toolName: payload.toolName,
    argsSha256: payload.argsSha256,
    decision: payload.decision,
    reason: payload.reason,
    intent: payload.intent,
    sandboxMode: payload.sandboxMode,
    actor: payload.actor,
    ruleScopeJson: payload.ruleScopeJson,
    modifiedArgsSha256: payload.modifiedArgsSha256,
    feedback: payload.feedback,
    createdAt: payload.createdAt
  }
  // Preserve byte-for-byte hash compatibility for legacy pre-0005 rows where both
  // `decisionSource` and `rationale` are null.
  const canonical =
    payload.decisionSource !== null || payload.rationale !== null
      ? canonicalJson({
          ...basePayload,
          decisionSource: payload.decisionSource,
          rationale: payload.rationale
        })
      : canonicalJson(basePayload)
  return createHash('sha256')
    .update(`${prevHash ?? ''}${canonical}`)
    .digest('hex')
}

function toDecisionRecord(row: DecisionRow): AuthorizationDecisionRecord {
  return {
    id: row.id,
    txId: row.tx_id,
    sessionId: row.session_id,
    runId: row.run_id,
    stepIndex: row.step_index,
    approvalId: row.approval_id,
    toolCallId: row.tool_call_id,
    toolName: row.tool_name,
    argsSha256: row.args_sha256,
    decision: row.decision,
    reason: row.reason,
    intent: row.intent,
    sandboxMode: row.sandbox_mode,
    actor: row.actor,
    ruleScope: parseStoredRuleScope(row.rule_scope_json),
    modifiedArgsSha256: row.modified_args_sha256,
    feedback: row.feedback,
    decisionSource: row.decision_source,
    rationale: row.rationale,
    dischargedAt: row.discharged_at,
    witnessDigest: row.witness_digest,
    prevHash: row.prev_hash,
    entryHash: row.entry_hash,
    createdAt: row.created_at
  }
}

function toTaintRecord(row: SessionTaintRow): SessionTaintRecord {
  return {
    sessionId: row.session_id,
    privateDataRead: row.private_data_read === 1,
    untrustedExternalIngested: row.untrusted_external_ingested === 1,
    taintedAtTx: row.tainted_at_tx,
    updatedAt: row.updated_at
  }
}

/**
 * Tamper-evident, per-session hash-chained authorization decision ledger with
 * witness discharge (`arXiv:2611.19237`) and monotonic persistent session taint
 * tracking for Lethal Trifecta enforcement across restarts.
 */
class AuthorizationLedger {
  readonly #database: SessionDatabase
  readonly #createId: () => string
  readonly #now: () => number

  constructor(dependencies: AuthorizationLedgerDependencies) {
    this.#database = dependencies.database
    this.#createId = dependencies.createId ?? randomUUID
    this.#now = dependencies.now ?? Date.now
  }

  recordDecision(input: RecordAuthorizationDecisionInput): AuthorizationDecisionRecord {
    return this.#database.transaction(() => {
      const db = this.#database.connection
      const id = input.id ?? this.#createId()
      const createdAt = input.createdAt ?? this.#now()
      const actor = input.actor ?? 'runtime'
      const txId = beginTx(db, {
        sessionId: input.sessionId,
        actor,
        op: 'authorization_decision_recorded',
        now: createdAt
      })

      const prev = db
        .prepare<[string], { entry_hash: string }>(
          'SELECT entry_hash FROM authorization_decisions WHERE session_id = ? ORDER BY rowid DESC LIMIT 1'
        )
        .get(input.sessionId)
      const prevHash = prev?.entry_hash ?? null

      const ruleScopeJson = input.ruleScope ? canonicalJson(input.ruleScope) : null
      const runId = input.runId ?? null
      const stepIndex = input.stepIndex ?? null
      const approvalId = input.approvalId ?? null
      const intent = input.intent ?? null
      const sandboxMode = input.sandboxMode ?? null
      const modifiedArgsSha256 = input.modifiedArgsSha256 ?? null
      const feedback = input.feedback ?? null
      const decisionSource = input.decisionSource ?? null
      const rationale = input.rationale ?? null

      const entryHash = computeDecisionEntryHash(prevHash, {
        id,
        txId,
        sessionId: input.sessionId,
        runId,
        stepIndex,
        approvalId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        argsSha256: input.argsSha256,
        decision: input.decision,
        reason: input.reason,
        intent,
        sandboxMode,
        actor,
        ruleScopeJson,
        modifiedArgsSha256,
        feedback,
        decisionSource,
        rationale,
        createdAt
      })

      db.prepare(
        `INSERT INTO authorization_decisions (
           id, tx_id, session_id, run_id, step_index, approval_id,
           tool_call_id, tool_name, args_sha256, decision, reason,
           intent, sandbox_mode, actor, rule_scope_json, modified_args_sha256,
           feedback, decision_source, rationale, discharged_at, witness_digest,
           prev_hash, entry_hash, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`
      ).run(
        id,
        txId,
        input.sessionId,
        runId,
        stepIndex,
        approvalId,
        input.toolCallId,
        input.toolName,
        input.argsSha256,
        input.decision,
        input.reason,
        intent,
        sandboxMode,
        actor,
        ruleScopeJson,
        modifiedArgsSha256,
        feedback,
        decisionSource,
        rationale,
        prevHash,
        entryHash,
        createdAt
      )

      return {
        id,
        txId,
        sessionId: input.sessionId,
        runId,
        stepIndex,
        approvalId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        argsSha256: input.argsSha256,
        decision: input.decision,
        reason: input.reason,
        intent,
        sandboxMode,
        actor,
        ruleScope: input.ruleScope ? { ...input.ruleScope } : null,
        modifiedArgsSha256,
        feedback,
        decisionSource,
        rationale,
        dischargedAt: null,
        witnessDigest: null,
        prevHash,
        entryHash,
        createdAt
      }
    })
  }

  /**
   * Discharges an authorization decision once with the execution witness digest.
   * Rejects conflicting witness replays while staying idempotent for the exact same digest.
   */
  dischargeDecision(
    decisionId: string,
    witnessDigest: string,
    dischargedAt?: number
  ): AuthorizationDecisionRecord | null {
    const trimmedDigest = witnessDigest.trim()
    if (!trimmedDigest) {
      throw new Error('Witness digest must be a non-empty string.')
    }
    return this.#database.transaction(() => {
      const db = this.#database.connection
      const existing = db
        .prepare<[string], DecisionRow>(
          `SELECT id, tx_id, session_id, run_id, step_index, approval_id,
                  tool_call_id, tool_name, args_sha256, decision, reason,
                  intent, sandbox_mode, actor, rule_scope_json, modified_args_sha256,
                  feedback, decision_source, rationale, discharged_at, witness_digest, prev_hash, entry_hash, created_at
           FROM authorization_decisions
           WHERE id = ?`
        )
        .get(decisionId)
      if (!existing) return null

      if (existing.discharged_at !== null) {
        if (existing.witness_digest === trimmedDigest) {
          return toDecisionRecord(existing)
        }
        throw new Error(
          `Authorization decision "${decisionId}" was already discharged with a different witness digest.`
        )
      }

      const timestamp = dischargedAt ?? this.#now()
      db.prepare(
        `UPDATE authorization_decisions
         SET discharged_at = ?, witness_digest = ?
         WHERE id = ? AND discharged_at IS NULL`
      ).run(timestamp, trimmedDigest, decisionId)

      const updated = db
        .prepare<[string], DecisionRow>(
          `SELECT id, tx_id, session_id, run_id, step_index, approval_id,
                  tool_call_id, tool_name, args_sha256, decision, reason,
                  intent, sandbox_mode, actor, rule_scope_json, modified_args_sha256,
                  feedback, decision_source, rationale, discharged_at, witness_digest, prev_hash, entry_hash, created_at
           FROM authorization_decisions
           WHERE id = ?`
        )
        .get(decisionId)
      return updated ? toDecisionRecord(updated) : null
    })
  }

  /**
   * Discharges the latest authorized ledger decision matching `(sessionId, runId, toolCallId)`.
   * Enforces RefusalSafety: refused, blocked, expired, or cancelled decisions never discharge.
   */
  dischargeDecisionForToolCall(
    input: DischargeDecisionForToolCallInput
  ): AuthorizationDecisionRecord | null {
    return this.#database.transaction(() => {
      const latest = this.#database.connection
        .prepare<[string, string, string], { id: string; decision: AuthorizationLedgerDecision }>(
          `SELECT id, decision
           FROM authorization_decisions
           WHERE session_id = ? AND run_id = ? AND tool_call_id = ?
           ORDER BY rowid DESC
           LIMIT 1`
        )
        .get(input.sessionId, input.runId, input.toolCallId)
      if (!latest || !AUTHORIZED_LEDGER_DECISIONS.has(latest.decision)) return null
      return this.dischargeDecision(latest.id, input.witnessDigest, input.dischargedAt)
    })
  }

  verifyChain(sessionId: string): AuthorizationChainVerification {
    const db = this.#database.connection
    const rows = db
      .prepare<[string], DecisionRow>(
        `SELECT id, tx_id, session_id, run_id, step_index, approval_id,
                tool_call_id, tool_name, args_sha256, decision, reason,
                intent, sandbox_mode, actor, rule_scope_json, modified_args_sha256,
                feedback, decision_source, rationale, discharged_at, witness_digest, prev_hash, entry_hash, created_at
         FROM authorization_decisions
         WHERE session_id = ?
         ORDER BY rowid ASC`
      )
      .all(sessionId)

    let expectedPrevHash: string | null = null
    for (const row of rows) {
      if (row.prev_hash !== expectedPrevHash) {
        return {
          valid: false,
          count: rows.length,
          brokenAtId: row.id,
          reason: 'Previous hash linkage mismatch.'
        }
      }
      const expectedEntryHash = computeDecisionEntryHash(row.prev_hash, {
        id: row.id,
        txId: row.tx_id,
        sessionId: row.session_id,
        runId: row.run_id,
        stepIndex: row.step_index,
        approvalId: row.approval_id,
        toolCallId: row.tool_call_id,
        toolName: row.tool_name,
        argsSha256: row.args_sha256,
        decision: row.decision,
        reason: row.reason,
        intent: row.intent,
        sandboxMode: row.sandbox_mode,
        actor: row.actor,
        ruleScopeJson: row.rule_scope_json,
        modifiedArgsSha256: row.modified_args_sha256,
        feedback: row.feedback,
        decisionSource: row.decision_source,
        rationale: row.rationale,
        createdAt: row.created_at
      })
      if (row.entry_hash !== expectedEntryHash) {
        return {
          valid: false,
          count: rows.length,
          brokenAtId: row.id,
          reason: 'Entry hash digest mismatch.'
        }
      }
      expectedPrevHash = row.entry_hash
    }

    return { valid: true, count: rows.length }
  }

  /** Only history on the current path can inform the next permission decision. */
  listVisibleDecisions(sessionId: string) {
    return this.#database.connection
      .prepare<
        [string, string],
        Pick<AuthorizationDecisionRecord, 'toolName' | 'decision' | 'intent' | 'reason'>
      >(
        `SELECT d.tool_name AS toolName, d.decision, d.intent, d.reason
       FROM authorization_decisions d JOIN sessions s ON s.id = d.session_id
       WHERE d.session_id = ? AND (d.run_id IN (${visibleRuns}) OR (d.run_id IS NULL AND s.active_branch_id = 'main'))
       ORDER BY d.tx_id DESC, d.rowid DESC LIMIT 24`
      )
      .all(sessionId, sessionId)
      .reverse()
  }

  recentDecisions(sessionId: string) {
    return this.#database.connection
      .prepare<
        [string],
        Pick<
          AuthorizationDecisionRecord,
          'id' | 'toolName' | 'decision' | 'createdAt' | 'reason' | 'decisionSource' | 'rationale'
        >
      >(
        `SELECT id, tool_name AS toolName, decision, created_at AS createdAt, reason, decision_source AS decisionSource, rationale
       FROM authorization_decisions WHERE session_id = ? ORDER BY tx_id DESC, rowid DESC LIMIT 100`
      )
      .all(sessionId)
  }

  listDecisions(sessionId: string, limit?: number): AuthorizationDecisionRecord[] {
    const db = this.#database.connection
    if (limit !== undefined && Number.isFinite(limit)) {
      const safeLimit = Math.max(1, Math.trunc(limit))
      const rows = db
        .prepare<[string, number], DecisionRow>(
          `SELECT id, tx_id, session_id, run_id, step_index, approval_id,
                  tool_call_id, tool_name, args_sha256, decision, reason,
                  intent, sandbox_mode, actor, rule_scope_json, modified_args_sha256,
                  feedback, decision_source, rationale, discharged_at, witness_digest, prev_hash, entry_hash, created_at
           FROM authorization_decisions
           WHERE session_id = ?
           ORDER BY tx_id ASC, rowid ASC
           LIMIT ?`
        )
        .all(sessionId, safeLimit)
      return rows.map(toDecisionRecord)
    }
    const rows = db
      .prepare<[string], DecisionRow>(
        `SELECT id, tx_id, session_id, run_id, step_index, approval_id,
                tool_call_id, tool_name, args_sha256, decision, reason,
                intent, sandbox_mode, actor, rule_scope_json, modified_args_sha256,
                feedback, decision_source, rationale, discharged_at, witness_digest, prev_hash, entry_hash, created_at
         FROM authorization_decisions
         WHERE session_id = ?
         ORDER BY tx_id ASC, rowid ASC`
      )
      .all(sessionId)
    return rows.map(toDecisionRecord)
  }

  readSessionTaint(sessionId: string): SessionTaintRecord {
    const row = this.#database.connection
      .prepare<[string], SessionTaintRow>(
        `SELECT session_id, private_data_read, untrusted_external_ingested, tainted_at_tx, updated_at
         FROM session_taint
         WHERE session_id = ?`
      )
      .get(sessionId)
    if (!row) {
      return {
        sessionId,
        privateDataRead: false,
        untrustedExternalIngested: false,
        taintedAtTx: 0,
        updatedAt: 0
      }
    }
    return toTaintRecord(row)
  }

  /**
   * Monotonically records Lethal Trifecta session taint flags (`MAX(existing, next)`).
   * Once set, taint flags never clear across turns or process restarts.
   */
  recordSessionTaint(sessionId: string, update: SessionTaintUpdate): SessionTaintRecord {
    const privateBit = update.privateDataRead ? 1 : 0
    const untrustedBit = update.untrustedExternalIngested ? 1 : 0
    return this.#database.transaction(() => {
      const db = this.#database.connection
      const existing = db
        .prepare<[string], SessionTaintRow>(
          `SELECT session_id, private_data_read, untrusted_external_ingested, tainted_at_tx, updated_at
           FROM session_taint
           WHERE session_id = ?`
        )
        .get(sessionId)

      const now = update.now ?? this.#now()
      const nextPrivate = existing ? Math.max(existing.private_data_read, privateBit) : privateBit
      const nextUntrusted = existing
        ? Math.max(existing.untrusted_external_ingested, untrustedBit)
        : untrustedBit
      const newlyTainted =
        !existing ||
        nextPrivate > existing.private_data_read ||
        nextUntrusted > existing.untrusted_external_ingested

      let taintedAtTx = existing?.tainted_at_tx ?? 0
      if (newlyTainted && (nextPrivate === 1 || nextUntrusted === 1)) {
        taintedAtTx = beginTx(db, {
          sessionId,
          actor: update.actor ?? 'runtime',
          op: 'session_taint_recorded',
          now
        })
      }

      db.prepare(
        `INSERT INTO session_taint (
           session_id, private_data_read, untrusted_external_ingested, tainted_at_tx, updated_at
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           private_data_read = MAX(session_taint.private_data_read, excluded.private_data_read),
           untrusted_external_ingested = MAX(session_taint.untrusted_external_ingested, excluded.untrusted_external_ingested),
           tainted_at_tx = CASE
             WHEN MAX(session_taint.private_data_read, excluded.private_data_read) > session_taint.private_data_read
               OR MAX(session_taint.untrusted_external_ingested, excluded.untrusted_external_ingested) > session_taint.untrusted_external_ingested
             THEN excluded.tainted_at_tx
             ELSE session_taint.tainted_at_tx
           END,
           updated_at = MAX(session_taint.updated_at, excluded.updated_at)`
      ).run(sessionId, privateBit, untrustedBit, taintedAtTx, now)

      const persisted = db
        .prepare<[string], SessionTaintRow>(
          `SELECT session_id, private_data_read, untrusted_external_ingested, tainted_at_tx, updated_at
           FROM session_taint
           WHERE session_id = ?`
        )
        .get(sessionId)
      if (!persisted) {
        return {
          sessionId,
          privateDataRead: nextPrivate === 1,
          untrustedExternalIngested: nextUntrusted === 1,
          taintedAtTx,
          updatedAt: now
        }
      }
      return toTaintRecord(persisted)
    })
  }
}

export { AuthorizationLedger }
export type {
  AuthorizationChainVerification,
  AuthorizationDecisionRecord,
  AuthorizationDecisionSource,
  AuthorizationLedgerDecision,
  AuthorizationLedgerDependencies,
  DischargeDecisionForToolCallInput,
  RecordAuthorizationDecisionInput,
  SessionTaintRecord,
  SessionTaintUpdate
}
