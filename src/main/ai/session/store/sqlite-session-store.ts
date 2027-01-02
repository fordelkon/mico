import type { ObservationBackingStore } from '@main/data/sessions/artifact-handle-store'
import type { CasBlobStore } from '@main/data/sessions/cas-blobs'
import type { SessionDatabase } from '@main/data/sessions/database'
import type { SessionLeaseKind, SessionLeaseRecord } from '@main/data/sessions/mvcc'
import type { ChatProviderMessage } from '@mico/ai-providers'
import type {
  CodeModeReplayStorePort,
  CodeModeStorePort,
  PendingTurnContext,
  SessionStore,
  SessionTaskGraphPort,
  StoredSessionTaint,
  StoredSessionTaintUpdate,
  TaskProgress
} from '@mico/coding-agent'
import type {
  ContextProjectionArtifactPreview,
  ContextProjectionArtifactRequest,
  ContextProjectionDetailRequest,
  ContextProjectionSnapshot,
  ExecutionProfileSnapshot,
  PersistedSession,
  SessionSummary,
  SteeringReceipt
} from '@mico/protocol'
import type { SessionContextProjections } from '@shared/ipc/schemas/context-projection'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import type { FollowUp, FollowUpRequest } from '@shared/ipc/schemas/follow-ups'
import type { MemorySource } from '@shared/ipc/schemas/memory'
import type { SessionPlanState } from '@shared/ipc/schemas/plan-state'
import type { ToolRecoveryRequest, ToolRecoveryState } from '@shared/ipc/schemas/tool-recovery'
import { CodeModeReplayRepo, CodeModeStoreRepo } from '../code-mode/store'
import { GoalRunner } from '../goals'
import { ApprovalGrantsRepo } from '../governance/approval-grants'
import { AuthorizationLedger } from '../governance/authorization-ledger'
import { DurableApprovalStore } from '../governance/durable-approvals'
import { RetainedUserIntentStore } from '../governance/retained-intents'
import { SessionCheckpoints } from '../journal/checkpoints'
import { SessionFollowUps } from '../journal/follow-ups'
import { SessionSteering } from '../journal/steering'
import { SessionToolJournal } from '../journal/tool-journal'
import type {
  ReconciledToolExecution,
  ReconcileToolExecutionInput
} from '../journal/tool-journal-types'
import { manageToolRecovery } from '../journal/tool-recovery'
import {
  BranchesRepo,
  type BranchSessionOptions,
  type SessionBranchRecord
} from '../lifecycle/branches'
import {
  type AcceptContextCheckpointInput,
  CompactionRepo,
  DEFAULT_COMPACTION_LEASE_TTL_MS,
  type RecordCompactionNoticeInput
} from '../lifecycle/compaction'
import {
  type BeginTurnInput,
  type RunOutcome,
  SessionRuns,
  type StartedRun
} from '../lifecycle/runs'
import {
  type CreateSessionInput,
  type MemoryAnchorInput,
  SessionCrudRepo,
  type SessionMeta,
  type UpdateExecutionModesInput
} from '../lifecycle/session-crud'
import {
  type SessionAuthorizationDecisionInput,
  TurnHandleCoordinator,
  type TurnRunHandle
} from '../lifecycle/turn-coordinator'
import { AuxiliaryUsageStore } from '../observability/auxiliary-usage'
import {
  getSessionCacheDiagnostics,
  getSessionDiagnostics,
  type SessionTokenCacheSummary
} from '../observability/diagnostics'
import {
  getSessionContextProjections,
  getStepContextProjectionDetail,
  ProjectionToolsCache,
  readArtifactPreview
} from '../observability/projections'
import { SessionEventLog } from '../persistence/event-log'
import { findSessionRow } from '../persistence/primitives'
import {
  ConstraintsRepo,
  type ListSessionConstraintsOptions,
  type RecordSessionConstraintInput,
  type ReplaceSessionConstraintInput,
  type SessionConstraintRecord
} from '../planning/constraints'
import {
  type ContextFoldRecord,
  FoldsRepo,
  type ListContextFoldsOptions,
  type RecordContextFoldInput
} from '../planning/folds'
import { getSessionPlanState } from '../planning/plan-state'
import { SessionTaskGraphStore } from '../planning/task-graph'
import { SubagentRunsRepo } from '../subagents'

