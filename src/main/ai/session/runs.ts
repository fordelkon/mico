import { canonicalJson, canonicalJsonFromUnknown } from '@main/data/canonical-json'
import { beginTx, SessionLeaseManager } from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import { prepareCached } from '@main/data/sqlite-database'
import type { ChatProviderMessage } from '@mico/ai-providers'
import { toProviderReplayContext } from '@mico/coding-agent'
import {
  type ChatMessage,
  type ExecutionProfileSnapshot,
  type SessionRecovery,
  SessionRecoverySchema,
  type TurnFailure
} from '@mico/protocol/schemas'
import { FOLLOW_UP_PREFIX } from '@shared/ipc/schemas/follow-ups'
import type { SessionFollowUps } from './follow-ups'
import { DEFAULT_BRANCH_ID, goalRequestId } from './goal-runner/types'
import { digest } from './journal/event-integrity'
import type { RunRow, SessionEventLog } from './journal/event-log'
import { getSessionReplay } from './journal/replay'
import type { SessionSteering } from './journal/steering'
import type { SessionToolJournal } from './journal/tool-journal'
import { type VisibleMessage, visibleMessage } from './journal/transcript'

const DEFAULT_RUN_LEASE_TTL_MS = 24 * 60 * 60_000

type StartedRun = {
  runId: string
  turnId: string
  shouldGenerateTitle: boolean
  profile: ExecutionProfileSnapshot
}
type StartTurnInput = {
  sessionId: string
  requestId: string
  userMessage: ChatMessage
  profile: ExecutionProfileSnapshot
}
type RetryTurnInput = {
  sessionId: string
  requestId: string
  userMessage: ChatMessage
  retryRunId?: string
}
type RunOutcome =
  | { status: 'completed'; assistant: ChatMessage }
  | { status: 'failed'; failure: TurnFailure; assistant?: ChatMessage }
  | { status: 'cancelled'; assistant?: ChatMessage }

type AcceptedRun = {
  started: StartedRun
  replay?: ReturnType<typeof getSessionReplay>
}

type PrevalidatedStartReplay = {
  readonly latestCheckpointId: string | null
  readonly priorMessages: readonly ChatProviderMessage[]
  readonly checkpointCoverage: number
}

type RunStartPayload = {
  attempt: number
  profile: ExecutionProfileSnapshot
  requestId: string
  retryRunId?: string
}

type RunSerializable = VisibleMessage | ExecutionProfileSnapshot | TurnFailure | RunStartPayload

function serializeCanonical(value: RunSerializable): string {
  return canonicalJsonFromUnknown(value)
}

const interruptedFailure: TurnFailure = {
  code: 'process_interrupted',
  message: 'The app closed while this run was active.'
}
/**
 * The single recovery gate copy: unknown tool outcomes block retry, compaction
 * acceptance, and every consumer that surfaces the reason to the user.
 */
const UNKNOWN_TOOL_OUTCOME_MESSAGE =
  'A tool execution outcome is unknown. Inspect the workspace files and command results before starting a new request.'

/** Owns the durable state transitions of a turn and its attempts. */
class SessionRuns {
  constructor(
    private readonly dependencies: {
      database: SessionDatabase
      createId: () => string
      now: () => number
      ownerId: string
    },
    private readonly eventLog: SessionEventLog,
    private readonly journal: SessionToolJournal,
    private readonly followUps: SessionFollowUps,
    private readonly steering: SessionSteering
  ) {}

  private get leases(): SessionLeaseManager {
    return new SessionLeaseManager(this.dependencies.database.connection)
  }

  get(id: string): RunRow {
    const row = prepareCached<[string], RunRow>(
      this.dependencies.database.connection,
      'SELECT * FROM runs WHERE id = ?'
    ).get(id)
    if (!row) throw new Error('Run does not exist.')
    return row
  }

  assertIdle(sessionId: string, message = 'Session already has an active run.'): void {
    const active = prepareCached<[string]>(
      this.dependencies.database.connection,
      "SELECT id FROM runs WHERE session_id = ? AND status = 'running'"
    ).get(sessionId)
    if (active) throw new Error(message)
  }

