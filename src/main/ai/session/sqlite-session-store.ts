import { createHash } from 'node:crypto'
import { visibleNodes } from '@main/data/sessions/branch-history'
import { redactSecrets } from '@mico/coding-agent'
import type { MemorySource } from '@shared/ipc/schemas/memory'

import type { ChatProviderMessage, ChatProviderToolResultPart } from '@mico/ai-providers'
import type { ToolRecoveryRequest, ToolRecoveryState } from '@shared/ipc/schemas/tool-recovery'
import { manageToolRecovery } from './tool-recovery'
import type {
  ChatMessage,
  ContextProjectionArtifactPreview,
  ContextProjectionArtifactRequest,
  ContextProjectionDetailRequest,
  ContextProjectionSnapshot,
  ExecutionProfileSnapshot,
  PersistedSession,
  SessionSummary,
  SteeringReceipt
} from '@mico/coding-agent/contracts'
import { SessionDatabase } from '@main/data/sessions/database'
import {
  beginTx,
  SessionLeaseManager,
  type SessionLeaseKind,
  type SessionLeaseRecord
} from '@main/data/mvcc'
import type { ObservationBackingStore } from '@main/data/cas-blob-store'
import {
  FOLLOW_UP_PREFIX,
  type FollowUp,
  type FollowUpRequest
} from '@shared/ipc/schemas/follow-ups'
import * as z from 'zod'
import { SessionFollowUps } from './follow-ups'
import {
  getSessionContextProjections,
  getStepContextProjectionDetail,
  prepareStepContextProjection,
  readArtifactPreview,
  recordStepContextProjection
} from './context-projections'
import {
  getSessionCacheDiagnostics,
  getSessionDiagnostics,
  type SessionTokenCacheSummary
} from './diagnostics'
import type { SessionContextProjections } from '@shared/ipc/schemas/context-projection'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import type { SessionPlanState } from '@shared/ipc/schemas/plan-state'
import { getSessionPlanState } from './plan-state'
import type { TaskProgress } from '@mico/coding-agent'
import type { ToolExecutionTrace } from '@mico/agent-core'
import type {
  SessionAuthorizationAuditRecord,
  SessionStore,
  SessionTaskGraphPort,
  StoredSessionTaint,
  StoredSessionTaintUpdate,
  PendingTurnContext,
  TurnRunHandle as AgentTurnHandle
} from '@mico/coding-agent'
import {
  AuthorizationLedger,
  type AuthorizationDecisionSource,
  type AuthorizationLedgerDecision
} from './authorization-ledger'
import { AuxiliaryUsageStore } from './auxiliary-usage'
import { DurableApprovalStore } from './durable-approvals'
import { GoalRunner } from './goal-runner'
import { RetainedUserIntentStore } from './retained-intents'
import { SessionTaskGraphStore } from './task-graph'
import {
  type CompactionNotice,
  CompactionNoticeSchema,
  ContextCheckpointSchema
} from './journal/checkpoints'
import { canonicalJson } from '@main/data/canonical-json'
import { type ProviderUserMessage, parseTurnContext, SessionEventLog } from './journal/event-log'
import { getSessionReplay } from './journal/replay'
import {
  type ReconciledToolExecution,
  type ReconcileToolExecutionInput,
  SessionToolJournal
} from './journal/tool-journal'
import { SessionSteering } from './journal/steering'
import { type AgentStep, sanitizeAgentStep } from './journal/transcript'

import {
  type RetryTurnInput,
  type RunOutcome,
  SessionRuns,
  type StartedRun,
  type StartTurnInput
} from './runs'

const DEFAULT_COMPACTION_LEASE_TTL_MS = 5 * 60_000

const RetainedHandlesSchema = z.array(z.string())

const NON_EXECUTED_ERROR_KINDS = new Set([
  'denied',
  'blocked',
  'validation',
  'not_found',
  'aborted'
])

const CLASSIFIER_REASON_PREFIX = 'classifier:'

const USER_AUTHORIZATION_DECISIONS = new Set<AuthorizationLedgerDecision>([
  'user_approved',
  'user_denied',
  'user_modified'
])

function extractVerbatimUserMessageText(message: ChatMessage): string | null {
  if (message.role !== 'user') return null
  const textParts: string[] = []
  for (const part of message.parts) {
    if (part.type === 'text' && part.text.trim().length > 0) {
      textParts.push(part.text)
    }
  }
  if (textParts.length === 0) return null
  return textParts.join('\n')
}

type AuthorizationAttribution = {
  readonly actor: string
  readonly decisionSource: AuthorizationDecisionSource
  readonly rationale: string | null
}

function resolveAuthorizationAttribution(input: {
  readonly decision: AuthorizationLedgerDecision
  readonly reason: string
}): AuthorizationAttribution {
  if (input.reason.startsWith(CLASSIFIER_REASON_PREFIX)) {
    const rationale = input.reason.slice(CLASSIFIER_REASON_PREFIX.length).trim() || null
    return {
      actor: 'classifier',
      decisionSource: 'classifier',
      rationale
    }
  }
  if (USER_AUTHORIZATION_DECISIONS.has(input.decision)) {
    return {
      actor: 'user',
      decisionSource: 'user',
      rationale: null
    }
  }
  return {
    actor:
      input.decision === 'auto_approved' || input.decision === 'policy_blocked' ? 'policy' : 'user',
    decisionSource: 'policy',
    rationale: null
  }
}

function computeExecutionWitnessDigest(
  runId: string,
  execution: {
    readonly index: number
    readonly result: ChatProviderToolResultPart
    readonly trace: ToolExecutionTrace
  }
): string {
  const outputSha256 = createHash('sha256').update(execution.result.output, 'utf8').digest('hex')
  return createHash('sha256')
    .update(
      canonicalJson({
        runId,
        stepIndex: execution.index,
        toolCallId: execution.result.toolCallId,
        toolName: execution.result.toolName,
        isError: execution.result.isError,
        errorKind: execution.trace.errorKind ?? null,
        outputSha256,
        startedAt: execution.trace.startedAt,
        finishedAt: execution.trace.finishedAt
      }),
      'utf8'
    )
    .digest('hex')
}

interface TurnRunHandle extends AgentTurnHandle {
  runId: string
  steering: NonNullable<AgentTurnHandle['steering']>
  recordTrace(this: void, trace: ToolExecutionTrace): void
}

type SqliteSessionStoreDependencies = {
  assertSessionIdle?: (sessionId: string) => void
  onSessionDeleted?: (sessionId: string) => void
  createId?: () => string
  database: SessionDatabase
  now?: () => number
  ownerId?: string
  compactionLeaseTtlMs?: number
}

type BranchSessionOptions = {
  parentBranchId?: string
  name?: string
  activate?: boolean
  actor?: string
}

type SessionBranchRecord = {
  id: string
  sessionId: string
  parentBranchId: string | null
  forkNodeId: string | null
  headNodeId: string | null
  name: string
  createdTx: number
  createdAt: number
}

type SessionConstraintStatus = 'active' | 'superseded' | 'revoked'

type RecordSessionConstraintInput = {
  sessionId: string
  branchId?: string
  kind?: string
  scope?: string
  content: string
  sourceRunId?: string | null
  sourceNodeId?: string | null
  priority?: number
  actor?: string
}

type ReplaceSessionConstraintInput = {
  kind?: string
  scope?: string
  content: string
  sourceRunId?: string | null
  sourceNodeId?: string | null
  priority?: number
  actor?: string
}

type ListSessionConstraintsOptions = {
  branchId?: string
  includeInactive?: boolean
}

type SessionConstraintRecord = {
  id: string
  sessionId: string
  branchId: string
  kind: string
  scope: string
  content: string
  sourceRunId: string | null
  sourceNodeId: string | null
  priority: number
  status: SessionConstraintStatus
  supersededBy: string | null
  createdTx: number
  updatedTx: number
  createdAt: number
  updatedAt: number
}