type SqliteSessionStoreDependencies = {
  assertSessionIdle?: (sessionId: string) => void
  onSessionDeleted?: (sessionId: string) => void
  createId?: () => string
  database: SessionDatabase
  now?: () => number
  ownerId?: string
  compactionLeaseTtlMs?: number
}

/** Thin SQLite `SessionStore` facade delegating domain persistence to focused repositories. */
class SqliteSessionStore implements SessionStore {
  readonly authorizationLedger: AuthorizationLedger
  readonly auxiliaryUsage: AuxiliaryUsageStore
  readonly taskGraph: SessionTaskGraphStore
  readonly durableApprovals: DurableApprovalStore
  readonly goalRunner: GoalRunner
  readonly #retainedIntents: RetainedUserIntentStore
  readonly #approvalGrants: ApprovalGrantsRepo
  readonly #subagentRuns: SubagentRunsRepo
  readonly #codeModeStore: CodeModeStoreRepo
  readonly #codeModeReplay: CodeModeReplayRepo
  private readonly database: SessionDatabase
  private readonly ownerId: string
  private readonly eventLog: SessionEventLog
  private readonly checkpoints: SessionCheckpoints
  private readonly journal: SessionToolJournal
  private readonly followUps: SessionFollowUps
  private readonly steering: SessionSteering
  private readonly runs: SessionRuns
  private readonly sessionsRepo: SessionCrudRepo
  private readonly branchesRepo: BranchesRepo
  private readonly constraintsRepo: ConstraintsRepo
  private readonly foldsRepo: FoldsRepo
  private readonly compactionRepo: CompactionRepo
  private readonly turnCoordinator: TurnHandleCoordinator

  constructor({
    database,
    createId = () => crypto.randomUUID(),
    now = () => Date.now(),
    ownerId = `session-store-${process.pid}-${crypto.randomUUID()}`,
    compactionLeaseTtlMs = DEFAULT_COMPACTION_LEASE_TTL_MS,
    assertSessionIdle,
    onSessionDeleted
  }: SqliteSessionStoreDependencies) {
    this.database = database
    this.ownerId = ownerId
    const base = { database, createId, now, ownerId }
    this.authorizationLedger = new AuthorizationLedger({ database, createId, now })
    this.auxiliaryUsage = new AuxiliaryUsageStore(database, { now })
    this.taskGraph = new SessionTaskGraphStore({ database, now })
    this.eventLog = new SessionEventLog(base)
    this.durableApprovals = new DurableApprovalStore({
      database,
      createId,
      now,
      getBlobs: () => this.eventLog.blobs
    })
    this.checkpoints = new SessionCheckpoints(database, this.eventLog)
    this.goalRunner = new GoalRunner({
      database,
      createId,
      now,
      getBlobs: () => this.eventLog.blobs
    })
    this.#retainedIntents = new RetainedUserIntentStore({ database, createId, now })
    const repoDeps = { ...base, eventLog: this.eventLog }
    this.#approvalGrants = new ApprovalGrantsRepo(repoDeps)
    this.#subagentRuns = new SubagentRunsRepo(repoDeps)
    this.journal = new SessionToolJournal(database, this.eventLog)
    this.followUps = new SessionFollowUps(database, this.eventLog)
    this.steering = new SessionSteering(database, this.eventLog)
    this.runs = new SessionRuns(
      { ...base, isGoalRun: (run) => this.goalRunner.isGoalRun(run) },
      this.eventLog,
      this.checkpoints,
      this.journal,
      this.followUps,
      this.steering
    )

    this.#codeModeStore = new CodeModeStoreRepo(repoDeps)
    this.#codeModeReplay = new CodeModeReplayRepo(repoDeps)
    this.constraintsRepo = new ConstraintsRepo(repoDeps)

    this.compactionRepo = new CompactionRepo({
      ...base,
      compactionLeaseTtlMs,
      eventLog: this.eventLog,
      checkpoints: this.checkpoints,
      journal: this.journal,
      runs: this.runs
    })
    this.sessionsRepo = new SessionCrudRepo({
      ...base,
      eventLog: this.eventLog,
      followUps: this.followUps,
      steering: this.steering,
      runs: this.runs,
      assertSessionIdle,
      onSessionDeleted,
      clearCompactionLeaseEpoch: (id) => this.compactionRepo.clearLeaseEpoch(id)
    })
    this.branchesRepo = new BranchesRepo({
      ...base,
      eventLog: this.eventLog,
      runs: this.runs,
      cloneConstraintsBranchInTx: (input) => this.constraintsRepo.cloneBranchInTx(input),
      cloneTaskGraphBranchInTx: (input) => this.taskGraph.cloneBranchInTx(input)
    })
    this.foldsRepo = new FoldsRepo({
      ...repoDeps,
      getLatestCheckpointCoverage: (id) => this.compactionRepo.getLatestCheckpointCoverage(id)
    })
    this.turnCoordinator = new TurnHandleCoordinator({
      ...base,
      eventLog: this.eventLog,
      checkpoints: this.checkpoints,
      journal: this.journal,
      subagentRuns: this.#subagentRuns,
      followUps: this.followUps,
      steering: this.steering,
      runs: this.runs,
      authorizationLedger: this.authorizationLedger,
      durableApprovals: this.durableApprovals,
      retainedIntents: this.#retainedIntents,
      projectionToolsCache: new ProjectionToolsCache(),
      assertNoCompaction: (id) => this.compactionRepo.assertNoCompaction(id)
    })
  }