  /** Start and retry run inside the session admission transaction. */
  start(input: StartTurnInput, prevalidated?: PrevalidatedStartReplay): AcceptedRun {
    const { sessionId, requestId, userMessage, profile } = input
    const existing = this.eventLog.findRunByRequestId(sessionId, requestId)
    if (existing) {
      if (existing.attempt !== 1)
        throw new Error('Request ID was already used to retry an existing turn.')
      this.assertStartTurnReplay(existing, input)
      return { started: this.toStartedRun(existing) }
    }
    this.assertIdle(sessionId)

    const now = this.dependencies.now()
    const turnId = this.dependencies.createId()
    const runId = this.dependencies.createId()
    const turnOrdinal = this.nextTurnOrdinal(sessionId)
    if (requestId.startsWith(FOLLOW_UP_PREFIX))
      this.followUps.consume(sessionId, requestId, userMessage)
    const checkpointEventId = prevalidated
      ? prevalidated.latestCheckpointId
      : this.eventLog.checkpoints.latestId(sessionId)
    const branchId = this.eventLog.getActiveBranchId(sessionId)
    const visible = visibleMessage(userMessage)
    const userMessageJson = serializeCanonical(visible)
    const userMessageDigest = digest(userMessageJson)
    const db = this.dependencies.database.connection
    const turnTxId = beginTx(db, {
      sessionId,
      actor: this.dependencies.ownerId,
      op: 'create_turn',
      now
    })
    const userBlob = this.eventLog.blobs.putText(userMessageJson, {
      encoding: 'json',
      txId: turnTxId,
      now,
      precomputedDigest: userMessageDigest
    })
    prepareCached<[string, string, string, number, string | null, string, string, number, number]>(
      db,
      `INSERT INTO turns (
         id, session_id, branch_id, ordinal, checkpoint_event_id,
         user_message_blob_digest, user_message_digest,
         turn_context_blob_digest, turn_context_digest, created_tx, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`
    ).run(
      turnId,
      sessionId,
      branchId,
      turnOrdinal,
      checkpointEventId,
      userBlob.digest,
      userMessageDigest,
      turnTxId,
      now
    )
    const prevalidatedReplay = prevalidated
      ? {
          messages: [...prevalidated.priorMessages, toProviderReplayContext(visible)],
          checkpointCoverage: prevalidated.checkpointCoverage,
          turnContextEnd: prevalidated.priorMessages.length + 1
        }
      : undefined
    return this.insertRun(
      {
        id: runId,
        session_id: sessionId,
        turn_id: turnId,
        branch_id: branchId,
        attempt: 1,
        status: 'running'
      },
      now,
      {
        requestId,
        profile,
        userMessageBlobDigest: userBlob.digest,
        userMessageDigest,
        prevalidatedReplay
      }
    )
  }

  retry({ sessionId, requestId, userMessage, retryRunId }: RetryTurnInput): AcceptedRun {
    const existing = this.eventLog.findRunByRequestId(sessionId, requestId)
    if (existing) {
      if (existing.attempt === 1)
        throw new Error('Request ID was already used to start a new turn.')
      this.assertRetryReplay(existing, userMessage)
      if (retryRunId) {
        const expectedSourceId =
          existing.retry_source_run_id ??
          prepareCached<[string, number], { id: string }>(
            this.dependencies.database.connection,
            'SELECT id FROM runs WHERE turn_id = ? AND attempt = ?'
          ).get(existing.turn_id, existing.attempt - 1)?.id
        if (!expectedSourceId || expectedSourceId !== retryRunId)
          throw new Error('Request ID was already used with a different retry source.')
      }
      return { started: this.toStartedRun(existing) }
    }

    const failed = this.assertRetrySource(sessionId, retryRunId)
    this.assertRetryReplay(failed, userMessage)
    const runId = this.dependencies.createId()
    const now = this.dependencies.now()
    const previous = prepareCached<[string], { attempt: number }>(
      this.dependencies.database.connection,
      'SELECT COALESCE(MAX(attempt), 0) AS attempt FROM runs WHERE turn_id = ?'
    ).get(failed.turn_id)
    if (!previous) throw new Error('Run does not exist.')
    const profile = this.eventLog.getExecutionProfile(failed.id)
    const branchId = failed.branch_id ?? this.eventLog.getActiveBranchId(sessionId)
    return this.insertRun(
      {
        id: runId,
        session_id: sessionId,
        turn_id: failed.turn_id,
        branch_id: branchId,
        attempt: previous.attempt + 1,
        status: 'running'
      },
      now,
      { requestId, profile, retryRunId: failed.id }
    )
  }