type ContextFoldStatus = 'active' | 'superseded' | 'reverted'

type RecordContextFoldInput = {
  sessionId: string
  branchId?: string
  runId?: string | null
  startSequence: number
  endSequence: number
  summary: string
  retainedHandles?: readonly string[]
  estimatedSavedTokens?: number
  actor?: string
}

type ListContextFoldsOptions = {
  branchId?: string
  includeInactive?: boolean
}

type ContextFoldRecord = {
  id: string
  sessionId: string
  branchId: string
  runId: string | null
  startSequence: number
  endSequence: number
  summary: string
  summaryBlobDigest: string | null
  retainedHandles: string[]
  estimatedSavedTokens: number
  status: ContextFoldStatus
  createdTx: number
  updatedTx: number
  createdAt: number
}

type SessionBranchRow = {
  id: string
  session_id: string
  parent_branch_id: string | null
  fork_node_id: string | null
  head_node_id: string | null
  name: string
  created_tx: number
  created_at: number
}

type SessionConstraintRow = {
  id: string
  session_id: string
  branch_id: string
  kind: string
  scope: string
  content: string
  source_run_id: string | null
  source_node_id: string | null
  priority: number
  status: SessionConstraintStatus
  superseded_by: string | null
  created_tx: number
  updated_tx: number
  created_at: number
  updated_at: number
}

type ContextFoldRow = {
  id: string
  session_id: string
  branch_id: string
  run_id: string | null
  start_sequence: number
  end_sequence: number
  summary: string
  summary_blob_digest: string | null
  retained_handles_json: string
  estimated_saved_tokens: number
  status: ContextFoldStatus
  created_tx: number
  updated_tx: number
  created_at: number
}

function toBranchRecord(row: SessionBranchRow): SessionBranchRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    parentBranchId: row.parent_branch_id,
    forkNodeId: row.fork_node_id,
    headNodeId: row.head_node_id,
    name: row.name,
    createdTx: row.created_tx,
    createdAt: row.created_at
  }
}

function toConstraintRecord(row: SessionConstraintRow): SessionConstraintRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    branchId: row.branch_id,
    kind: row.kind,
    scope: row.scope,
    content: row.content,
    sourceRunId: row.source_run_id,
    sourceNodeId: row.source_node_id,
    priority: row.priority,
    status: row.status,
    supersededBy: row.superseded_by,
    createdTx: row.created_tx,
    updatedTx: row.updated_tx,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function toContextFoldRecord(row: ContextFoldRow): ContextFoldRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    branchId: row.branch_id,
    runId: row.run_id,
    startSequence: row.start_sequence,
    endSequence: row.end_sequence,
    summary: row.summary,
    summaryBlobDigest: row.summary_blob_digest,
    retainedHandles: RetainedHandlesSchema.parse(JSON.parse(row.retained_handles_json)),
    estimatedSavedTokens: row.estimated_saved_tokens,
    status: row.status,
    createdTx: row.created_tx,
    updatedTx: row.updated_tx,
    createdAt: row.created_at
  }
}

class SqliteSessionStore implements SessionStore {
  readonly authorizationLedger: AuthorizationLedger
  readonly auxiliaryUsage: AuxiliaryUsageStore
  readonly taskGraph: SessionTaskGraphStore
  readonly durableApprovals: DurableApprovalStore
  readonly goalRunner: GoalRunner
  readonly #retainedIntents: RetainedUserIntentStore
  private readonly dependencies: {
    database: SessionDatabase
    createId: () => string
    now: () => number
    ownerId: string
  }
  private readonly compactionLeaseTtlMs: number
  private readonly assertSessionIdle?: (sessionId: string) => void
  private readonly onSessionDeleted?: (sessionId: string) => void
  private readonly eventLog: SessionEventLog
  private readonly journal: SessionToolJournal
  private readonly followUps: SessionFollowUps
  private readonly steering: SessionSteering
  private readonly runs: SessionRuns
  /**
   * Local fencing-epoch tokens for compaction leases acquired by this store instance.
   * Authoritative lock state lives durably in `session_leases` so concurrent instances,
   * restarts, and TTL takeovers fence stale writers cleanly.
   */
  private readonly compactionLeaseEpochs = new Map<string, number>()

  constructor({
    database,
    createId = () => crypto.randomUUID(),
    now = () => Date.now(),
    ownerId = `session-store-${process.pid}-${crypto.randomUUID()}`,
    compactionLeaseTtlMs = DEFAULT_COMPACTION_LEASE_TTL_MS,
    assertSessionIdle,
    onSessionDeleted
  }: SqliteSessionStoreDependencies) {
    this.dependencies = { database, createId, now, ownerId }
    this.compactionLeaseTtlMs = compactionLeaseTtlMs
    this.assertSessionIdle = assertSessionIdle
    this.onSessionDeleted = onSessionDeleted
    this.authorizationLedger = new AuthorizationLedger({ database, createId, now })
    this.auxiliaryUsage = new AuxiliaryUsageStore(database, { now })
    this.taskGraph = new SessionTaskGraphStore({ database, now })
    this.durableApprovals = new DurableApprovalStore({ database, createId, now })
    this.goalRunner = new GoalRunner({ database, createId, now })
    this.#retainedIntents = new RetainedUserIntentStore({ database, createId, now })
    this.eventLog = new SessionEventLog(this.dependencies)
    this.journal = new SessionToolJournal(database, this.eventLog)
    this.followUps = new SessionFollowUps(database, this.eventLog)
    this.steering = new SessionSteering(database, this.eventLog)
    this.runs = new SessionRuns(
      this.dependencies,
      this.eventLog,
      this.journal,
      this.followUps,
      this.steering
    )
  }

  get retainedIntents(): RetainedUserIntentStore {
    return this.#retainedIntents
  }

  private get leases(): SessionLeaseManager {
    return new SessionLeaseManager(this.dependencies.database.connection)
  }

  createSession({
    title,
    defaultProfile,
    projectId = null,
    cwd = null
  }: {
    title: string
    defaultProfile: ExecutionProfileSnapshot | null
    projectId?: string | null
    cwd?: string | null
  }): SessionSummary {
    if ((projectId === null) !== (cwd === null))
      throw new Error('Project sessions require a current working directory.')
    const id = this.dependencies.createId()
    const now = this.dependencies.now()
    this.dependencies.database.transaction(() => {
      const db = this.dependencies.database.connection
      const txId = beginTx(db, {
        sessionId: id,
        actor: this.dependencies.ownerId,
        op: 'create_session',
        now
      })
      db.prepare(
        `INSERT INTO sessions (
           id, title, project_id, cwd, default_execution_profile_json,
           active_branch_id, head_tx_id, created_at, updated_at, last_activity_at
         ) VALUES (?, ?, ?, ?, ?, 'main', ?, ?, ?, ?)`
      ).run(
        id,
        title,
        projectId,
        cwd,
        defaultProfile ? canonicalJson(defaultProfile) : null,
        txId,
        now,
        now,
        now
      )
      db.prepare(
        `INSERT INTO session_branches (
           id, session_id, parent_branch_id, fork_node_id, head_node_id, name, created_tx, created_at
         ) VALUES ('main', ?, NULL, NULL, NULL, 'main', ?, ?)`
      ).run(id, txId, now)
      this.eventLog.recordAudit({
        txId,
        sessionId: id,
        branchId: 'main',
        actor: this.dependencies.ownerId,
        action: 'session_created',
        targetKind: 'session',
        targetId: id,
        now
      })
    })
    return {
      id,
      title,
      projectId,
      cwd,
      defaultProfile,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now
    }
  }

  listSessions(): SessionSummary[] {
    return this.dependencies.database.connection
      .prepare('SELECT * FROM sessions ORDER BY last_activity_at DESC')
      .all()
      .map((row) => {
        // SAFETY: rows are produced by the schema-controlled sessions table.
        return toSessionSummary(row as SessionRow)
      })
  }

