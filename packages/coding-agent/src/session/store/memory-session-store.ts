import {
  type ChatMessage,
  type ExecutionProfileSnapshot,
  matchesTurnSource,
  type SessionSummary,
  type SteeringReceipt,
  type TaskProgress
} from '@mico/protocol/schemas'
import { toProviderReplayContext } from '../../context/assembly/provider-messages'
import type {
  CheckpointReference,
  CheckpointSource,
  CompactionNoticeReason,
  ObservationBackingStore,
  PendingTurnContext,
  SessionStore,
  StoredContextFold,
  StoredSessionConstraint,
  StoredSessionTaint,
  StoredSessionTaintUpdate,
  TurnRunHandle
} from '../../ports/session-store'
import { type BranchOptions, SessionTree } from '../tree/session-tree'
import {
  commitContextCheckpoint,
  findBoundaryBySequence,
  getCompactionSource,
  getLatestCheckpointCoverage,
  hydrateBoundariesFromTree,
  recordCompactionNotice
} from './compaction'
import { InMemoryObservationBackingStore } from './observation-backing'
import {
  applySteering,
  buildRunReplay,
  commitTurnToTree,
  expirePendingSteering,
  hasUnknownToolOutcomes,
  hasUnsettledToolOutcomes,
  readCheckpointTaskProgress,
  readTaskProgress,
  receiveSteering,
  recordContinuationPrompt,
  recordModelStep,
  recordToolExecutionSettled,
  recordToolExecutionStarted,
  recordTurnContext
} from './run-journal'
import {
  type AcceptedContextCheckpoint,
  type CompactionNoticeRecord,
  type CreateSessionInput,
  canonicalJson,
  cloneSummary,
  createInitialSessionTaint,
  DEFAULT_SESSION_TITLE,
  flushSession,
  type InMemorySessionStoreOptions,
  persistTreeEntry,
  type RunRecord,
  requireRun,
  requireTurn,
  type SessionRecord,
  type SessionSensitivityTier,
  type StoredAuthorizationAuditEntry,
  type TurnRecord,
  touchSession,
  UNKNOWN_TOOL_OUTCOME_MESSAGE
} from './types'

const SENSITIVITY_TIER_RANK = {
  none: 0,
  workspace_source: 1,
  sensitive_secret: 2
} as const satisfies Readonly<Record<SessionSensitivityTier, number>>

function maxSensitivityTier(
  left: SessionSensitivityTier,
  right: SessionSensitivityTier
): SessionSensitivityTier {
  return SENSITIVITY_TIER_RANK[right] > SENSITIVITY_TIER_RANK[left] ? right : left
}

class InMemorySessionStore implements SessionStore {
  private readonly createId: () => string
  private readonly now: () => number
  private readonly sessions = new Map<string, SessionRecord>()

  constructor(options: InMemorySessionStoreOptions = {}) {
    this.createId = options.createId ?? (() => crypto.randomUUID())
    this.now = options.now ?? (() => Date.now())
  }

  createSession(input: CreateSessionInput = {}): SessionSummary {
    const existingTree = input.jsonlStore?.tree ?? input.tree
    const id = input.id ?? existingTree?.header.id ?? this.createId()
    if (this.sessions.has(id)) {
      throw new Error(`Session already exists: ${id}`)
    }
    const createdAt = existingTree?.header.createdAt ?? this.now()
    const title = input.title ?? existingTree?.header.title ?? DEFAULT_SESSION_TITLE
    const cwd = input.cwd !== undefined ? input.cwd : (existingTree?.header.cwd ?? null)
    const projectId = input.projectId ?? null
    const defaultProfile = input.defaultProfile ? { ...input.defaultProfile } : null

    const summary: SessionSummary = {
      id,
      title,
      projectId,
      cwd,
      defaultProfile,
      createdAt,
      updatedAt: createdAt,
      lastActivityAt: createdAt
    }

    const tree =
      existingTree ??
      new SessionTree({
        id,
        cwd,
        title,
        createdAt,
        createId: this.createId,
        now: this.now
      })

    const session: SessionRecord = {
      summary,
      tree,
      jsonlStore: input.jsonlStore,
      persistenceQueue: Promise.resolve(),
      pendingPersistenceError: null,
      nextSequence: 0,
      nextTurnOrdinal: 0,
      activeRunId: null,
      isCompacting: false,
      turns: new Map(),
      runs: new Map(),
      runsByRequestId: new Map(),
      orderedRunIds: [],
      steeringReceipts: [],
      steeringById: new Map(),
      steeringAppliedEntryIds: new Set(),
      compactionBoundaries: [],
      checkpointCoverageByEntryId: new Map(),
      compactionNotices: [],
      taint: createInitialSessionTaint(),
      constraints: [],
      contextFolds: [],
      authorizationAudit: [],
      observationStore: new InMemoryObservationBackingStore()
    }
    hydrateBoundariesFromTree(session)
    this.sessions.set(id, session)

    return cloneSummary(summary)
  }

