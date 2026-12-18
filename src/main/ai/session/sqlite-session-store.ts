import type { ChatProviderMessage } from '@mico/ai-providers'
import type {
  ChatMessage,
  ExecutionProfileSnapshot,
  PersistedSession,
  SessionSummary,
  SteeringReceipt
} from '@mico/coding-agent/contracts'
import { SessionDatabase } from '@main/data/sessions/database'
import {
  FOLLOW_UP_PREFIX,
  type FollowUp,
  type FollowUpRequest
} from '@shared/ipc/schemas/follow-ups'
import { SessionFollowUps } from './follow-ups'
import {
  getSessionCacheDiagnostics,
  getSessionDiagnostics,
  type SessionTokenCacheSummary
} from './diagnostics'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import type { TaskProgress } from '@mico/coding-agent'
import type { ToolExecutionTrace } from '@mico/agent-core'
import type {
  SessionStore,
  PendingTurnContext,
  TurnRunHandle as AgentTurnHandle
} from '@mico/coding-agent'
import {
  type CompactionNotice,
  CompactionNoticeSchema,
  ContextCheckpointSchema
} from './journal/checkpoints'
import { canonicalJson } from '@main/data/canonical-json'
import { type ProviderUserMessage, parseTurnContext, SessionEventLog } from './journal/event-log'
import { getSessionReplay } from './journal/replay'
import { SessionToolJournal } from './journal/tool-journal'
import { SessionSteering } from './journal/steering'
import { type AgentStep, sanitizeAgentStep } from './journal/transcript'

import {
  type RetryTurnInput,
  type RunOutcome,
  SessionRuns,
  type StartedRun,
  type StartTurnInput
} from './runs'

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
}

class SqliteSessionStore implements SessionStore {
  private readonly dependencies: {
    database: SessionDatabase
    createId: () => string
    now: () => number
  }
  private readonly assertSessionIdle?: (sessionId: string) => void
  private readonly onSessionDeleted?: (sessionId: string) => void
  private readonly eventLog: SessionEventLog
  private readonly journal: SessionToolJournal
  private readonly followUps: SessionFollowUps
  private readonly steering: SessionSteering
  private readonly runs: SessionRuns
  /**
   * Sessions whose summary operation currently owns the per-session gate. The
   * active-run gate stays authoritative in the database; this in-memory set
   * only keeps delete and a second summary from contending with one running
   * summary in this process.
   */
  private readonly activeCompactions = new Set<string>()

  constructor({
    database,
    createId = () => crypto.randomUUID(),
    now = () => Date.now(),
    assertSessionIdle,
    onSessionDeleted
  }: SqliteSessionStoreDependencies) {
    this.dependencies = { database, createId, now }
    this.assertSessionIdle = assertSessionIdle
    this.onSessionDeleted = onSessionDeleted
    this.eventLog = new SessionEventLog(this.dependencies)
    this.journal = new SessionToolJournal(database, this.eventLog)
    this.followUps = new SessionFollowUps(database, this.eventLog)
    this.steering = new SessionSteering(database, this.eventLog)
    this.runs = new SessionRuns(this.dependencies, this.eventLog, this.journal, this.followUps)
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
    this.dependencies.database.connection
      .prepare(
        `INSERT INTO sessions (id, title, project_id, cwd, default_execution_profile_json, created_at, updated_at, last_activity_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        title,
        projectId,
        cwd,
        defaultProfile ? canonicalJson(defaultProfile) : null,
        now,
        now,
        now
      )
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

  loadSession(sessionId: string): PersistedSession & { followUps?: FollowUp[] } {
    const session = this.findSession(sessionId)
    const followUps = this.followUps.list(sessionId)
    const steering = this.steering.list(sessionId)
    const loaded: PersistedSession & { followUps?: FollowUp[] } = {
      ...toSessionSummary(session),
      messages: this.eventLog.getTranscript(sessionId),
      recovery: this.runs.getRecovery(sessionId)
    }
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
      const recovery = this.runs.getRecovery(input.sessionId)
      if (recovery && !recovery.canRetry) throw new Error(recovery.blockedReason)
      return { checkpointEventId: this.eventLog.checkpoints.accept(input.sessionId, payload) }
    })
  }

  /** Acquires the summary gate before any asynchronous provider work. */
  beginCompaction(sessionId: string): void {
    this.findSession(sessionId)
    this.runs.assertIdle(sessionId)
    if (this.activeCompactions.has(sessionId))
      throw new Error('A summary is already running for this session.')
    this.activeCompactions.add(sessionId)
  }

  private assertNoCompaction(sessionId: string): void {
    if (this.activeCompactions.has(sessionId))
      throw new Error(
        'A summary is running for this session. Wait for it to finish or cancel it before sending.'
      )
  }

  /** Releases the per-session summary gate; safe to call when nothing is held. */
  endCompaction(sessionId: string): void {
    this.activeCompactions.delete(sessionId)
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
      this.assertSessionIdle?.(sessionId)
      if (this.activeCompactions.has(sessionId))
        throw new Error('A summary is running for this session.')
      this.runs.assertIdle(sessionId, 'Session has an active run.')
      const result = this.dependencies.database.connection
        .prepare('DELETE FROM sessions WHERE id = ?')
        .run(sessionId)
      if (!result.changes) throw new Error('Session does not exist.')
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
      return this.runs.start(request.input)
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
        }),
      contextMessages: this.eventLog.getTurnContext(started.turnId),
      recordContext: (messages) => this.recordTurnContext(runId, messages),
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
  created_at: number
  updated_at: number
  last_activity_at: number
}
function toSessionSummary(row: SessionRow): SessionSummary {
  // SAFETY: default profiles are serialized by canonicalJson from an ExecutionProfileSnapshot.
  return {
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
}

export type {
  ExecutionProfileSnapshot,
  PersistedSession,
  SqliteSessionStoreDependencies,
  SessionSummary,
  StartedRun,
  TurnRunHandle
}
export { SqliteSessionStore }