  private insertRun(
    run: RunRow,
    now: number,
    request: {
      requestId: string
      profile: ExecutionProfileSnapshot
      prevalidatedReplay?: ReturnType<typeof getSessionReplay>
    } & ({ userMessageBlobDigest: string; userMessageDigest: string } | { retryRunId: string })
  ): AcceptedRun {
    const leases = this.leases
    // No active run exists (assertIdle already ran), so clear any stale run lease before acquiring.
    leases.release({ sessionId: run.session_id, leaseKind: 'run' })
    const runLease = leases.acquireOrThrow(
      {
        sessionId: run.session_id,
        leaseKind: 'run',
        ownerId: this.dependencies.ownerId,
        ttlMs: DEFAULT_RUN_LEASE_TTL_MS,
        now
      },
      'Session already has an active run.'
    )
    const branchId = run.branch_id ?? this.eventLog.getActiveBranchId(run.session_id)
    const profileJson = serializeCanonical(request.profile)
    const profileDigest = digest(profileJson)
    const retrySourceRunId = 'retryRunId' in request ? request.retryRunId : null
    const db = this.dependencies.database.connection
    prepareCached<
      [
        string,
        string,
        string,
        string,
        number,
        string,
        string | null,
        number,
        string,
        string,
        string,
        string,
        number
      ]
    >(
      db,
      `INSERT INTO runs (
         id, session_id, branch_id, turn_id, attempt, request_id, retry_source_run_id,
         status, lease_epoch, provider_id, model_id, profile_json, profile_digest,
         started_at, finished_at, failure_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, NULL, NULL)`
    ).run(
      run.id,
      run.session_id,
      branchId,
      run.turn_id,
      run.attempt,
      request.requestId,
      retrySourceRunId,
      runLease.leaseEpoch,
      request.profile.providerId,
      request.profile.modelId,
      profileJson,
      profileDigest,
      now
    )

    const startPayload: RunStartPayload =
      retrySourceRunId === null
        ? {
            attempt: run.attempt,
            profile: request.profile,
            requestId: request.requestId
          }
        : {
            attempt: run.attempt,
            profile: request.profile,
            requestId: request.requestId,
            retryRunId: retrySourceRunId
          }
    const startedNode = this.eventLog.appendNode({
      sessionId: run.session_id,
      runId: run.id,
      turnId: run.turn_id,
      kind: 'run_started',
      payloadDigest: digest(serializeCanonical(startPayload)),
      actor: this.dependencies.ownerId,
      createdAt: now
    })
    prepareCached<[number, string]>(db, 'UPDATE runs SET started_seq = ? WHERE id = ?').run(
      startedNode.sessionSequence,
      run.id
    )

    this.eventLog.recordAudit({
      txId: startedNode.txId,
      sessionId: run.session_id,
      branchId,
      runId: run.id,
      actor: this.dependencies.ownerId,
      action: 'run_started',
      targetKind: 'run',
      targetId: run.id,
      details: { attempt: run.attempt, requestId: request.requestId },
      now: startedNode.createdAt
    })

    if ('userMessageBlobDigest' in request) {
      this.eventLog.appendNode({
        sessionId: run.session_id,
        runId: run.id,
        turnId: run.turn_id,
        kind: 'user_message_recorded',
        payloadDigest: request.userMessageDigest,
        blobDigest: request.userMessageBlobDigest,
        createdAt: now
      })
    }
    this.touchSession(run.session_id)
    // Validate the pinned history before commit. A broken replay must roll back
    // the attempt and any consumed follow-up, never strand an active run.
    const replay =
      request.prevalidatedReplay ??
      getSessionReplay(this.dependencies.database, this.eventLog, this.journal, run)
    return { started: this.toStartedRun(run), replay }
  }