  getTree(sessionId: string): SessionTree {
    return this.requireSession(sessionId).tree
  }

  getDisplayMessages(sessionId: string): ChatMessage[] {
    const session = this.requireSession(sessionId)
    const messages: ChatMessage[] = []
    for (const entry of session.tree.getBranch()) {
      if (entry.type === 'message' && entry.displayMessage !== undefined) {
        messages.push(structuredClone(entry.displayMessage))
      }
    }
    return messages
  }

  listSessions(): SessionSummary[] {
    return [...this.sessions.values()]
      .sort((a, b) => b.summary.lastActivityAt - a.summary.lastActivityAt)
      .map((session) => cloneSummary(session.summary))
  }

  branchSession(sessionId: string, entryId: string | null, options?: BranchOptions): void {
    const session = this.requireSession(sessionId)
    this.assertSessionIdle(session)
    session.observationStore.clear()
    const summary = session.tree.branch(entryId, options)
    if (summary) persistTreeEntry(session, summary)
    session.summary.updatedAt = this.now()
  }

  async labelSession(sessionId: string, entryId: string, label: string): Promise<void> {
    const session = this.requireSession(sessionId)
    if (session.jsonlStore) {
      await this.flush(sessionId)
      await session.jsonlStore.appendLabel(entryId, label)
    } else {
      session.tree.appendLabel(entryId, label)
    }
    session.summary.updatedAt = this.now()
  }

  async flush(sessionId?: string): Promise<void> {
    if (sessionId !== undefined) {
      const session = this.sessions.get(sessionId)
      if (!session) return
      await flushSession(session)
      return
    }
    for (const session of this.sessions.values()) {
      await flushSession(session)
    }
  }

  resetSession(
    sessionId: string,
    options?: { id?: string; cwd?: string | null; preserveId?: boolean }
  ): string {
    const session = this.requireSession(sessionId)
    this.assertSessionIdle(session)
    const nextId = options?.preserveId ? sessionId : (options?.id ?? this.createId())
    const cwd = options?.cwd !== undefined ? options.cwd : (session.summary.cwd ?? null)
    const timestamp = this.now()

    if (session.jsonlStore) {
      session.tree.branch(null)
    } else {
      session.tree = new SessionTree({
        id: nextId,
        cwd,
        title: DEFAULT_SESSION_TITLE,
        createdAt: timestamp,
        createId: this.createId,
        now: this.now
      })
    }

    session.nextSequence = 0
    session.nextTurnOrdinal = 0
    session.turns.clear()
    session.runs.clear()
    session.runsByRequestId.clear()
    session.orderedRunIds.length = 0
    session.steeringReceipts.length = 0
    session.steeringById.clear()
    session.steeringAppliedEntryIds.clear()
    session.compactionBoundaries.length = 0
    session.checkpointCoverageByEntryId.clear()
    session.compactionNotices.length = 0
    session.taint = createInitialSessionTaint()
    session.constraints.length = 0
    session.contextFolds.length = 0
    session.authorizationAudit.length = 0
    session.observationStore.clear()
    session.summary.title = DEFAULT_SESSION_TITLE
    session.summary.cwd = cwd
    session.summary.updatedAt = timestamp
    session.summary.lastActivityAt = timestamp

    if (nextId !== sessionId && !session.jsonlStore) {
      this.sessions.delete(sessionId)
      session.summary.id = nextId
      this.sessions.set(nextId, session)
    }
    return session.summary.id
  }

