import { canonicalJson } from '@main/data/canonical-json'
import { ArtifactHandleStore, CasBlobStore } from '@main/data/cas-blob-store'
import { beginTx } from '@main/data/mvcc'
import { visibleRuns } from '@main/data/sessions/branch-history'
import { prepareCached } from '@main/data/sqlite-database'
import type Database from 'better-sqlite3'
import type { ToolExecutionTrace } from '@mico/agent-core'
import type { ChatProviderMessage } from '@mico/ai-providers'
import { type TaskProgress, TaskProgressSchema } from '@mico/agent-runtime'
import type { ChatMessage, ExecutionProfileSnapshot } from '@mico/protocol'
import { SessionCheckpoints } from './checkpoints'
import {
  assertDigestMatches,
  assertPayloadDigest,
  buildToolLedgerDigestPayload,
  digest,
  readVerifiedBlob
} from './event-integrity'
import {
  readLegacyReplayMessages,
  readRunReplaySteps,
  readSessionTranscript
} from './event-log-transcript'
import {
  type AppendedNodeRecord,
  type AppendNodeInput,
  type AuditRecordInput,
  type ContextPayload,
  ContextPayloadSchema,
  type EventLogDependencies,
  type ProviderUserMessage,
  parseTurnContext,
  type RunRow,
  type SessionNodeKind,
  serializeJson,
  type TaskProgressLedgerRow
} from './event-log-types'
import {
  writeAgentStep,
  writeToolTrace,
  writeToolTraceSummary,
  writeTurnContext
} from './event-log-writers'
import { type AgentStep, parseVisibleMessage, type VisibleMessage } from './transcript'

/** Internal session journal backed purely by MVCC + CAS normalized tables. */
class SessionEventLog {
  readonly checkpoints: SessionCheckpoints
  private cachedConnection: Database.Database | undefined
  private cachedBlobs: CasBlobStore | undefined
  private cachedArtifacts: ArtifactHandleStore | undefined

  constructor(private readonly dependencies: EventLogDependencies) {
    this.checkpoints = new SessionCheckpoints(
      dependencies.database,
      (input) => {
        const appended = this.appendNode({
          sessionId: input.run.session_id,
          runId: input.run.id,
          kind: input.kind,
          payloadDigest: input.payloadDigest,
          actor: 'compactor',
          meta: { throughSequence: input.throughSequence }
        })
        this.recordAudit({
          txId: appended.txId,
          sessionId: input.run.session_id,
          branchId: appended.branchId,
          runId: input.run.id,
          actor: 'compactor',
          action: input.kind,
          targetKind:
            input.kind === 'context_checkpoint_recorded' ? 'checkpoint' : 'compaction_notice',
          targetId: appended.id,
          details: { throughSequence: input.throughSequence },
          now: appended.createdAt
        })
        return appended
      },
      () => this.blobs
    )
  }

  get blobs(): CasBlobStore {
    const db = this.dependencies.database.connection
    if (!this.cachedBlobs || this.cachedConnection !== db) {
      this.cachedConnection = db
      this.cachedBlobs = new CasBlobStore(db)
      this.cachedArtifacts = undefined
    }
    return this.cachedBlobs
  }

  get artifacts(): ArtifactHandleStore {
    const blobs = this.blobs
    this.cachedArtifacts ??= new ArtifactHandleStore(this.dependencies.database.connection, blobs)
    return this.cachedArtifacts
  }

  createId(): string {
    return this.dependencies.createId()
  }

  now(): number {
    return this.dependencies.now()
  }

  getActiveBranchId(sessionId: string): string {
    const row = prepareCached<[string], { active_branch_id: string }>(
      this.dependencies.database.connection,
      'SELECT active_branch_id FROM sessions WHERE id = ?'
    ).get(sessionId)
    return row?.active_branch_id ?? 'main'
  }