  updateFollowUps(input: FollowUpRequest): FollowUp[] {
    this.findSession(input.sessionId)
    return this.followUps.update(input)
  }

  listSteering(sessionId: string): SteeringReceipt[] {
    this.findSession(sessionId)
    return this.steering.list(sessionId)
  }

  getSessionDiagnostics(sessionId: string): SessionDiagnostics {
    this.findSession(sessionId)
    return getSessionDiagnostics(this.dependencies.database, sessionId)
  }

  getSessionCacheDiagnostics(sessionId: string): SessionTokenCacheSummary {
    this.findSession(sessionId)
    return getSessionCacheDiagnostics(this.dependencies.database, sessionId)
  }

  getSessionContextProjections(sessionId: string): SessionContextProjections {
    this.findSession(sessionId)
    return getSessionContextProjections(this.dependencies.database, sessionId)
  }

  toolRecovery(request: ToolRecoveryRequest): ToolRecoveryState {
    return manageToolRecovery(this.dependencies.database, this, request)
  }

  activeBranchId(sessionId: string): string {
    return this.findSession(sessionId).active_branch_id
  }

  /** Resolve a host-owned anchor without disclosing attachments, tools or assistant output. */
  getMemorySource(
    anchor: { sessionId: string; sourceEventSeq: number; sourceQuote?: string },
    projectId: string | null
  ): MemorySource | null {
    const { sessionId, sourceEventSeq, sourceQuote } = anchor
    const row = this.dependencies.database.connection
      .prepare<
        [string, number, string | null, string],
        { sessionTitle: string; turnId: string; turnOrdinal: number; recordedAt: number }
      >(`SELECT s.title AS sessionTitle, t.id AS turnId, t.ordinal AS turnOrdinal, n.created_at AS recordedAt
        FROM session_nodes n JOIN sessions s ON s.id = n.session_id
        JOIN turns t ON t.session_id = s.id AND t.id = n.turn_id
        WHERE n.session_id = ? AND n.session_sequence = ? AND s.project_id IS ?
          AND n.kind = 'user_message_recorded' AND n.payload_digest = t.user_message_digest
          AND n.id IN (${visibleNodes})`)
      .get(sessionId, sourceEventSeq, projectId, sessionId)
    if (!row) return null
    const message = this.eventLog.getTurnUserMessage(row.turnId)
    if (message.role !== 'user') return null
    const original = message.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
    if (!original.trim()) return null
    // Redact before slicing so neither edge can expose part of a credential.
    const safe = redactSecrets(original).text
    const index = sourceQuote && original.includes(sourceQuote) ? safe.indexOf(sourceQuote) : -1
    let start = Math.max(0, Math.min(index - 120, safe.length - 640))
    if (start > 0 && /[\uDC00-\uDFFF]/.test(safe.charAt(start))) start++
    const excerpt = safe.slice(start, start + 640).replace(/[\uD800-\uDBFF]$/, '')
    return {
      sessionTitle: redactSecrets(row.sessionTitle)
        .text.slice(0, 256)
        .replace(/[\uD800-\uDBFF]$/, ''),
      turnOrdinal: row.turnOrdinal,
      recordedAt: row.recordedAt,
      excerpt,
      quoteMatched: index >= 0,
      truncated: excerpt.length < safe.length
    }
  }

  getSessionPlanState(sessionId: string): SessionPlanState {
    const session = this.findSession(sessionId)
    return getSessionPlanState(
      {
        taskGraph: this.taskGraph,
        readTaskProgress: (id) => this.readTaskProgress(id),
        listConstraints: (id, options) => this.listConstraints(id, options),
        listContextFolds: (id, options) => this.listContextFolds(id, options),
        readSessionTaint: (id) => this.readSessionTaint(id)
      },
      sessionId,
      session.active_branch_id
    )
  }

  getStepContextProjectionDetail(
    input: ContextProjectionDetailRequest
  ): ContextProjectionSnapshot | null {
    this.findSession(input.sessionId)
    return getStepContextProjectionDetail(
      this.dependencies.database,
      this.eventLog.blobs,
      input.sessionId,
      input.runId,
      input.stepIndex
    )
  }

  readArtifactPreview(
    input: ContextProjectionArtifactRequest
  ): ContextProjectionArtifactPreview | null {
    this.findSession(input.sessionId)
    return readArtifactPreview(this.eventLog.artifacts, input.sessionId, input.handle)
  }

  getObservationBackingStore(sessionId: string): ObservationBackingStore {
    this.findSession(sessionId)
    return this.eventLog.artifacts.createObservationBackingStore(sessionId)
  }

  readSessionTaint(sessionId: string): StoredSessionTaint | null {
    this.findSession(sessionId)
    const taint = this.authorizationLedger.readSessionTaint(sessionId)
    return {
      privateDataRead: taint.privateDataRead,
      untrustedExternalIngested: taint.untrustedExternalIngested
    }
  }

  recordSessionTaint(sessionId: string, update: StoredSessionTaintUpdate): void {
    this.findSession(sessionId)
    this.authorizationLedger.recordSessionTaint(sessionId, {
      ...update,
      actor: this.dependencies.ownerId
    })
  }

  recordAuthorizationDecision(
    input: SessionAuthorizationAuditRecord & {
      readonly sessionId: string
      readonly runId?: string | null
    }
  ): void {
    this.findSession(input.sessionId)
    const { actor, decisionSource, rationale } = resolveAuthorizationAttribution({
      decision: input.decision,
      reason: input.reason
    })
    this.authorizationLedger.recordDecision({
      sessionId: input.sessionId,
      runId: input.runId ?? null,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      argsSha256: input.argsSha256,
      decision: input.decision,
      reason: input.reason,
      intent: input.intent ?? null,
      sandboxMode: input.sandboxMode ?? null,
      actor,
      ruleScope: input.ruleScope ?? null,
      modifiedArgsSha256: input.modifiedArgsSha256 ?? null,
      feedback: input.feedback ?? null,
      decisionSource,
      rationale
    })
  }

  getTaskGraphStore(sessionId: string): SessionTaskGraphPort {
    const session = this.findSession(sessionId)
    return this.taskGraph.bind(sessionId, session.active_branch_id, {
      actor: this.dependencies.ownerId
    })
  }

  hasUnsettledToolOutcomes(sessionId: string): boolean {
    this.findSession(sessionId)
    const row = this.dependencies.database.connection
      .prepare<[string], { found: number }>(
        `SELECT 1 AS found
         FROM tool_ledger
         WHERE session_id = ?
           AND state IN ('accepted', 'started', 'unknown_pending_reconcile')
         LIMIT 1`
      )
      .get(sessionId)
    return row !== undefined
  }

  getActiveLease(sessionId: string, leaseKind: SessionLeaseKind): SessionLeaseRecord | null {
    this.findSession(sessionId)
    return this.leases.getActive(sessionId, leaseKind, this.dependencies.now())
  }

  renewCompactionLease(sessionId: string): SessionLeaseRecord | null {
    this.findSession(sessionId)
    const leaseEpoch = this.compactionLeaseEpochs.get(sessionId)
    if (leaseEpoch === undefined) return null
    return this.leases.renew({
      sessionId,
      leaseKind: 'compaction',
      ownerId: this.dependencies.ownerId,
      leaseEpoch,
      ttlMs: this.compactionLeaseTtlMs,
      now: this.dependencies.now()
    })
  }

  reconcileToolExecution(input: ReconcileToolExecutionInput): ReconciledToolExecution {
    return this.dependencies.database.transaction(() => {
      this.findSession(input.sessionId)
      this.runs.assertIdle(input.sessionId)
      return this.journal.reconcile(input)
    })
  }