  getSteeringReceipts(sessionId: string): SteeringReceipt[] {
    return this.requireSession(sessionId).steeringReceipts.map((receipt) => ({ ...receipt }))
  }

  getCompactionNotices(sessionId: string): CompactionNoticeRecord[] {
    return this.requireSession(sessionId).compactionNotices.map((notice) => ({ ...notice }))
  }

  getAuthorizationAudit(sessionId: string): readonly StoredAuthorizationAuditEntry[] {
    return this.requireSession(sessionId).authorizationAudit.map((entry) => ({ ...entry }))
  }

  getObservationBackingStore(sessionId: string): ObservationBackingStore {
    return this.requireSession(sessionId).observationStore
  }

  readSessionTaint(sessionId: string): StoredSessionTaint | null {
    const session = this.sessions.get(sessionId)
    if (!session) return null
    return { ...session.taint }
  }

  recordSessionTaint(sessionId: string, update: StoredSessionTaintUpdate): void {
    const session = this.requireSession(sessionId)
    const current = session.taint
    const requestedTier = update.sensitivityTier
    const privateBit =
      update.privateDataRead === true || (requestedTier !== undefined && requestedTier !== 'none')
    const untrustedBit = update.untrustedExternalIngested === true

    const nextPrivate = current.privateDataRead || privateBit
    const nextUntrusted = current.untrustedExternalIngested || untrustedBit
    const nextTier = requestedTier
      ? maxSensitivityTier(current.sensitivityTier, requestedTier)
      : current.sensitivityTier

    const newlyTainted =
      nextPrivate !== current.privateDataRead ||
      nextUntrusted !== current.untrustedExternalIngested ||
      SENSITIVITY_TIER_RANK[nextTier] > SENSITIVITY_TIER_RANK[current.sensitivityTier]

    const incomingTurnId = update.taintedTurnId?.trim() || null
    // Mirror AuthorizationLedger.recordSessionTaint: never re-attribute prior-turn
    // untrusted ingestion to a later turn that did not actively ingest untrusted data,
    // while refreshing taintedTurnId when a later turn actively ingests untrusted data.
    const preservesStaleUntrusted = current.untrustedExternalIngested && !untrustedBit
    const untrustedRefreshed =
      untrustedBit && incomingTurnId !== null && incomingTurnId !== current.taintedTurnId

    const nextTaintedTurnId =
      incomingTurnId !== null &&
      !preservesStaleUntrusted &&
      (newlyTainted || untrustedRefreshed || current.taintedTurnId === null)
        ? incomingTurnId
        : current.taintedTurnId

    session.taint = {
      privateDataRead: nextPrivate,
      untrustedExternalIngested: nextUntrusted,
      sensitivityTier: nextTier,
      taintedTurnId: nextTaintedTurnId
    }
  }

  recordAuthorizationDecision(input: StoredAuthorizationAuditEntry): void {
    const session = this.sessions.get(input.sessionId)
    if (!session) return
    session.authorizationAudit.push({ ...input })
  }

  hasUnsettledToolOutcomes(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    return hasUnsettledToolOutcomes(session)
  }

  listConstraints(sessionId: string): readonly StoredSessionConstraint[] {
    const session = this.sessions.get(sessionId)
    if (!session) return []
    return session.constraints.map((entry) => ({ ...entry }))
  }

  recordConstraint(input: {
    sessionId: string
    kind?: string
    content: string
    scope?: string
  }): void {
    const session = this.requireSession(input.sessionId)
    const kind = input.kind ?? 'constraint'
    const normalized = input.content.trim()
    if (!normalized) return
    const existing = session.constraints.find(
      (item) => item.kind === kind && item.content === normalized
    )
    if (existing) return
    session.constraints.push({
      id: this.createId(),
      kind,
      content: normalized
    })
  }

  listContextFolds(sessionId: string): readonly StoredContextFold[] {
    const session = this.sessions.get(sessionId)
    if (!session) return []
    return session.contextFolds.map((entry) => ({
      ...entry,
      retainedHandles: entry.retainedHandles ? [...entry.retainedHandles] : undefined
    }))
  }

  resolveFoldSequenceRange(
    sessionId: string,
    _coveredToolCallIds?: readonly string[]
  ): { startSequence: number; endSequence: number } | null {
    const session = this.sessions.get(sessionId)
    if (!session) return null
    const latest = Math.max(1, session.nextSequence, getLatestCheckpointCoverage(session))
    return { startSequence: latest, endSequence: latest }
  }

