import type { SessionDatabase } from '@main/data/sessions/database'
import {
  type ChatMessage,
  type ExecutionProfileSnapshot,
  type SessionRecovery,
  SessionRecoverySchema,
  type TurnFailure
} from '@mico/coding-agent/contracts'
import { FOLLOW_UP_PREFIX } from '@shared/ipc/schemas/follow-ups'
import { canonicalJson } from '@main/data/canonical-json'
import type { RunRow, SessionEventLog } from './journal/event-log'
import { getSessionReplay } from './journal/replay'
import type { SessionToolJournal } from './journal/tool-journal'
import { visibleMessage } from './journal/transcript'
import type { SessionFollowUps } from './follow-ups'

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
    },
    private readonly eventLog: SessionEventLog,
    private readonly journal: SessionToolJournal,
    private readonly followUps: SessionFollowUps
  ) {}

  get(id: string): RunRow {
    const row = this.dependencies.database.connection
      .prepare<[string], RunRow>('SELECT * FROM runs WHERE id = ?')
      .get(id)
    if (!row) throw new Error('Run does not exist.')
    return row
  }

  assertIdle(sessionId: string, message = 'Session already has an active run.'): void {
    const active = this.dependencies.database.connection
      .prepare("SELECT id FROM runs WHERE session_id = ? AND status = 'running'")
      .get(sessionId)
    if (active) throw new Error(message)
  }

  /** Start and retry run inside the session admission transaction. */
  start(input: StartTurnInput): AcceptedRun {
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
    const checkpointEventId = this.eventLog.checkpoints.latestId(sessionId)
    this.dependencies.database.connection
      .prepare(
        'INSERT INTO turns (id, session_id, ordinal, created_at, checkpoint_event_id) VALUES (?, ?, ?, ?, ?)'
      )
      .run(turnId, sessionId, turnOrdinal, now, checkpointEventId)
    return this.insertRun(
      { id: runId, session_id: sessionId, turn_id: turnId, attempt: 1, status: 'running' },
      now,
      { requestId, profile, userMessage }
    )
  }

  retry({ sessionId, requestId, userMessage, retryRunId }: RetryTurnInput): AcceptedRun {
    const existing = this.eventLog.findRunByRequestId(sessionId, requestId)
    if (existing) {
      if (existing.attempt === 1)
        throw new Error('Request ID was already used to start a new turn.')
      this.assertRetryReplay(existing, userMessage)
      if (retryRunId) {
        const source = this.dependencies.database.connection
          .prepare('SELECT id FROM runs WHERE turn_id = ? AND attempt = ?')
          .get(existing.turn_id, existing.attempt - 1)
        // SAFETY: the fixed SELECT returns only the source run identity.
        if (!source || (source as { id: string }).id !== retryRunId)
          throw new Error('Request ID was already used with a different retry source.')
      }
      return { started: this.toStartedRun(existing) }
    }

    const failed = this.assertRetrySource(sessionId, retryRunId)
    this.assertRetryReplay(failed, userMessage)
    const runId = this.dependencies.createId()
    const now = this.dependencies.now()
    const previous = this.dependencies.database.connection
      .prepare<[string], { attempt: number }>(
        'SELECT COALESCE(MAX(attempt), 0) AS attempt FROM runs WHERE turn_id = ?'
      )
      .get(failed.turn_id)
    if (!previous) throw new Error('Run does not exist.')
    const profile = this.eventLog.getExecutionProfile(failed.id)
    return this.insertRun(
      {
        id: runId,
        session_id: sessionId,
        turn_id: failed.turn_id,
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
    request: { requestId: string; profile: ExecutionProfileSnapshot } & (
      | { userMessage: ChatMessage }
      | { retryRunId: string }
    )
  ): AcceptedRun {
    this.dependencies.database.connection
      .prepare(`INSERT INTO runs (id, session_id, turn_id, attempt, status, started_at, finished_at, failure_json)
        VALUES (?, ?, ?, ?, 'running', ?, NULL, NULL)`)
      .run(run.id, run.session_id, run.turn_id, run.attempt, now)
    this.eventLog.appendEvent(run, 'run_started', {
      attempt: run.attempt,
      profile: request.profile,
      requestId: request.requestId,
      retryRunId: 'retryRunId' in request ? request.retryRunId : undefined
    })
    if ('userMessage' in request) {
      this.eventLog.appendEvent(run, 'user_message_recorded', {
        message: visibleMessage(request.userMessage)
      })
    }
    this.touchSession(run.session_id)
    // Validate the pinned history before commit. A broken replay must roll back
    // the attempt and any consumed follow-up, never strand an active run.
    const replay = getSessionReplay(this.dependencies.database, this.eventLog, this.journal, run)
    return { started: this.toStartedRun(run), replay }
  }

  finish(runId: string, outcome: RunOutcome): void {
    this.dependencies.database.transaction(() => {
      const run = this.get(runId)
      if (run.status === outcome.status && this.eventLog.findTerminalEvent(runId)) return
      if (run.status !== 'running')
        throw new Error('Run already has a contradictory terminal state.')
      if (outcome.assistant) {
        if (outcome.status === 'failed') {
          this.eventLog.appendEvent(run, 'assistant_output_snapshot', {
            message: visibleMessage({
              ...outcome.assistant,
              metadata: { completionState: 'stopped' }
            })
          })
        } else {
          this.eventLog.appendEvent(run, 'assistant_output_finalized', {
            message: visibleMessage(outcome.assistant)
          })
        }
      }
      this.eventLog.appendToolTraceSummary(run)
      if (outcome.status === 'failed') this.eventLog.appendEvent(run, 'run_failed', outcome.failure)
      else
        this.eventLog.appendEvent(
          run,
          outcome.status === 'completed' ? 'run_completed' : 'run_cancelled',
          {}
        )
      this.setTerminalStatus(
        runId,
        outcome.status,
        outcome.status === 'failed' ? outcome.failure : undefined
      )
    })
  }

  recoverInterruptedRuns(): number {
    const runningRuns = this.dependencies.database.connection
      .prepare<[], RunRow>("SELECT * FROM runs WHERE status = 'running'")
      .all()
    for (const run of runningRuns) {
      this.dependencies.database.transaction(() => {
        this.eventLog.appendEvent(run, 'run_failed', interruptedFailure)
        this.setTerminalStatus(run.id, 'interrupted', interruptedFailure)
      })
    }
    return runningRuns.length
  }

  private setTerminalStatus(
    runId: string,
    status: Exclude<RunRow['status'], 'running'>,
    failure?: TurnFailure
  ): void {
    this.dependencies.database.connection
      .prepare('UPDATE runs SET status = ?, finished_at = ?, failure_json = ? WHERE id = ?')
      .run(status, this.dependencies.now(), failure ? canonicalJson(failure) : null, runId)
  }

  getRetryProfile(sessionId: string, retryRunId?: string): ExecutionProfileSnapshot {
    return this.eventLog.getExecutionProfile(this.assertRetrySource(sessionId, retryRunId).id)
  }

  getRecovery(sessionId: string): SessionRecovery | null {
    const row = this.eventLog.findLatestRunByStartOrder(sessionId)
    if (!row || (row.status !== 'failed' && row.status !== 'interrupted')) return null
    const unknown = this.journal.hasUnknown(row.turn_id)
    return SessionRecoverySchema.parse({
      runId: row.id,
      turnId: row.turn_id,
      status: row.status,
      failure: row.failure_json ? JSON.parse(row.failure_json) : interruptedFailure,
      canRetry: !unknown,
      blockedReason: unknown ? UNKNOWN_TOOL_OUTCOME_MESSAGE : undefined
    })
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
      canonicalJson(storedMessage) !== canonicalJson(visibleMessage(input.userMessage)) ||
      canonicalJson(storedProfile) !== canonicalJson(input.profile)
    ) {
      throw new Error('Request ID was already used with different turn input.')
    }
  }

  private assertRetryReplay(run: RunRow, userMessage: ChatMessage): void {
    if (
      canonicalJson(this.eventLog.getTurnUserMessage(run.turn_id)) !==
      canonicalJson(visibleMessage(userMessage))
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
    // SAFETY: the aggregate query always returns one numeric row.
    const row = this.dependencies.database.connection
      .prepare('SELECT COALESCE(MAX(ordinal), 0) AS ordinal FROM turns WHERE session_id = ?')
      // SAFETY: schema-owned event writers and fixed SQL columns establish this stored row shape.
      .get(sessionId) as { ordinal: number }
    return row.ordinal + 1
  }

  private touchSession(id: string): void {
    const now = this.dependencies.now()
    this.dependencies.database.connection
      .prepare('UPDATE sessions SET updated_at = ?, last_activity_at = ? WHERE id = ?')
      .run(now, now, id)
  }
}

export type { RetryTurnInput, RunOutcome, StartedRun, StartTurnInput }
export { SessionRuns }