  finish(runId: string, outcome: RunOutcome): void {
    this.dependencies.database.transaction(() => {
      const run = this.get(runId)
      if (run.status === outcome.status && this.eventLog.isRunTerminal(runId)) return
      if (run.status !== 'running')
        throw new Error('Run already has a contradictory terminal state.')
      const db = this.dependencies.database.connection
      if (outcome.assistant) {
        const isSnapshot = outcome.status === 'failed'
        const visible = isSnapshot
          ? visibleMessage({
              ...outcome.assistant,
              metadata: { completionState: 'stopped' }
            })
          : visibleMessage(outcome.assistant)
        const messageJson = serializeCanonical(visible)
        const messageDigest = digest(messageJson)
        const now = this.dependencies.now()
        const txId = beginTx(db, {
          sessionId: run.session_id,
          actor: this.dependencies.ownerId,
          op: isSnapshot ? 'assistant_output_snapshot' : 'assistant_output_finalized',
          now
        })
        const messageBlob = this.eventLog.blobs.putText(messageJson, {
          encoding: 'json',
          txId,
          now,
          precomputedDigest: messageDigest
        })
        prepareCached<[string, string, 'snapshot' | 'finalized', string]>(
          db,
          `UPDATE runs
           SET final_message_blob_digest = ?, final_message_digest = ?, final_message_kind = ?
           WHERE id = ?`
        ).run(messageBlob.digest, messageDigest, isSnapshot ? 'snapshot' : 'finalized', runId)
        this.eventLog.appendNode({
          sessionId: run.session_id,
          runId: run.id,
          turnId: run.turn_id,
          kind: isSnapshot ? 'assistant_output_snapshot' : 'assistant_output_finalized',
          payloadDigest: messageDigest,
          blobDigest: messageBlob.digest,
          txId,
          createdAt: now
        })
      }
      this.eventLog.appendToolTraceSummary(run)
      const terminalNode =
        outcome.status === 'failed'
          ? this.eventLog.appendNode({
              sessionId: run.session_id,
              runId: run.id,
              turnId: run.turn_id,
              kind: 'run_failed',
              payloadDigest: digest(serializeCanonical(outcome.failure))
            })
          : this.eventLog.appendNode({
              sessionId: run.session_id,
              runId: run.id,
              turnId: run.turn_id,
              kind: outcome.status === 'completed' ? 'run_completed' : 'run_cancelled',
              payloadDigest: digest('{}')
            })
      this.journal.markUnsettledAsUnknown(runId, terminalNode.txId)
      this.steering.expirePending(runId, terminalNode.txId)
      this.setTerminalStatus(
        runId,
        outcome.status,
        terminalNode.sessionSequence,
        outcome.status === 'failed' ? outcome.failure : undefined
      )
      this.leases.release({
        sessionId: run.session_id,
        leaseKind: 'run',
        leaseEpoch: run.lease_epoch ?? undefined
      })
      this.eventLog.recordAudit({
        txId: terminalNode.txId,
        sessionId: run.session_id,
        branchId: terminalNode.branchId,
        runId,
        actor: this.dependencies.ownerId,
        action: `run_${outcome.status}`,
        targetKind: 'run',
        targetId: runId,
        now: terminalNode.createdAt
      })
    })
  }

  recoverInterruptedRuns(): number {
    const runningRuns = this.dependencies.database.connection
      .prepare<[], RunRow>("SELECT * FROM runs WHERE status = 'running'")
      .all()
    for (const run of runningRuns) {
      this.dependencies.database.transaction(() => {
        const terminalNode = this.eventLog.appendNode({
          sessionId: run.session_id,
          runId: run.id,
          turnId: run.turn_id,
          kind: 'run_failed',
          payloadDigest: digest(canonicalJson(interruptedFailure)),
          actor: 'recovery'
        })
        this.journal.markUnsettledAsUnknown(run.id, terminalNode.txId)
        this.steering.expirePending(run.id, terminalNode.txId)
        this.setTerminalStatus(
          run.id,
          'interrupted',
          terminalNode.sessionSequence,
          interruptedFailure
        )
        this.leases.release({ sessionId: run.session_id, leaseKind: 'run' })
        this.eventLog.recordAudit({
          txId: terminalNode.txId,
          sessionId: run.session_id,
          branchId: terminalNode.branchId,
          runId: run.id,
          actor: 'recovery',
          action: 'run_interrupted',
          targetKind: 'run',
          targetId: run.id,
          now: terminalNode.createdAt
        })
      })
    }
    this.leases.purgeExpired(this.dependencies.now())
    return runningRuns.length
  }

  private setTerminalStatus(
    runId: string,
    status: Exclude<RunRow['status'], 'running'>,
    terminalSeq: number,
    failure?: TurnFailure
  ): void {
    prepareCached<[string, number, string | null, number, string]>(
      this.dependencies.database.connection,
      'UPDATE runs SET status = ?, finished_at = ?, failure_json = ?, terminal_seq = ? WHERE id = ?'
    ).run(
      status,
      this.dependencies.now(),
      failure ? serializeCanonical(failure) : null,
      terminalSeq,
      runId
    )
  }