  recordContextFold(input: {
    sessionId: string
    startSequence: number
    endSequence: number
    summary: string
    retainedHandles?: readonly string[]
    estimatedSavedTokens?: number
  }): void {
    const session = this.requireSession(input.sessionId)
    const fold: StoredContextFold = {
      id: this.createId(),
      summary: input.summary,
      startSequence: input.startSequence,
      endSequence: input.endSequence,
      retainedHandles: input.retainedHandles !== undefined ? [...input.retainedHandles] : undefined,
      estimatedSavedTokens: input.estimatedSavedTokens
    }
    session.contextFolds.push(fold)
  }

  readTaskProgress(sessionId: string): TaskProgress | null {
    return readTaskProgress(this.requireSession(sessionId))
  }

  previewTurn(input: Parameters<SessionStore['previewTurn']>[0]): PendingTurnContext {
    const { requestId, userMessage } = input
    const session = this.sessionForTurn(input)
    const existingRunId = session.runsByRequestId.get(requestId)
    if (existingRunId !== undefined) {
      const existingRun = requireRun(session, existingRunId)
      const turn = requireTurn(session, existingRun.turnId)
      const replay = buildRunReplay(session, turn, existingRun)
      return {
        cwd: session.summary.cwd ?? null,
        projectId: session.summary.projectId ?? null,
        replayMessages: replay.messages,
        contextMessages: turn.contextMessages ? structuredClone(turn.contextMessages) : undefined,
        existing: true,
        profile: { ...existingRun.profile }
      }
    }

    return {
      cwd: session.summary.cwd ?? null,
      projectId: session.summary.projectId ?? null,
      replayMessages: [...session.tree.buildReplayMessages(), toProviderReplayContext(userMessage)],
      contextMessages: undefined,
      existing: false,
      profile: undefined
    }
  }

  beginTurn(input: Parameters<SessionStore['beginTurn']>[0]): TurnRunHandle {
    const session = this.sessionForTurn(input)
    if (session.isCompacting) {
      throw new Error(
        'A summary is running for this session. Wait for it to finish or cancel it before sending.'
      )
    }
    const existing = session.runsByRequestId.get(input.requestId)
    if (existing !== undefined) {
      const { status } = requireRun(session, existing)
      if (status === 'running') throw new Error('Request ID is already in use.')
      throw new Error(`Request ID was already used by a ${status} run.`)
    }

    const { source } = input
    const run =
      source?.kind === 'retry'
        ? this.startRetryRun(session, input.requestId, input.userMessage, source.runId)
        : this.startNewRun(session, input.requestId, input.userMessage, input.profile)

    const turn = requireTurn(session, run.turnId)
    const replay = buildRunReplay(session, turn, run)
    const cwd = session.summary.cwd ?? null
    const projectId = session.summary.projectId ?? null
    const checkpointTaskProgress =
      cwd !== null && turn.pinnedCheckpointCoverage > 0
        ? readCheckpointTaskProgress(
            session,
            turn,
            run,
            findBoundaryBySequence(session, turn.pinnedCheckpointCoverage)
          )
        : null

    return {
      turnId: run.turnId,
      runId: run.id,
      cwd,
      projectId,
      replayMessages: replay.messages,
      contextMessages: turn.contextMessages ? structuredClone(turn.contextMessages) : undefined,
      turnContextEnd: replay.turnContextEnd,
      profile: { ...run.profile },
      checkpointTaskProgress,
      shouldGenerateTitle: turn.ordinal === 1 && session.summary.title === DEFAULT_SESSION_TITLE,
      steering: {
        receive: (request) => receiveSteering(session, run, turn, request),
        apply: (ids) => applySteering(session, run, ids)
      },
      recordModelStep: (step) => recordModelStep(run, step),
      recordToolExecutionStarted: (execution) => recordToolExecutionStarted(run, execution),
      recordToolExecutionSettled: (execution) => recordToolExecutionSettled(run, execution),
      recordContinuationPrompt: (continuation) => recordContinuationPrompt(run, continuation),
      recordContext: (messages) => recordTurnContext(turn, run, messages),
      complete: (assistant) => this.completeRun(session, turn, run, assistant),
      fail: () => this.failRun(session, run),
      cancel: (assistant) => this.cancelRun(session, turn, run, assistant)
    }
  }