  branchSession(
    sessionId: string,
    targetNodeId: string,
    options: BranchSessionOptions = {}
  ): SessionBranchRecord {
    return this.dependencies.database.transaction(() => {
      this.findSession(sessionId)
      const activate = options.activate ?? true
      if (activate) this.runs.assertIdle(sessionId)
      const db = this.dependencies.database.connection
      // SAFETY: fixed SELECT maps to schema-controlled session_nodes columns.
      const targetNode = db
        .prepare('SELECT id, branch_id FROM session_nodes WHERE session_id = ? AND id = ?')
        .get(sessionId, targetNodeId) as { id: string; branch_id: string } | undefined
      if (!targetNode) throw new Error('Target node does not exist in this session.')
      // A new branch may still point to an ancestor's node until its first turn.
      const parentBranchId = options.parentBranchId ?? targetNode.branch_id
      if (
        options.parentBranchId &&
        !this.listBranches(sessionId).some(
          (branch) => branch.id === parentBranchId && branch.headNodeId === targetNode.id
        )
      ) {
        throw new Error('The branch changed. Refresh the conversation and try again.')
      }

      const now = this.dependencies.now()
      const actor = options.actor ?? this.dependencies.ownerId
      const branchId = this.dependencies.createId()
      const branchName = options.name?.trim() || `branch-${branchId.slice(0, 8)}`
      const txId = beginTx(db, {
        sessionId,
        actor,
        op: 'branch_session',
        now
      })

      db.prepare(
        `INSERT INTO session_branches (
           id, session_id, parent_branch_id, fork_node_id, head_node_id, name, created_tx, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        branchId,
        sessionId,
        parentBranchId,
        targetNode.id,
        targetNode.id,
        branchName,
        txId,
        now
      )

      // Inherit active quarantined non-FIFO constraints onto the forked branch independently.
      // SAFETY: fixed SELECT maps to schema-controlled session_constraints columns.
      const inheritedConstraints = db
        .prepare(
          `SELECT kind, scope, content, source_run_id, source_node_id, priority
           FROM session_constraints
           WHERE session_id = ? AND branch_id = ? AND status = 'active'
           ORDER BY priority DESC, created_at ASC`
        )
        .all(sessionId, parentBranchId) as Array<{
        kind: string
        scope: string
        content: string
        source_run_id: string | null
        source_node_id: string | null
        priority: number
      }>
      const copyConstraint = db.prepare(
        `INSERT INTO session_constraints (
           id, session_id, branch_id, kind, scope, content,
           source_run_id, source_node_id, priority, status, superseded_by,
           created_tx, updated_tx, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?)`
      )
      for (const item of inheritedConstraints) {
        copyConstraint.run(
          this.dependencies.createId(),
          sessionId,
          branchId,
          item.kind,
          item.scope,
          item.content,
          item.source_run_id,
          item.source_node_id,
          item.priority,
          txId,
          txId,
          now,
          now
        )
      }

      // Inherit the structured Task DAG independently onto the forked branch.
      db.prepare(
        `INSERT INTO working_task_nodes (
           session_id, branch_id, node_id, graph_revision, title, status,
           scope_files_json, acceptance_check, evidence_receipt_id,
           attempt_count, notes, created_tx, updated_tx, created_at, updated_at
         )
         SELECT session_id, ?, node_id, graph_revision, title, status,
                scope_files_json, acceptance_check, evidence_receipt_id,
                attempt_count, notes, ?, ?, ?, ?
         FROM working_task_nodes
         WHERE session_id = ? AND branch_id = ?`
      ).run(branchId, txId, txId, now, now, sessionId, parentBranchId)
      db.prepare(
        `INSERT INTO working_task_edges (
           session_id, branch_id, node_id, depends_on_node_id
         )
         SELECT session_id, ?, node_id, depends_on_node_id
         FROM working_task_edges
         WHERE session_id = ? AND branch_id = ?`
      ).run(branchId, sessionId, parentBranchId)

      if (activate) {
        db.prepare(
          'UPDATE sessions SET active_branch_id = ?, head_tx_id = ?, updated_at = ? WHERE id = ?'
        ).run(branchId, txId, now, sessionId)
      } else {
        db.prepare('UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?').run(
          txId,
          now,
          sessionId
        )
      }

      this.eventLog.recordAudit({
        txId,
        sessionId,
        branchId,
        actor,
        action: 'branch_created',
        targetKind: 'session_node',
        targetId: targetNode.id,
        details: { parentBranchId, name: branchName, activated: activate },
        now
      })

      return {
        id: branchId,
        sessionId,
        parentBranchId,
        forkNodeId: targetNode.id,
        headNodeId: targetNode.id,
        name: branchName,
        createdTx: txId,
        createdAt: now
      }
    })
  }

  listBranches(sessionId: string): SessionBranchRecord[] {
    this.findSession(sessionId)
    // SAFETY: fixed SELECT maps to schema-controlled session_branches columns.
    const rows = this.dependencies.database.connection
      .prepare(
        `SELECT id, session_id, parent_branch_id, fork_node_id, head_node_id, name, created_tx, created_at
         FROM session_branches
         WHERE session_id = ?
         ORDER BY created_at ASC, id ASC`
      )
      .all(sessionId) as SessionBranchRow[]
    return rows.map(toBranchRecord)
  }

  switchBranch(sessionId: string, branchId: string): SessionBranchRecord {
    return this.dependencies.database.transaction(() => {
      this.findSession(sessionId)
      this.runs.assertIdle(sessionId)
      const db = this.dependencies.database.connection
      // SAFETY: fixed SELECT maps to schema-controlled session_branches columns.
      const branch = db
        .prepare(
          `SELECT id, session_id, parent_branch_id, fork_node_id, head_node_id, name, created_tx, created_at
           FROM session_branches
           WHERE session_id = ? AND id = ?`
        )
        .get(sessionId, branchId) as SessionBranchRow | undefined
      if (!branch) throw new Error('Branch does not exist in this session.')
      const now = this.dependencies.now()
      const txId = beginTx(db, {
        sessionId,
        actor: this.dependencies.ownerId,
        op: 'switch_branch',
        now
      })
      db.prepare(
        'UPDATE sessions SET active_branch_id = ?, head_tx_id = ?, updated_at = ? WHERE id = ?'
      ).run(branchId, txId, now, sessionId)
      return toBranchRecord(branch)
    })
  }

  recordConstraint(input: RecordSessionConstraintInput): SessionConstraintRecord {
    const content = input.content.trim()
    if (!content) throw new Error('Constraint content cannot be empty.')
    return this.dependencies.database.transaction(() => {
      const session = this.findSession(input.sessionId)
      const branchId = input.branchId ?? session.active_branch_id
      const id = this.dependencies.createId()
      const now = this.dependencies.now()
      const actor = input.actor ?? this.dependencies.ownerId
      const db = this.dependencies.database.connection
      const txId = beginTx(db, {
        sessionId: input.sessionId,
        actor,
        op: 'record_constraint',
        now
      })
      const kind = input.kind ?? 'user_constraint'
      const scope = input.scope ?? 'session'
      const priority = input.priority ?? 100
      db.prepare(
        `INSERT INTO session_constraints (
           id, session_id, branch_id, kind, scope, content,
           source_run_id, source_node_id, priority, status, superseded_by,
           created_tx, updated_tx, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?)`
      ).run(
        id,
        input.sessionId,
        branchId,
        kind,
        scope,
        content,
        input.sourceRunId ?? null,
        input.sourceNodeId ?? null,
        priority,
        txId,
        txId,
        now,
        now
      )
      db.prepare('UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?').run(
        txId,
        now,
        input.sessionId
      )
      this.eventLog.recordAudit({
        txId,
        sessionId: input.sessionId,
        branchId,
        runId: input.sourceRunId ?? null,
        actor,
        action: 'constraint_recorded',
        targetKind: 'session_constraint',
        targetId: id,
        details: { kind, scope, priority },
        now
      })
      return {
        id,
        sessionId: input.sessionId,
        branchId,
        kind,
        scope,
        content,
        sourceRunId: input.sourceRunId ?? null,
        sourceNodeId: input.sourceNodeId ?? null,
        priority,
        status: 'active',
        supersededBy: null,
        createdTx: txId,
        updatedTx: txId,
        createdAt: now,
        updatedAt: now
      }
    })
  }

  listConstraints(
    sessionId: string,
    options: ListSessionConstraintsOptions = {}
  ): SessionConstraintRecord[] {
    const session = this.findSession(sessionId)
    const branchId = options.branchId ?? session.active_branch_id
    const sql = options.includeInactive
      ? `SELECT * FROM session_constraints
         WHERE session_id = ? AND branch_id = ?
         ORDER BY priority DESC, created_at ASC, id ASC`
      : `SELECT * FROM session_constraints
         WHERE session_id = ? AND branch_id = ? AND status = 'active'
         ORDER BY priority DESC, created_at ASC, id ASC`
    // SAFETY: fixed SELECT maps to schema-controlled session_constraints columns.
    const rows = this.dependencies.database.connection
      .prepare(sql)
      .all(sessionId, branchId) as SessionConstraintRow[]
    return rows.map(toConstraintRecord)
  }

  supersedeConstraint(
    sessionId: string,
    constraintId: string,
    replacement: ReplaceSessionConstraintInput
  ): SessionConstraintRecord {
    const content = replacement.content.trim()
    if (!content) throw new Error('Constraint content cannot be empty.')
    return this.dependencies.database.transaction(() => {
      this.findSession(sessionId)
      const db = this.dependencies.database.connection
      // SAFETY: fixed SELECT maps to schema-controlled session_constraints columns.
      const existing = db
        .prepare('SELECT * FROM session_constraints WHERE session_id = ? AND id = ?')
        .get(sessionId, constraintId) as SessionConstraintRow | undefined
      if (!existing) throw new Error('Constraint does not exist.')
      if (existing.status !== 'active') throw new Error('Constraint is no longer active.')

      const newId = this.dependencies.createId()
      const now = this.dependencies.now()
      const actor = replacement.actor ?? this.dependencies.ownerId
      const txId = beginTx(db, {
        sessionId,
        actor,
        op: 'supersede_constraint',
        now
      })
      const kind = replacement.kind ?? existing.kind
      const scope = replacement.scope ?? existing.scope
      const priority = replacement.priority ?? existing.priority
      db.prepare(
        `UPDATE session_constraints
         SET status = 'superseded', superseded_by = ?, updated_tx = ?, updated_at = ?
         WHERE session_id = ? AND id = ?`
      ).run(newId, txId, now, sessionId, constraintId)
      db.prepare(
        `INSERT INTO session_constraints (
           id, session_id, branch_id, kind, scope, content,
           source_run_id, source_node_id, priority, status, superseded_by,
           created_tx, updated_tx, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?)`
      ).run(
        newId,
        sessionId,
        existing.branch_id,
        kind,
        scope,
        content,
        replacement.sourceRunId ?? existing.source_run_id,
        replacement.sourceNodeId ?? existing.source_node_id,
        priority,
        txId,
        txId,
        now,
        now
      )
      db.prepare('UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?').run(
        txId,
        now,
        sessionId
      )
      return {
        id: newId,
        sessionId,
        branchId: existing.branch_id,
        kind,
        scope,
        content,
        sourceRunId: replacement.sourceRunId ?? existing.source_run_id,
        sourceNodeId: replacement.sourceNodeId ?? existing.source_node_id,
        priority,
        status: 'active',
        supersededBy: null,
        createdTx: txId,
        updatedTx: txId,
        createdAt: now,
        updatedAt: now
      }
    })
  }

  revokeConstraint(sessionId: string, constraintId: string): boolean {
    return this.dependencies.database.transaction(() => {
      this.findSession(sessionId)
      const db = this.dependencies.database.connection
      const now = this.dependencies.now()
      const txId = beginTx(db, {
        sessionId,
        actor: this.dependencies.ownerId,
        op: 'revoke_constraint',
        now
      })
      const result = db
        .prepare(
          `UPDATE session_constraints
           SET status = 'revoked', updated_tx = ?, updated_at = ?
           WHERE session_id = ? AND id = ? AND status = 'active'`
        )
        .run(txId, now, sessionId, constraintId)
      if (result.changes > 0) {
        db.prepare('UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?').run(
          txId,
          now,
          sessionId
        )
      }
      return result.changes > 0
    })
  }

  resolveFoldSequenceRange(
    sessionId: string,
    coveredToolCallIds?: readonly string[]
  ): { startSequence: number; endSequence: number } | null {
    const db = this.dependencies.database.connection
    if (coveredToolCallIds && coveredToolCallIds.length > 0) {
      const placeholders = coveredToolCallIds.map(() => '?').join(', ')
      const params: string[] = [sessionId, ...coveredToolCallIds]
      const row = db
        .prepare<string[], { minSeq: number | null; maxSeq: number | null }>(
          `SELECT MIN(COALESCE(started_seq, settled_seq)) AS minSeq,
                  MAX(COALESCE(settled_seq, started_seq)) AS maxSeq
           FROM tool_ledger
           WHERE session_id = ? AND tool_call_id IN (${placeholders})`
        )
        .get(...params)
      if (
        row &&
        row.minSeq !== null &&
        row.maxSeq !== null &&
        row.minSeq >= 1 &&
        row.maxSeq >= row.minSeq
      ) {
        return { startSequence: row.minSeq, endSequence: row.maxSeq }
      }
    }
    const maxRow = db
      .prepare<[string], { maxSeq: number | null }>(
        'SELECT MAX(session_sequence) AS maxSeq FROM session_nodes WHERE session_id = ?'
      )
      .get(sessionId)
    if (!maxRow || maxRow.maxSeq === null || maxRow.maxSeq < 1) return null
    const checkpointSeq = this.getLatestCheckpointCoverage(sessionId)
    const startSequence = Math.min(maxRow.maxSeq, Math.max(1, checkpointSeq + 1))
    return { startSequence, endSequence: maxRow.maxSeq }
  }

  recordContextFold(input: RecordContextFoldInput): ContextFoldRecord {
    const summary = input.summary.trim()
    if (!summary) throw new Error('Context fold summary cannot be empty.')
    if (
      !Number.isInteger(input.startSequence) ||
      !Number.isInteger(input.endSequence) ||
      input.startSequence < 1 ||
      input.endSequence < input.startSequence
    ) {
      throw new Error('Context fold requires a valid non-empty sequence range.')
    }
    return this.dependencies.database.transaction(() => {
      const session = this.findSession(input.sessionId)
      const branchId = input.branchId ?? session.active_branch_id
      const id = this.dependencies.createId()
      const now = this.dependencies.now()
      const actor = input.actor ?? this.dependencies.ownerId
      const db = this.dependencies.database.connection
      const txId = beginTx(db, {
        sessionId: input.sessionId,
        actor,
        op: 'record_context_fold',
        now
      })
      const summaryBlob = this.eventLog.blobs.putText(summary, {
        encoding: 'utf-8',
        txId,
        now
      })
      const retainedHandles = [...(input.retainedHandles ?? [])]
      const estimatedSavedTokens = Math.max(0, Math.trunc(input.estimatedSavedTokens ?? 0))
      db.prepare(
        `INSERT INTO context_folds (
           id, session_id, branch_id, run_id, start_sequence, end_sequence,
           summary, summary_blob_digest, retained_handles_json, estimated_saved_tokens,
           status, created_tx, updated_tx, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`
      ).run(
        id,
        input.sessionId,
        branchId,
        input.runId ?? null,
        input.startSequence,
        input.endSequence,
        summary,
        summaryBlob.digest,
        canonicalJson(retainedHandles),
        estimatedSavedTokens,
        txId,
        txId,
        now
      )
      db.prepare('UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?').run(
        txId,
        now,
        input.sessionId
      )
      this.eventLog.recordAudit({
        txId,
        sessionId: input.sessionId,
        branchId,
        runId: input.runId ?? null,
        actor,
        action: 'context_fold_recorded',
        targetKind: 'context_fold',
        targetId: id,
        details: {
          startSequence: input.startSequence,
          endSequence: input.endSequence,
          estimatedSavedTokens
        },
        now
      })
      return {
        id,
        sessionId: input.sessionId,
        branchId,
        runId: input.runId ?? null,
        startSequence: input.startSequence,
        endSequence: input.endSequence,
        summary,
        summaryBlobDigest: summaryBlob.digest,
        retainedHandles,
        estimatedSavedTokens,
        status: 'active',
        createdTx: txId,
        updatedTx: txId,
        createdAt: now
      }
    })
  }

  listContextFolds(sessionId: string, options: ListContextFoldsOptions = {}): ContextFoldRecord[] {
    const session = this.findSession(sessionId)
    const branchId = options.branchId ?? session.active_branch_id
    const sql = options.includeInactive
      ? `SELECT * FROM context_folds
         WHERE session_id = ? AND branch_id = ?
         ORDER BY start_sequence ASC, end_sequence ASC, created_at ASC`
      : `SELECT * FROM context_folds
         WHERE session_id = ? AND branch_id = ? AND status = 'active'
         ORDER BY start_sequence ASC, end_sequence ASC, created_at ASC`
    // SAFETY: fixed SELECT maps to schema-controlled context_folds columns.
    const rows = this.dependencies.database.connection
      .prepare(sql)
      .all(sessionId, branchId) as ContextFoldRow[]
    return rows.map(toContextFoldRecord)
  }

  revertContextFold(sessionId: string, foldId: string): boolean {
    return this.dependencies.database.transaction(() => {
      this.findSession(sessionId)
      const db = this.dependencies.database.connection
      const now = this.dependencies.now()
      const txId = beginTx(db, {
        sessionId,
        actor: this.dependencies.ownerId,
        op: 'revert_context_fold',
        now
      })
      const result = db
        .prepare(
          `UPDATE context_folds
           SET status = 'reverted', updated_tx = ?
           WHERE session_id = ? AND id = ? AND status = 'active'`
        )
        .run(txId, sessionId, foldId)
      if (result.changes > 0) {
        db.prepare('UPDATE sessions SET head_tx_id = ?, updated_at = ? WHERE id = ?').run(
          txId,
          now,
          sessionId
        )
      }
      return result.changes > 0
    })
  }

  loadSession(sessionId: string): PersistedSession & { followUps?: FollowUp[] } {
    const session = this.findSession(sessionId)
    const followUps = this.followUps.list(sessionId)
    const steering = this.steering.list(sessionId)
    const loaded: PersistedSession & { followUps?: FollowUp[] } = {
      ...toSessionSummary(session),
      messages: this.eventLog.getTranscript(sessionId),
      recovery: this.runs.getRecovery(sessionId)
    }
    if (loaded.branchId)
      loaded.branchName = this.listBranches(sessionId).find(
        (item) => item.id === loaded.branchId
      )?.name
    if (followUps.length) loaded.followUps = followUps
    if (steering.length) loaded.steering = steering
    return loaded
  }

  recordToolTrace(runId: string, trace: ToolExecutionTrace): void {
    this.dependencies.database.transaction(() => {
      this.eventLog.recordToolTrace(this.runs.get(runId), trace)
    })
  }

  recordAgentStep(runId: string, step: AgentStep): void {
    const stored = sanitizeAgentStep(step)
    this.dependencies.database.transaction(() => {
      this.eventLog.recordAgentStep(this.runs.get(runId), stored)
    })
  }

  private recordTurnContext(runId: string, messages: ProviderUserMessage[]): void {
    const context = parseTurnContext(messages)
    this.dependencies.database.transaction(() => {
      this.eventLog.recordTurnContext(this.runs.get(runId), context)
    })
  }

  markRequestStarted(runId: string): void {
    this.dependencies.database.transaction(() => {
      this.eventLog.markRequestStarted(this.runs.get(runId))
    })
  }

  getDefaultProfile(sessionId: string): ExecutionProfileSnapshot | null {
    return toSessionSummary(this.findSession(sessionId)).defaultProfile
  }

  getReplayMessages(runId: string): ChatProviderMessage[] {
    return this.getRunReplay(runId).messages
  }

  private getRunReplay(runId: string): ReturnType<typeof getSessionReplay> {
    return getSessionReplay(
      this.dependencies.database,
      this.eventLog,
      this.journal,
      this.runs.get(runId)
    )
  }

  /** Projects a new request without allocating a run, accepting context, or choosing a new pin. */
  previewTurn(sessionId: string, requestId: string, userMessage: ChatMessage): PendingTurnContext {
    const session = this.findSession(sessionId)
    const existing = this.eventLog.findRunByRequestId(sessionId, requestId)
    if (requestId.startsWith(FOLLOW_UP_PREFIX)) {
      if (existing)
        throw new Error(
          'This queued message was already sent. Reopen the conversation to see its reply.'
        )
      this.followUps.checkHead(sessionId, requestId, userMessage)
    }
    return {
      cwd: session.cwd,
      projectId: session.project_id,
      replayMessages: existing
        ? this.getReplayMessages(existing.id)
        : getSessionReplay(this.dependencies.database, this.eventLog, this.journal, {
            sessionId,
            userMessage
          }).messages,
      contextMessages: existing ? this.eventLog.getTurnContext(existing.turn_id) : undefined,
      existing: existing !== undefined,
      profile: existing ? this.eventLog.getExecutionProfile(existing.id) : undefined
    }
  }

  readTaskProgress(sessionId: string, coveredThrough?: number): TaskProgress | null {
    return this.eventLog.readLatestTaskProgress(sessionId, coveredThrough)
  }

  getLatestCheckpointCoverage(sessionId: string): number {
    this.findSession(sessionId)
    return this.eventLog.checkpoints.latest(sessionId)?.coverage.throughSequence ?? 0
  }

  getCompactionSource(sessionId: string, options?: { beforeSequence: number }) {
    this.findSession(sessionId)
    const captured = this.eventLog.checkpoints.capture(sessionId, options?.beforeSequence)
    if (!captured) return null
    const { checkpoint, ...source } = captured
    // Compaction reuses the verified latest pin. Retries keep the original turn's pin.
    const { messages } = getSessionReplay(this.dependencies.database, this.eventLog, this.journal, {
      sessionId,
      throughSequence: source.throughSequence,
      checkpoint
    })
    return { ...source, messages }
  }

  acceptContextCheckpoint(input: {
    sessionId: string
    summary: string
    coverage: { throughSequence: number }
    sourceDigest: string
    trigger?: 'manual' | 'auto'
  }): { checkpointEventId: string } {
    const payload = ContextCheckpointSchema.parse({
      trigger: input.trigger ?? 'manual',
      summary: input.summary,
      coverage: input.coverage,
      sourceDigest: input.sourceDigest
    })
    return this.dependencies.database.transaction(() => {
      this.findSession(input.sessionId)
      this.runs.assertIdle(input.sessionId)
      const now = this.dependencies.now()
      const heldEpoch = this.compactionLeaseEpochs.get(input.sessionId)
      if (heldEpoch !== undefined) {
        this.leases.assertFencing(input.sessionId, 'compaction', heldEpoch, now)
      } else {
        const activeLease = this.leases.getActive(input.sessionId, 'compaction', now)
        if (activeLease && activeLease.ownerId !== this.dependencies.ownerId) {
          throw new Error('A summary is already running for this session.')
        }
      }
      const recovery = this.runs.getRecovery(input.sessionId)
      if (recovery && !recovery.canRetry) throw new Error(recovery.blockedReason)
      return { checkpointEventId: this.eventLog.checkpoints.accept(input.sessionId, payload) }
    })
  }

  /** Acquires the durable per-session summary lease before any asynchronous provider work. */
  beginCompaction(sessionId: string): void {
    this.dependencies.database.transaction(() => {
      this.findSession(sessionId)
      this.runs.assertIdle(sessionId)
      const lease = this.leases.acquireOrThrow(
        {
          sessionId,
          leaseKind: 'compaction',
          ownerId: this.dependencies.ownerId,
          ttlMs: this.compactionLeaseTtlMs,
          now: this.dependencies.now()
        },
        'A summary is already running for this session.'
      )
      this.compactionLeaseEpochs.set(sessionId, lease.leaseEpoch)
    })
  }

  /**
   * Acquires the durable compaction lease while a turn run is active (`CompactionTurnAdmission.tla`),
   * blocking concurrent manual compaction and deletion while verifying no tool outcomes are unknown.
   */
  beginMidTurnCompaction(sessionId: string): void {
    this.dependencies.database.transaction(() => {
      this.findSession(sessionId)
      if (this.hasUnsettledToolOutcomes(sessionId)) {
        throw new Error('Mid-turn compaction cannot start while tool outcomes are unsettled.')
      }
      const lease = this.leases.acquireOrThrow(
        {
          sessionId,
          leaseKind: 'compaction',
          ownerId: this.dependencies.ownerId,
          ttlMs: this.compactionLeaseTtlMs,
          now: this.dependencies.now()
        },
        'A summary is already running for this session.'
      )
      this.compactionLeaseEpochs.set(sessionId, lease.leaseEpoch)
    })
  }

  /**
   * Commits a durable checkpoint at a settled completed-turn boundary during an active turn,
   * asserting compaction lease fencing and zero unknown/unsettled tool outcomes.
   */
  acceptMidTurnContextCheckpoint(input: {
    sessionId: string
    summary: string
    coverage: { throughSequence: number }
    sourceDigest: string
    trigger?: 'manual' | 'auto'
  }): { checkpointEventId: string } {
    const payload = ContextCheckpointSchema.parse({
      trigger: input.trigger ?? 'auto',
      summary: input.summary,
      coverage: input.coverage,
      sourceDigest: input.sourceDigest
    })
    return this.dependencies.database.transaction(() => {
      this.findSession(input.sessionId)
      if (this.hasUnsettledToolOutcomes(input.sessionId)) {
        throw new Error('Mid-turn checkpoint cannot commit while tool outcomes are unsettled.')
      }
      const now = this.dependencies.now()
      const heldEpoch = this.compactionLeaseEpochs.get(input.sessionId)
      if (heldEpoch !== undefined) {
        this.leases.assertFencing(input.sessionId, 'compaction', heldEpoch, now)
      } else {
        const activeLease = this.leases.getActive(input.sessionId, 'compaction', now)
        if (activeLease && activeLease.ownerId !== this.dependencies.ownerId) {
          throw new Error('A summary is already running for this session.')
        }
      }
      return { checkpointEventId: this.eventLog.checkpoints.accept(input.sessionId, payload) }
    })
  }

  private assertNoCompaction(sessionId: string): void {
    if (this.leases.isHeld(sessionId, 'compaction', this.dependencies.now()))
      throw new Error(
        'A summary is running for this session. Wait for it to finish or cancel it before sending.'
      )
  }

  /** Releases this instance's fenced summary lease; safe to call when nothing is held or closed. */
  endCompaction(sessionId: string): void {
    const leaseEpoch = this.compactionLeaseEpochs.get(sessionId)
    this.compactionLeaseEpochs.delete(sessionId)
    if (!this.dependencies.database.isOpen) return
    this.leases.release({
      sessionId,
      leaseKind: 'compaction',
      ownerId: this.dependencies.ownerId,
      leaseEpoch
    })
  }

  /** Records a durable outcome on the captured terminal run; storage errors propagate. */
  recordCompactionNotice(input: {
    sessionId: string
    coverage: { throughSequence: number }
    sourceDigest: string
    reason: CompactionNotice['reason']
    message: string
  }): { noticeEventId: string } {
    const payload = CompactionNoticeSchema.parse({
      reason: input.reason,
      message: input.message,
      coverage: input.coverage,
      sourceDigest: input.sourceDigest
    })
    return this.dependencies.database.transaction(() => {
      this.findSession(input.sessionId)
      return { noticeEventId: this.eventLog.checkpoints.recordNotice(input.sessionId, payload) }
    })
  }

  renameSession(sessionId: string, title: string): SessionSummary {
    const now = this.dependencies.now()
    const result = this.dependencies.database.connection
      .prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?')
      .run(title, now, sessionId)
    if (!result.changes) throw new Error('Session does not exist.')
    return toSessionSummary(this.findSession(sessionId))
  }

  updateDefaultProfile(
    sessionId: string,
    defaultProfile: ExecutionProfileSnapshot
  ): SessionSummary {
    const now = this.dependencies.now()
    const result = this.dependencies.database.connection
      .prepare(
        'UPDATE sessions SET default_execution_profile_json = ?, updated_at = ? WHERE id = ?'
      )
      .run(canonicalJson(defaultProfile), now, sessionId)
    if (!result.changes) throw new Error('Session does not exist.')
    return toSessionSummary(this.findSession(sessionId))
  }

  updateDefaultProfileIfCurrent(
    sessionId: string,
    expected: ExecutionProfileSnapshot | null,
    profile: ExecutionProfileSnapshot
  ): boolean {
    return this.dependencies.database.transaction(() => {
      if (canonicalJson(this.getDefaultProfile(sessionId)) !== canonicalJson(expected)) return false
      this.updateDefaultProfile(sessionId, profile)
      return true
    })
  }

  renameSessionIfCurrentTitle(
    sessionId: string,
    currentTitle: string,
    title: string
  ): SessionSummary | null {
    const now = this.dependencies.now()
    const result = this.dependencies.database.connection
      .prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ? AND title = ?')
      .run(title, now, sessionId, currentTitle)
    return result.changes ? toSessionSummary(this.findSession(sessionId)) : null
  }

  deleteSession(sessionId: string): void {
    this.dependencies.database.transaction(() => {
      const now = this.dependencies.now()
      this.assertSessionIdle?.(sessionId)
      if (this.leases.isHeld(sessionId, 'compaction', now))
        throw new Error('A summary is running for this session.')
      this.runs.assertIdle(sessionId, 'Session has an active run.')
      const db = this.dependencies.database.connection
      const existing = db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId)
      if (!existing) throw new Error('Session does not exist.')
      this.leases.acquireOrThrow(
        {
          sessionId,
          leaseKind: 'delete',
          ownerId: this.dependencies.ownerId,
          ttlMs: 30_000,
          now
        },
        'Session deletion is already in progress.'
      )
      const txId = beginTx(db, {
        sessionId,
        actor: this.dependencies.ownerId,
        op: 'delete_session',
        now
      })
      const result = db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId)
      if (!result.changes) throw new Error('Session does not exist.')
      this.compactionLeaseEpochs.delete(sessionId)
      this.eventLog.blobs.pruneUnreferenced()
      this.eventLog.recordAudit({
        txId,
        sessionId,
        actor: this.dependencies.ownerId,
        action: 'session_deleted',
        targetKind: 'session',
        targetId: sessionId,
        now
      })
    })
    this.onSessionDeleted?.(sessionId)
  }

  startTurn(input: StartTurnInput): StartedRun {
    return this.admitTurn({ kind: 'start', input }).started
  }

  retryTurn(input: RetryTurnInput): StartedRun {
    return this.admitTurn({ kind: 'retry', input }).started
  }

  private admitTurn(
    request: { kind: 'start'; input: StartTurnInput } | { kind: 'retry'; input: RetryTurnInput }
  ) {
    return this.dependencies.database.transaction(() => {
      this.assertNoCompaction(request.input.sessionId)
      if (request.kind === 'retry') return this.runs.retry(request.input)
      this.findSession(request.input.sessionId)
      const isIdempotentReplay =
        this.eventLog.findRunByRequestId(request.input.sessionId, request.input.requestId) !==
        undefined
      const accepted = this.runs.start(request.input)
      if (!isIdempotentReplay) {
        const verbatimText = extractVerbatimUserMessageText(request.input.userMessage)
        if (verbatimText !== null) {
          this.#retainedIntents.record({
            sessionId: request.input.sessionId,
            runId: accepted.started.runId,
            kind: 'user_message',
            content: verbatimText
          })
        }
      }
      return accepted
    })
  }

  finishRun(runId: string, outcome: RunOutcome): void {
    this.runs.finish(runId, outcome)
  }

  /**
   * Accepts one turn attempt — new, retried, or an idempotent resubmission —
   * marks the model request started, and returns the run scoped to this
   * process. Everything the executor needs from the event log rides on the
   * handle.
   */
  beginTurn(input: {
    sessionId: string
    requestId: string
    userMessage: ChatMessage
    profile: ExecutionProfileSnapshot
    retry: boolean
    retryRunId?: string
  }): TurnRunHandle {
    const { started, replay: acceptedReplay } = this.admitTurn(
      input.retry || input.retryRunId ? { kind: 'retry', input } : { kind: 'start', input }
    )
    this.markRequestStarted(started.runId)
    const { cwd, project_id: projectId } = this.findSession(input.sessionId)
    const runId = started.runId
    const replay = acceptedReplay ?? this.getRunReplay(runId)
    return {
      runId,
      // A retry has its own run but refers to the same original user message.
      getSourceEventSeq: () =>
        this.dependencies.database.connection
          .prepare<[string], number>(
            `SELECT n.session_sequence FROM runs accepted
         JOIN runs first ON first.turn_id = accepted.turn_id AND first.attempt = 1
         JOIN session_nodes n ON n.run_id = first.id AND n.kind = 'user_message_recorded'
         WHERE accepted.id = ?`
          )
          .pluck()
          .get(runId),
      profile: started.profile,
      steering: {
        receive: (request) => this.steering.receive(runId, request),
        apply: (ids) => this.steering.apply(this.runs.get(runId), ids)
      },
      shouldGenerateTitle: started.shouldGenerateTitle,
      cwd,
      projectId,
      replayMessages: replay.messages,
      turnContextEnd: replay.turnContextEnd,
      checkpointTaskProgress:
        cwd && replay.checkpointCoverage
          ? this.readTaskProgress(input.sessionId, replay.checkpointCoverage)
          : null,
      recordModelStep: (step) =>
        this.dependencies.database.transaction(() =>
          this.journal.recordModelStep(this.runs.get(runId), step)
        ),
      recordToolExecutionStarted: (execution) =>
        this.dependencies.database.transaction(() =>
          this.journal.recordStarted(this.runs.get(runId), execution)
        ),
      recordToolExecutionSettled: (execution) =>
        this.dependencies.database.transaction(() => {
          const run = this.runs.get(runId)
          this.journal.recordSettled(run, execution)
          this.eventLog.recordToolTrace(run, execution.trace, execution.index)
          this.settleAuthorizationRecord(run.session_id, run.id, execution)
        }),
      contextMessages: this.eventLog.getTurnContext(started.turnId),
      recordContext: (messages) => this.recordTurnContext(runId, messages),
      recordContextProjection: (stepIndex, projection) => {
        const prepared = prepareStepContextProjection(stepIndex, projection, {
          runId,
          defaultModelId: started.profile.modelId,
          defaultProviderId: started.profile.providerId
        })
        this.dependencies.database.transaction(() =>
          recordStepContextProjection(
            this.dependencies.database,
            this.eventLog.blobs,
            this.runs.get(runId),
            stepIndex,
            projection,
            this.dependencies.ownerId,
            { prepared }
          )
        )
      },
      recordStep: (step) => this.recordAgentStep(runId, step),
      recordTrace: (trace) => this.recordToolTrace(runId, trace),
      complete: (assistant) => this.finishRun(runId, { status: 'completed', assistant }),
      fail: (failure, assistant) => this.finishRun(runId, { status: 'failed', failure, assistant }),
      cancel: (assistant) =>
        this.finishRun(
          runId,
          assistant ? { status: 'cancelled', assistant } : { status: 'cancelled' }
        )
    }
  }

  getRetryProfile(sessionId: string, retryRunId?: string): ExecutionProfileSnapshot {
    return this.runs.getRetryProfile(sessionId, retryRunId)
  }

  recoverInterruptedRuns(): number {
    return this.runs.recoverInterruptedRuns()
  }

  private settleAuthorizationRecord(
    sessionId: string,
    runId: string,
    execution: {
      readonly index: number
      readonly result: ChatProviderToolResultPart
      readonly trace: ToolExecutionTrace
    }
  ): void {
    const didExecute =
      !execution.result.isError ||
      execution.trace.errorKind === undefined ||
      !NON_EXECUTED_ERROR_KINDS.has(execution.trace.errorKind)
    const now = this.dependencies.now()
    const approvedDurable = this.durableApprovals.findApprovedForToolCall(
      sessionId,
      runId,
      execution.result.toolCallId
    )
    if (!didExecute) {
      if (approvedDurable) {
        this.durableApprovals.cancelApproved(
          approvedDurable.approvalId,
          execution.trace.errorKind ?? 'not_executed',
          now
        )
      }
      return
    }
    const witnessDigest = computeExecutionWitnessDigest(runId, execution)
    this.authorizationLedger.dischargeDecisionForToolCall({
      sessionId,
      runId,
      toolCallId: execution.result.toolCallId,
      witnessDigest,
      dischargedAt: execution.trace.finishedAt
    })
    if (approvedDurable) {
      this.durableApprovals.discharge(approvedDurable.approvalId, witnessDigest, now)
    }
  }

  private findSession(id: string): SessionRow {
    // SAFETY: sessions.* maps to the schema-controlled sessions table.
    const row = this.dependencies.database.connection
      .prepare('SELECT * FROM sessions WHERE id = ?')
      // SAFETY: schema-owned event writers and fixed SQL columns establish this stored row shape.
      .get(id) as SessionRow | undefined
    if (!row) throw new Error('Session does not exist.')
    return row
  }
}

/** Complete `sessions` table row selected by `findSession` and session-list queries. */
type SessionRow = {
  id: string
  title: string
  project_id: string | null
  cwd: string | null
  default_execution_profile_json: string | null
  active_branch_id: string
  head_tx_id: number
  created_at: number
  updated_at: number
  last_activity_at: number
}
function toSessionSummary(row: SessionRow): SessionSummary {
  // SAFETY: default profiles are serialized by canonicalJson from an ExecutionProfileSnapshot.
  const summary: SessionSummary = {
    id: row.id,
    title: row.title,
    projectId: row.project_id,
    cwd: row.cwd,
    defaultProfile: row.default_execution_profile_json
      ? // SAFETY: schema-owned event writers and fixed SQL columns establish this stored row shape.
        (JSON.parse(row.default_execution_profile_json) as ExecutionProfileSnapshot)
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastActivityAt: row.last_activity_at
  }
  if (row.active_branch_id !== 'main') summary.branchId = row.active_branch_id
  return summary
}

export type {
  BranchSessionOptions,
  ContextFoldRecord,
  ContextFoldStatus,
  ExecutionProfileSnapshot,
  ListContextFoldsOptions,
  ListSessionConstraintsOptions,
  PersistedSession,
  RecordContextFoldInput,
  RecordSessionConstraintInput,
  ReconciledToolExecution,
  ReconcileToolExecutionInput,
  ReplaceSessionConstraintInput,
  SessionBranchRecord,
  SessionConstraintRecord,
  SessionConstraintStatus,
  SessionSummary,
  SqliteSessionStoreDependencies,
  StartedRun,
  TurnRunHandle
}
export { SqliteSessionStore }