  getRetryProfile(sessionId: string, retryRunId?: string): ExecutionProfileSnapshot {
    return this.eventLog.getExecutionProfile(this.assertRetrySource(sessionId, retryRunId).id)
  }

  private belongsToGoal(run: RunRow): boolean {
    // A crash can leave the attempt without a run ID until goal recovery links it.
    const attempts = prepareCached<[string, string, string], { id: string; run_id: string | null }>(
      this.dependencies.database.connection,
      `SELECT a.id, a.run_id FROM goals g JOIN goal_attempts a ON a.goal_id = g.id
       WHERE g.session_id = ? AND g.branch_id = ?
         AND (a.run_id = ? OR (a.run_id IS NULL AND a.status = 'running'))`
    ).all(run.session_id, run.branch_id ?? DEFAULT_BRANCH_ID, run.id)
    return attempts.some(
      (attempt) => attempt.run_id === run.id || goalRequestId(attempt.id) === run.request_id
    )
  }

  getRecovery(sessionId: string): SessionRecovery | null {
    const row = this.eventLog.findLatestRunByStartOrder(sessionId)
    if (!row || (row.status !== 'failed' && row.status !== 'interrupted')) return null
    const unknown = this.journal.hasUnknown(row.turn_id)
    if (!unknown) this.journal.verifyTurnSettlementDigests(row.turn_id)
    const recovery: SessionRecovery = {
      runId: row.id,
      turnId: row.turn_id,
      status: row.status,
      failure: row.failure_json ? JSON.parse(row.failure_json) : interruptedFailure,
      canRetry: !unknown
    }
    if (unknown) {
      recovery.blockedReason = UNKNOWN_TOOL_OUTCOME_MESSAGE
    } else if (this.belongsToGoal(row)) {
      recovery.canRetry = false
      recovery.retryVia = 'goals'
      recovery.blockedReason =
        'Open Session controls and run this report again from Goals to keep its read-only limits.'
    }
    return SessionRecoverySchema.parse(recovery)
  }

  private assertRetrySource(sessionId: string, retryRunId?: string): RunRow {
    const recovery = this.getRecovery(sessionId)
    if (!recovery || (retryRunId && recovery.runId !== retryRunId))
      throw new Error('Retry requires the latest failed or interrupted attempt in this session.')
    if (!recovery.canRetry) throw new Error(recovery.blockedReason)
    this.assertIdle(sessionId)
    return this.get(recovery.runId)
  }

  private assertStartTurnReplay(run: RunRow, input: StartTurnInput): void {
    const storedMessage = this.eventLog.getTurnUserMessage(run.turn_id)
    const storedProfile = this.eventLog.getExecutionProfile(run.id)
    if (
      serializeCanonical(storedMessage) !== serializeCanonical(visibleMessage(input.userMessage)) ||
      serializeCanonical(storedProfile) !== serializeCanonical(input.profile)
    ) {
      throw new Error('Request ID was already used with different turn input.')
    }
  }

  private assertRetryReplay(run: RunRow, userMessage: ChatMessage): void {
    if (
      serializeCanonical(this.eventLog.getTurnUserMessage(run.turn_id)) !==
      serializeCanonical(visibleMessage(userMessage))
    ) {
      throw new Error('Request ID was already used with a different user message.')
    }
  }

  private toStartedRun(run: RunRow): StartedRun {
    return {
      runId: run.id,
      turnId: run.turn_id,
      shouldGenerateTitle: this.eventLog.shouldGenerateTitle(run),
      profile: this.eventLog.getExecutionProfile(run.id)
    }
  }

  private nextTurnOrdinal(sessionId: string): number {
    const row = prepareCached<[string], { ordinal: number }>(
      this.dependencies.database.connection,
      'SELECT COALESCE(MAX(ordinal), 0) AS ordinal FROM turns WHERE session_id = ?'
    ).get(sessionId)
    return (row?.ordinal ?? 0) + 1
  }

  private touchSession(id: string): void {
    const now = this.dependencies.now()
    prepareCached<[number, number, string]>(
      this.dependencies.database.connection,
      'UPDATE sessions SET updated_at = ?, last_activity_at = ? WHERE id = ?'
    ).run(now, now, id)
  }
}

export type { PrevalidatedStartReplay, RetryTurnInput, RunOutcome, StartedRun, StartTurnInput }
export { SessionRuns }