  get blobs(): CasBlobStore {
    return this.eventLog.blobs
  }

  get retainedIntents(): RetainedUserIntentStore {
    return this.#retainedIntents
  }

  get approvalGrants(): ApprovalGrantsRepo {
    return this.#approvalGrants
  }

  get subagentRuns(): SubagentRunsRepo {
    return this.#subagentRuns
  }

  getCodeModeStore(sessionId: string, branchId?: string): CodeModeStorePort {
    const session = findSessionRow(this.database.connection, sessionId)
    return this.#codeModeStore.bind(sessionId, branchId ?? session.active_branch_id)
  }

  getCodeModeReplayStore(
    sessionId: string,
    options?: {
      readonly branchId?: string
      readonly getRunId?: () => string | null | undefined
    }
  ): CodeModeReplayStorePort {
    const session = findSessionRow(this.database.connection, sessionId)
    return this.#codeModeReplay.bind(sessionId, {
      ...options,
      branchId: options?.branchId ?? session.active_branch_id
    })
  }

  createSession(input: CreateSessionInput): SessionSummary {
    return this.sessionsRepo.createSession(input)
  }

  listSessions(): SessionSummary[] {
    return this.sessionsRepo.listSessions()
  }

  countSessions(): number {
    return this.sessionsRepo.countSessions()
  }

  loadSession(sessionId: string): PersistedSession & { followUps?: FollowUp[] } {
    return this.sessionsRepo.loadSession(sessionId)
  }

  renameSession(sessionId: string, title: string): SessionSummary {
    return this.sessionsRepo.renameSession(sessionId, title)
  }

  updateDefaultProfile(id: string, defaultProfile: ExecutionProfileSnapshot): SessionSummary {
    return this.sessionsRepo.updateDefaultProfile(id, defaultProfile)
  }

  updateDefaultProfileIfCurrent(
    id: string,
    expected: ExecutionProfileSnapshot | null,
    profile: ExecutionProfileSnapshot
  ): boolean {
    return this.sessionsRepo.updateDefaultProfileIfCurrent(id, expected, profile)
  }

  updateExecutionModes(sessionId: string, modes: UpdateExecutionModesInput): SessionSummary {
    return this.sessionsRepo.updateExecutionModes(sessionId, modes)
  }

  renameSessionIfCurrentTitle(id: string, current: string, title: string): SessionSummary | null {
    return this.sessionsRepo.renameSessionIfCurrentTitle(id, current, title)
  }

  getDefaultProfile(sessionId: string): ExecutionProfileSnapshot | null {
    return this.sessionsRepo.getDefaultProfile(sessionId)
  }

  getSessionMeta(sessionId: string): SessionMeta | null {
    return this.sessionsRepo.getSessionMeta(sessionId)
  }

  deleteSession(sessionId: string): void {
    this.sessionsRepo.deleteSession(sessionId)
  }

  getMemorySource(anchor: MemoryAnchorInput, projectId: string | null): MemorySource | null {
    return this.sessionsRepo.getMemorySource(anchor, projectId)
  }

  updateFollowUps(input: FollowUpRequest): FollowUp[] {
    findSessionRow(this.database.connection, input.sessionId)
    return this.followUps.update(input)
  }

  listSteering(sessionId: string): SteeringReceipt[] {
    findSessionRow(this.database.connection, sessionId)
    return this.steering.list(sessionId)
  }

  getSessionDiagnostics(sessionId: string): SessionDiagnostics {
    findSessionRow(this.database.connection, sessionId)
    return getSessionDiagnostics(this.database, sessionId)
  }

  getSessionCacheDiagnostics(sessionId: string): SessionTokenCacheSummary {
    findSessionRow(this.database.connection, sessionId)
    return getSessionCacheDiagnostics(this.database, sessionId)
  }

  getSessionContextProjections(sessionId: string): SessionContextProjections {
    findSessionRow(this.database.connection, sessionId)
    return getSessionContextProjections(this.database, sessionId)
  }

  toolRecovery(request: ToolRecoveryRequest): ToolRecoveryState {
    return manageToolRecovery(
      this.database,
      this.eventLog.blobs,
      { reconcileToolExecution: (input) => this.reconcileToolExecution(input) },
      request
    )
  }

  getSessionPlanState(sessionId: string): SessionPlanState {
    const session = findSessionRow(this.database.connection, sessionId)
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
    findSessionRow(this.database.connection, input.sessionId)
    return getStepContextProjectionDetail(
      this.database,
      this.eventLog.blobs,
      input.sessionId,
      input.runId,
      input.stepIndex
    )
  }

  readArtifactPreview(
    input: ContextProjectionArtifactRequest
  ): ContextProjectionArtifactPreview | null {
    findSessionRow(this.database.connection, input.sessionId)
    return readArtifactPreview(this.eventLog.artifacts, input.sessionId, input.handle)
  }

  getObservationBackingStore(sessionId: string): ObservationBackingStore {
    findSessionRow(this.database.connection, sessionId)
    return this.eventLog.artifacts.createObservationBackingStore(sessionId)
  }

  readSessionTaint(sessionId: string): StoredSessionTaint | null {
    findSessionRow(this.database.connection, sessionId)
    const taint = this.authorizationLedger.readSessionTaint(sessionId)
    return {
      privateDataRead: taint.privateDataRead,
      untrustedExternalIngested: taint.untrustedExternalIngested,
      sensitivityTier: taint.sensitivityTier,
      taintedTurnId: taint.taintedTurnId
    }
  }

  recordSessionTaint(sessionId: string, update: StoredSessionTaintUpdate): void {
    findSessionRow(this.database.connection, sessionId)
    this.authorizationLedger.recordSessionTaint(sessionId, { ...update, actor: this.ownerId })
  }

  recordAuthorizationDecision(input: SessionAuthorizationDecisionInput): void {
    this.turnCoordinator.recordAuthorizationDecision(input)
  }

  getTaskGraphStore(sessionId: string): SessionTaskGraphPort {
    const session = findSessionRow(this.database.connection, sessionId)
    return this.taskGraph.bind(sessionId, session.active_branch_id, { actor: this.ownerId })
  }

  reconcileToolExecution(input: ReconcileToolExecutionInput): ReconciledToolExecution {
    return this.database.transaction(() => {
      findSessionRow(this.database.connection, input.sessionId)
      this.runs.assertIdle(input.sessionId)
      return this.journal.reconcile(input)
    })
  }

  activeBranchId(sessionId: string): string {
    return this.branchesRepo.activeBranchId(sessionId)
  }

  branchSession(
    sessionId: string,
    targetNodeId: string,
    options?: BranchSessionOptions
  ): SessionBranchRecord {
    return this.branchesRepo.branchSession(sessionId, targetNodeId, options)
  }

  listBranches(sessionId: string): SessionBranchRecord[] {
    return this.branchesRepo.listBranches(sessionId)
  }

  switchBranch(sessionId: string, branchId: string): SessionBranchRecord {
    return this.branchesRepo.switchBranch(sessionId, branchId)
  }

  recordConstraint(input: RecordSessionConstraintInput): SessionConstraintRecord {
    return this.constraintsRepo.recordConstraint(input)
  }

  listConstraints(
    sessionId: string,
    options?: ListSessionConstraintsOptions
  ): SessionConstraintRecord[] {
    return this.constraintsRepo.listConstraints(sessionId, options)
  }

  supersedeConstraint(
    sessionId: string,
    constraintId: string,
    replacement: ReplaceSessionConstraintInput
  ): SessionConstraintRecord {
    return this.constraintsRepo.supersedeConstraint(sessionId, constraintId, replacement)
  }

  revokeConstraint(sessionId: string, constraintId: string): boolean {
    return this.constraintsRepo.revokeConstraint(sessionId, constraintId)
  }

  resolveFoldSequenceRange(
    sessionId: string,
    coveredToolCallIds?: readonly string[]
  ): { startSequence: number; endSequence: number } | null {
    return this.foldsRepo.resolveFoldSequenceRange(sessionId, coveredToolCallIds)
  }

  recordContextFold(input: RecordContextFoldInput): ContextFoldRecord {
    return this.foldsRepo.recordContextFold(input)
  }

  listContextFolds(sessionId: string, options?: ListContextFoldsOptions): ContextFoldRecord[] {
    return this.foldsRepo.listContextFolds(sessionId, options)
  }

  revertContextFold(sessionId: string, foldId: string): boolean {
    return this.foldsRepo.revertContextFold(sessionId, foldId)
  }

  hasUnsettledToolOutcomes(sessionId: string): boolean {
    return this.compactionRepo.hasUnsettledToolOutcomes(sessionId)
  }

  getActiveLease(sessionId: string, leaseKind: SessionLeaseKind): SessionLeaseRecord | null {
    return this.compactionRepo.getActiveLease(sessionId, leaseKind)
  }

  getLatestCheckpointCoverage(sessionId: string): number {
    return this.compactionRepo.getLatestCheckpointCoverage(sessionId)
  }

  getCompactionSource(sessionId: string, options?: { beforeSequence: number }) {
    return this.compactionRepo.getCompactionSource(sessionId, options)
  }

  acceptContextCheckpoint(input: AcceptContextCheckpointInput): { checkpointEventId: string } {
    return this.compactionRepo.acceptContextCheckpoint(input)
  }

  beginCompaction(sessionId: string): void {
    this.compactionRepo.beginCompaction(sessionId)
  }

  beginMidTurnCompaction(sessionId: string): void {
    this.compactionRepo.beginMidTurnCompaction(sessionId)
  }

  acceptMidTurnContextCheckpoint(input: AcceptContextCheckpointInput): {
    checkpointEventId: string
  } {
    return this.compactionRepo.acceptMidTurnContextCheckpoint(input)
  }

  endCompaction(sessionId: string): void {
    this.compactionRepo.endCompaction(sessionId)
  }

  recordCompactionNotice(input: RecordCompactionNoticeInput): { noticeEventId: string } {
    return this.compactionRepo.recordCompactionNotice(input)
  }

  readTaskProgress(sessionId: string, coveredThrough?: number): TaskProgress | null {
    return this.eventLog.readLatestTaskProgress(sessionId, coveredThrough)
  }

  markRequestStarted(runId: string): void {
    this.turnCoordinator.markRequestStarted(runId)
  }

  getReplayMessages(runId: string): ChatProviderMessage[] {
    return this.turnCoordinator.getReplayMessages(runId)
  }

  previewTurn(input: Parameters<SessionStore['previewTurn']>[0]): PendingTurnContext {
    return this.turnCoordinator.previewTurn(input)
  }

  startTurn(input: BeginTurnInput): StartedRun {
    return this.turnCoordinator.startTurn(input)
  }

  finishRun(runId: string, outcome: RunOutcome): void {
    this.turnCoordinator.finishRun(runId, outcome)
  }

  beginTurn(input: BeginTurnInput): TurnRunHandle {
    return this.turnCoordinator.beginTurn(input)
  }

  getRetryProfile(sessionId: string, retryRunId: string): ExecutionProfileSnapshot {
    return this.runs.getRetryProfile(sessionId, retryRunId)
  }

  recoverInterruptedRuns(): number {
    const recoveredRuns = this.runs.recoverInterruptedRuns()
    this.#subagentRuns.recoverInterrupted()
    return recoveredRuns
  }
}

export type { SessionMeta }
export { SqliteSessionStore }