  getRetryProfile(sessionId: string, retryRunId: string): ExecutionProfileSnapshot {
    const session = this.requireSession(sessionId)
    return { ...this.assertRetrySource(session, retryRunId).profile }
  }

  getDefaultProfile(sessionId: string): ExecutionProfileSnapshot | null {
    const profile = this.requireSession(sessionId).summary.defaultProfile
    return profile ? { ...profile } : null
  }

  updateDefaultProfile(sessionId: string, profile: ExecutionProfileSnapshot): void {
    const session = this.requireSession(sessionId)
    session.summary.defaultProfile = { ...profile }
    session.summary.updatedAt = this.now()
  }

  updateDefaultProfileIfCurrent(
    sessionId: string,
    expected: ExecutionProfileSnapshot | null,
    profile: ExecutionProfileSnapshot
  ): void {
    const session = this.requireSession(sessionId)
    if (canonicalJson(session.summary.defaultProfile) !== canonicalJson(expected)) return
    session.summary.defaultProfile = { ...profile }
    session.summary.updatedAt = this.now()
  }

  renameSessionIfCurrentTitle(
    sessionId: string,
    currentTitle: string,
    title: string
  ): SessionSummary | null {
    const session = this.requireSession(sessionId)
    if (session.summary.title !== currentTitle) return null
    session.summary.title = title
    session.summary.updatedAt = this.now()
    return cloneSummary(session.summary)
  }

  beginCompaction(sessionId: string): void {
    const session = this.requireSession(sessionId)
    if (session.activeRunId !== null) {
      throw new Error('Session already has an active run.')
    }
    if (session.isCompacting) {
      throw new Error('A summary is already running for this session.')
    }
    session.isCompacting = true
  }

  beginMidTurnCompaction(sessionId: string): void {
    const session = this.requireSession(sessionId)
    if (session.isCompacting) {
      throw new Error('A summary is already running for this session.')
    }
    if (hasUnsettledToolOutcomes(session)) {
      throw new Error(UNKNOWN_TOOL_OUTCOME_MESSAGE)
    }
    session.isCompacting = true
  }