  recordAudit(input: AuditRecordInput): void {
    const db = this.dependencies.database.connection
    const now = input.now ?? this.dependencies.now()
    const detailsJson = input.details === undefined ? '{}' : serializeJson(input.details)
    const prev = prepareCached<[], { entry_hash: string }>(
      db,
      'SELECT entry_hash FROM audit_journal ORDER BY rowid DESC LIMIT 1'
    ).get()
    const prevHash = prev?.entry_hash ?? null
    const entryHash = digest(
      canonicalJson({
        prevHash,
        txId: input.txId,
        sessionId: input.sessionId ?? null,
        branchId: input.branchId ?? null,
        runId: input.runId ?? null,
        actor: input.actor,
        action: input.action,
        targetKind: input.targetKind ?? null,
        targetId: input.targetId ?? null,
        detailsJson,
        createdAt: now
      })
    )
    prepareCached<
      [
        string,
        number,
        string | null,
        string | null,
        string | null,
        string,
        string,
        string | null,
        string | null,
        string,
        string | null,
        string,
        number
      ]
    >(
      db,
      `INSERT INTO audit_journal (
         id, tx_id, session_id, branch_id, run_id, actor, action,
         target_kind, target_id, details_json, prev_hash, entry_hash, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      this.dependencies.createId(),
      input.txId,
      input.sessionId ?? null,
      input.branchId ?? null,
      input.runId ?? null,
      input.actor,
      input.action,
      input.targetKind ?? null,
      input.targetId ?? null,
      detailsJson,
      prevHash,
      entryHash,
      now
    )
  }

  appendNode(input: AppendNodeInput): AppendedNodeRecord {
    const db = this.dependencies.database.connection
    const id = input.id ?? this.dependencies.createId()
    const createdAt = input.createdAt ?? this.dependencies.now()
    const txId =
      input.txId ??
      beginTx(db, {
        sessionId: input.sessionId,
        actor: input.actor ?? 'runtime',
        op: input.kind,
        now: createdAt
      })
    const branchId = this.getActiveBranchId(input.sessionId)
    const turnId =
      input.turnId !== undefined
        ? input.turnId
        : input.runId
          ? (prepareCached<[string], { turn_id: string }>(
              db,
              'SELECT turn_id FROM runs WHERE id = ?'
            ).get(input.runId)?.turn_id ?? null)
          : null

    const branchHead = prepareCached<[string, string], { head_node_id: string | null }>(
      db,
      'SELECT head_node_id FROM session_branches WHERE session_id = ? AND id = ?'
    ).get(input.sessionId, branchId)
    if (!branchHead) {
      prepareCached<[string, string, string, number, number]>(
        db,
        `INSERT OR IGNORE INTO session_branches (
           id, session_id, parent_branch_id, fork_node_id, head_node_id, name, created_tx, created_at
         ) VALUES (?, ?, NULL, NULL, NULL, ?, ?, ?)`
      ).run(branchId, input.sessionId, branchId, txId, createdAt)
    }

    const blobDigest = input.ownedBlobDigest ?? input.blobDigest ?? null
    if (input.blobDigest && !input.ownedBlobDigest) {
      this.blobs.retain(input.blobDigest)
    }
    const metaJson = input.meta === undefined ? null : serializeJson(input.meta)

    // appendNode runs inside an IMMEDIATE transaction, so sequence allocation is atomic.
    const inserted = prepareCached<
      [
        string,
        string,
        string,
        string | null,
        number,
        string,
        string | null,
        string | null,
        string | null,
        string,
        string | null,
        number,
        string
      ],
      { session_sequence: number }
    >(
      db,
      `INSERT INTO session_nodes (
         id, session_id, branch_id, parent_node_id, session_sequence,
         tx_id, kind, run_id, turn_id, payload_blob_digest, payload_digest,
         meta_json, created_at
       )
       SELECT ?, ?, ?, ?, COALESCE(MAX(session_sequence), 0) + 1,
              ?, ?, ?, ?, ?, ?, ?, ?
       FROM session_nodes
       WHERE session_id = ?
       RETURNING session_sequence`
    ).get(
      id,
      input.sessionId,
      branchId,
      branchHead?.head_node_id ?? null,
      txId,
      input.kind,
      input.runId ?? null,
      turnId,
      blobDigest,
      input.payloadDigest,
      metaJson,
      createdAt,
      input.sessionId
    )
    if (!inserted) throw new Error('Failed to append session node.')

    prepareCached<[string, string, string]>(
      db,
      'UPDATE session_branches SET head_node_id = ? WHERE session_id = ? AND id = ?'
    ).run(id, input.sessionId, branchId)
    prepareCached<[number, string]>(db, 'UPDATE sessions SET head_tx_id = ? WHERE id = ?').run(
      txId,
      input.sessionId
    )

    return {
      id,
      sessionSequence: inserted.session_sequence,
      txId,
      branchId,
      createdAt
    }
  }

  recordToolTrace(run: RunRow, trace: ToolExecutionTrace, index?: number): void {
    writeToolTrace(this.dependencies.database, this, run, trace, index)
  }

  recordAgentStep(run: RunRow, stored: AgentStep): void {
    writeAgentStep(this.dependencies.database, this, run, stored)
  }

  recordTurnContext(run: RunRow, context: ContextPayload): void {
    writeTurnContext(this.dependencies.database, this, run, context)
  }

  markRequestStarted(run: RunRow): void {
    if (run.status !== 'running' || this.isRunTerminal(run.id)) return
    const db = this.dependencies.database.connection
    const existing = prepareCached<[string], { request_started_at: number | null }>(
      db,
      'SELECT request_started_at FROM runs WHERE id = ?'
    ).get(run.id)
    if (existing && existing.request_started_at !== null) return
    const now = this.dependencies.now()
    prepareCached<[number, string]>(db, 'UPDATE runs SET request_started_at = ? WHERE id = ?').run(
      now,
      run.id
    )
    this.appendNode({
      sessionId: run.session_id,
      runId: run.id,
      turnId: run.turn_id,
      kind: 'model_request_started',
      payloadDigest: digest('{}'),
      createdAt: now
    })
  }

  readLatestTaskProgress(sessionId: string, coveredThrough?: number): TaskProgress | null {
    const db = this.dependencies.database.connection
    const latestTask = prepareCached<[string], TaskProgressLedgerRow>(
      db,
      `SELECT step_index, tool_call_id, tool_name, is_error,
              result_blob_digest, result_handle, trace_meta_json,
              payload_digest, settled_seq
       FROM tool_ledger INDEXED BY tool_ledger_task_progress
       WHERE run_id IN (${visibleRuns})
         AND tool_name = 'RecordTaskProgress'
         AND is_error = 0
         AND state = 'settled'
       ORDER BY settled_seq DESC
       LIMIT 1`
    ).get(sessionId)

    if (coveredThrough !== undefined) {
      // Applied corrections can change the goal. Retire earlier automatic reminders,
      // but keep the last saved handoff available for an explicit historical read.
      const latestSteering = prepareCached<[string], { applied_seq: number }>(
        db,
        `SELECT applied_seq
         FROM turn_steering
         WHERE run_id IN (${visibleRuns}) AND status = 'applied' AND applied_seq IS NOT NULL
         ORDER BY applied_seq DESC
         LIMIT 1`
      ).get(sessionId)
      if (latestSteering && (!latestTask || latestSteering.applied_seq > latestTask.settled_seq))
        return null
      // A newer handoff supersedes the old one, even if the newer run cannot be replayed.
      if (!latestTask || latestTask.settled_seq > coveredThrough) return null
    } else if (!latestTask) {
      return null
    }

    if (!latestTask.payload_digest || !latestTask.result_blob_digest) {
      throw new Error('Runtime event payload digest does not match its stored value.')
    }
    assertDigestMatches(
      buildToolLedgerDigestPayload({
        stepIndex: latestTask.step_index,
        toolCallId: latestTask.tool_call_id,
        toolName: latestTask.tool_name,
        isError: latestTask.is_error === 1,
        resultBlobDigest: latestTask.result_blob_digest,
        resultHandle: latestTask.result_handle,
        traceMetaJson: latestTask.trace_meta_json
      }),
      latestTask.payload_digest
    )
    const output = readVerifiedBlob(this.blobs, latestTask.result_blob_digest)
    return TaskProgressSchema.parse(JSON.parse(output))
  }

  findLatestRunByStartOrder(
    sessionId: string
  ): (RunRow & { failure_json: string | null }) | undefined {
    return prepareCached<[string], RunRow & { failure_json: string | null }>(
      this.dependencies.database.connection,
      `SELECT * FROM runs
       WHERE id IN (${visibleRuns}) AND started_seq IS NOT NULL
       ORDER BY started_seq DESC LIMIT 1`
    ).get(sessionId)
  }

  getTranscript(sessionId: string): VisibleMessage[] {
    return readSessionTranscript(this.dependencies.database, this.blobs, sessionId)
  }

  getTurnContext(turnId: string): ProviderUserMessage[] | undefined {
    const row = prepareCached<
      [string],
      { turn_context_blob_digest: string | null; turn_context_digest: string | null }
    >(
      this.dependencies.database.connection,
      'SELECT turn_context_blob_digest, turn_context_digest FROM turns WHERE id = ?'
    ).get(turnId)
    if (!row || row.turn_context_blob_digest === null) return undefined
    if (row.turn_context_digest === null)
      throw new Error('Runtime event payload digest does not match its stored value.')
    const raw = readVerifiedBlob(this.blobs, row.turn_context_blob_digest, row.turn_context_digest)
    return ContextPayloadSchema.parse(JSON.parse(raw)).messages
  }

  getReplayMessages(target: RunRow | { sessionId: string; userMessage: ChatMessage }) {
    return readLegacyReplayMessages(
      this.dependencies.database,
      this.blobs,
      {
        getTurnUserMessage: (turnId) => this.getTurnUserMessage(turnId),
        getTurnContext: (turnId) => this.getTurnContext(turnId)
      },
      target
    )
  }

  getRunReplaySteps(runId: string): ChatProviderMessage[] {
    return readRunReplaySteps(this.dependencies.database, this.blobs, runId)
  }

  appendToolTraceSummary(run: Pick<RunRow, 'id' | 'session_id'> & { turn_id?: string }): void {
    writeToolTraceSummary(this.dependencies.database, this, run)
  }

  findRunByRequestId(sessionId: string, requestId: string): RunRow | undefined {
    return prepareCached<[string, string], RunRow>(
      this.dependencies.database.connection,
      'SELECT * FROM runs WHERE session_id = ? AND request_id = ?'
    ).get(sessionId, requestId)
  }

  getTurnUserMessage(turnId: string): VisibleMessage {
    const row = prepareCached<
      [string],
      { user_message_blob_digest: string | null; user_message_digest: string | null }
    >(
      this.dependencies.database.connection,
      'SELECT user_message_blob_digest, user_message_digest FROM turns WHERE id = ?'
    ).get(turnId)
    if (!row || !row.user_message_blob_digest || !row.user_message_digest)
      throw new Error('Turn has no user message.')
    const raw = readVerifiedBlob(this.blobs, row.user_message_blob_digest, row.user_message_digest)
    return parseVisibleMessage(raw)
  }

  getExecutionProfile(runId: string): ExecutionProfileSnapshot {
    const row = prepareCached<
      [string],
      { profile_json: string | null; profile_digest: string | null }
    >(
      this.dependencies.database.connection,
      'SELECT profile_json, profile_digest FROM runs WHERE id = ?'
    ).get(runId)
    if (!row || !row.profile_json || !row.profile_digest) throw new Error('Run has no start event.')
    assertPayloadDigest({ payload_json: row.profile_json, payload_digest: row.profile_digest })
    // SAFETY: profile_json is canonical JSON serialized from ExecutionProfileSnapshot.
    return JSON.parse(row.profile_json) as ExecutionProfileSnapshot
  }

  shouldGenerateTitle(run: RunRow): boolean {
    if (run.attempt !== 1) return false
    const row = prepareCached<[string, string], { should_generate_title: number }>(
      this.dependencies.database.connection,
      `SELECT NOT EXISTS (
         SELECT 1
         FROM runs AS prior
         JOIN runs AS current ON current.id = ?
         WHERE prior.session_id = ?
           AND prior.status IN ('completed', 'cancelled')
           AND prior.terminal_seq IS NOT NULL
           AND current.started_seq IS NOT NULL
           AND prior.terminal_seq < current.started_seq
       ) AS should_generate_title`
    ).get(run.id, run.session_id)
    return Boolean(row?.should_generate_title)
  }

  isRunTerminal(runId: string): boolean {
    return Boolean(
      prepareCached<[string]>(
        this.dependencies.database.connection,
        'SELECT 1 FROM runs WHERE id = ? AND terminal_seq IS NOT NULL'
      ).get(runId)
    )
  }
}

export type {
  AppendNodeInput,
  AppendedNodeRecord,
  AuditRecordInput,
  ProviderUserMessage,
  RunRow,
  SessionNodeKind
}
export { parseTurnContext, SessionEventLog }