  endCompaction(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session) session.isCompacting = false
  }

  getLatestCheckpointCoverage(sessionId: string): number {
    return getLatestCheckpointCoverage(this.requireSession(sessionId))
  }

  getCompactionSource(
    sessionId: string,
    options?: { beforeSequence: number }
  ): CheckpointSource | null {
    return getCompactionSource(this.requireSession(sessionId), options)
  }

  acceptContextCheckpoint(
    input: CheckpointReference & {
      summary: string
      trigger: 'manual' | 'auto'
    }
  ): AcceptedContextCheckpoint {
    const session = this.requireSession(input.sessionId)
    if (session.activeRunId !== null) {
      throw new Error('Session already has an active run.')
    }
    return commitContextCheckpoint(session, input, false, this.now)
  }

  acceptMidTurnContextCheckpoint(
    input: CheckpointReference & {
      summary: string
      trigger: 'manual' | 'auto'
    }
  ): AcceptedContextCheckpoint {
    const session = this.requireSession(input.sessionId)
    return commitContextCheckpoint(session, input, true, this.now)
  }

  recordCompactionNotice(
    input: CheckpointReference & {
      reason: CompactionNoticeReason
      message: string
    }
  ): void {
    recordCompactionNotice(this.requireSession(input.sessionId), input, this.now)
  }

  private sessionForTurn(input: Parameters<SessionStore['previewTurn']>[0]): SessionRecord {
    if (input.source?.kind === 'queued' || !matchesTurnSource(input)) {
      throw new Error('Queued turns require a follow-up store.')
    }
    return this.requireSession(input.sessionId)
  }

  private assertSessionIdle(session: SessionRecord): void {
    if (session.activeRunId !== null) {
      throw new Error('Session already has an active run.')
    }
    if (session.isCompacting) {
      throw new Error('A summary is running for this session.')
    }
  }

  private registerRun(
    session: SessionRecord,
    turnId: string,
    requestId: string,
    profile: ExecutionProfileSnapshot
  ): RunRecord {
    const run: RunRecord = {
      id: this.createId(),
      turnId,
      requestId,
      profile: { ...profile },
      status: 'running',
      modelSteps: new Map(),
      startedTools: new Map(),
      settledTools: new Map(),
      timeline: [],
      steeringReceiptIds: []
    }
    session.runs.set(run.id, run)
    session.runsByRequestId.set(requestId, run.id)
    session.orderedRunIds.push(run.id)
    session.activeRunId = run.id
    touchSession(session, this.now)
    return run
  }

  private startNewRun(
    session: SessionRecord,
    requestId: string,
    userMessage: ChatMessage,
    profile: ExecutionProfileSnapshot
  ): RunRecord {
    if (session.activeRunId !== null) {
      throw new Error('Session already has an active run.')
    }

    const turnId = this.createId()
    const run = this.registerRun(session, turnId, requestId, profile)
    const turn: TurnRecord = {
      id: turnId,
      ordinal: ++session.nextTurnOrdinal,
      userMessage: structuredClone(userMessage),
      contextMessages: undefined,
      baseLeafId: session.tree.leafId,
      pinnedCheckpointCoverage: getLatestCheckpointCoverage(session),
      runIds: [run.id]
    }
    session.turns.set(turnId, turn)
    return run
  }

  private startRetryRun(
    session: SessionRecord,
    requestId: string,
    userMessage: ChatMessage,
    retryRunId: string
  ): RunRecord {
    const failedRun = this.assertRetrySource(session, retryRunId)
    const turn = requireTurn(session, failedRun.turnId)
    if (canonicalJson(turn.userMessage) !== canonicalJson(userMessage)) {
      throw new Error('Request ID was already used with a different user message.')
    }

    const retryRun = this.registerRun(session, turn.id, requestId, failedRun.profile)
    turn.runIds.push(retryRun.id)
    return retryRun
  }

  private assertRetrySource(session: SessionRecord, retryRunId: string): RunRecord {
    if (session.activeRunId !== null) {
      throw new Error('Session already has an active run.')
    }
    if (session.orderedRunIds.at(-1) !== retryRunId) {
      throw new Error('Retry requires the latest failed or interrupted attempt in this session.')
    }
    const latestRun = requireRun(session, retryRunId)
    if (latestRun.status !== 'failed') {
      throw new Error('Retry requires the latest failed or interrupted attempt in this session.')
    }
    const turn = requireTurn(session, latestRun.turnId)
    if (hasUnknownToolOutcomes(session, turn)) {
      throw new Error(UNKNOWN_TOOL_OUTCOME_MESSAGE)
    }
    return latestRun
  }

  private transitionRunTerminal(
    session: SessionRecord,
    run: RunRecord,
    status: 'completed' | 'failed' | 'cancelled'
  ): boolean {
    if (run.status === status) return false
    if (run.status !== 'running') {
      throw new Error('Run already has a contradictory terminal state.')
    }
    run.status = status
    if (session.activeRunId === run.id) session.activeRunId = null
    expirePendingSteering(session, run)
    return true
  }

  private completeRun(
    session: SessionRecord,
    turn: TurnRecord,
    run: RunRecord,
    assistant: ChatMessage
  ): void {
    if (!this.transitionRunTerminal(session, run, 'completed')) return
    commitTurnToTree(session, turn, run, assistant)
    session.compactionBoundaries.push({
      sequence: ++session.nextSequence,
      leafId: session.tree.leafId
    })
    touchSession(session, this.now)
  }

  private failRun(session: SessionRecord, run: RunRecord): void {
    if (!this.transitionRunTerminal(session, run, 'failed')) return
    touchSession(session, this.now)
  }

  private cancelRun(
    session: SessionRecord,
    turn: TurnRecord,
    run: RunRecord,
    assistant?: ChatMessage
  ): void {
    if (!this.transitionRunTerminal(session, run, 'cancelled')) return
    commitTurnToTree(session, turn, run, assistant)
    touchSession(session, this.now)
  }

  private requireSession(sessionId: string): SessionRecord {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error(`Session does not exist: ${sessionId}`)
    return session
  }
}

export { InMemorySessionStore }
