import type { ObservationBackingStore } from '@main/data/cas-blob-store'
import type { SessionLeaseKind, SessionLeaseRecord } from '@main/data/mvcc'
import type { SessionDatabase } from '@main/data/sessions/database'
import type { ToolExecutionTrace } from '@mico/agent-core'
import type { ChatProviderMessage } from '@mico/ai-providers'
import type {
  CodeModeReplayStorePort,
  CodeModeStorePort,
  PendingTurnContext,
  SessionStore,
  SessionTaskGraphPort,
  StoredSessionTaint,
  StoredSessionTaintUpdate,
  SubagentRunStorePort,
  TaskProgress
} from '@mico/coding-agent'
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
} from '@mico/protocol'
import type { SessionContextProjections } from '@shared/ipc/schemas/context-projection'
import type { SessionDiagnostics } from '@shared/ipc/schemas/diagnostics'
import type { FollowUp, FollowUpRequest } from '@shared/ipc/schemas/follow-ups'
import type { MemorySource } from '@shared/ipc/schemas/memory'
import type { SessionPlanState } from '@shared/ipc/schemas/plan-state'
import type { ToolRecoveryRequest, ToolRecoveryState } from '@shared/ipc/schemas/tool-recovery'
import { AuthorizationLedger } from './authorization-ledger'
import { AuxiliaryUsageStore } from './auxiliary-usage'
import {
  getSessionContextProjections,
  getStepContextProjectionDetail,
  readArtifactPreview
} from './context-projections'
import {
  getSessionCacheDiagnostics,
  getSessionDiagnostics,
  type SessionTokenCacheSummary
} from './diagnostics'
import { DurableApprovalStore } from './durable-approvals'
import { SessionFollowUps } from './follow-ups'
import { GoalRunner } from './goal-runner'
import { SessionEventLog } from './journal/event-log'
import { SessionSteering } from './journal/steering'
import {
  type ReconciledToolExecution,
  type ReconcileToolExecutionInput,
  SessionToolJournal
} from './journal/tool-journal'
import type { AgentStep } from './journal/transcript'
import { getSessionPlanState } from './plan-state'
import { RetainedUserIntentStore } from './retained-intents'
import {
  type RetryTurnInput,
  type RunOutcome,
  SessionRuns,
  type StartedRun,
  type StartTurnInput
} from './runs'
import {
  type AcceptContextCheckpointInput,
  type ApprovalGrantRecord,
  ApprovalGrantsRepo,
  type BeginTurnInput,
  type BranchSessionOptions,
  BranchesRepo,
  CodeModeReplayRepo,
  CodeModeStoreRepo,
  CompactionRepo,
  ConstraintsRepo,
  type ContextFoldRecord,
  type ContextFoldStatus,
  type CreateApprovalGrantInput,
  type CreateSessionInput,
  DEFAULT_COMPACTION_LEASE_TTL_MS,
  type FindMatchingApprovalGrantInput,
  FoldsRepo,
  type ListApprovalGrantsOptions,
  type ListContextFoldsOptions,
  type ListSessionConstraintsOptions,
  type MemoryAnchorInput,
  type RecordCompactionNoticeInput,
  type RecordContextFoldInput,
  type RecordSessionConstraintInput,
  type ReplaceSessionConstraintInput,
  type RevokeAllApprovalGrantsInput,
  type SessionAuthorizationDecisionInput,
  type SessionBranchRecord,
  type SessionConstraintRecord,
  type SessionConstraintStatus,
  SessionCrudRepo,
  SubagentRunsRepo,
  TurnHandleCoordinator,
  type TurnRunHandle,
  type UpdateExecutionModesInput
} from './stores'
import { SessionTaskGraphStore } from './task-graph'
import { manageToolRecovery } from './tool-recovery'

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
    this.durableApprovals = new DurableApprovalStore({ database, createId, now })
    this.goalRunner = new GoalRunner({ database, createId, now })
    this.#retainedIntents = new RetainedUserIntentStore({ database, createId, now })
    this.eventLog = new SessionEventLog(base)
    this.#approvalGrants = new ApprovalGrantsRepo({ ...base, eventLog: this.eventLog })
    this.#subagentRuns = new SubagentRunsRepo({ ...base, eventLog: this.eventLog })
    this.journal = new SessionToolJournal(database, this.eventLog)
    this.followUps = new SessionFollowUps(database, this.eventLog)
    this.steering = new SessionSteering(database, this.eventLog)
    this.runs = new SessionRuns(base, this.eventLog, this.journal, this.followUps, this.steering)

    const findSession = (sessionId: string) => this.sessionsRepo.findSession(sessionId)
    const repoBase = { ...base, eventLog: this.eventLog, findSession }
    this.#codeModeStore = new CodeModeStoreRepo(repoBase)
    this.#codeModeReplay = new CodeModeReplayRepo(repoBase)

    this.compactionRepo = new CompactionRepo({
      ...repoBase,
      compactionLeaseTtlMs,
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
    this.branchesRepo = new BranchesRepo({ ...repoBase, runs: this.runs })
    this.constraintsRepo = new ConstraintsRepo(repoBase)
    this.foldsRepo = new FoldsRepo({
      ...repoBase,
      getLatestCheckpointCoverage: (id) => this.compactionRepo.getLatestCheckpointCoverage(id)
    })
    this.turnCoordinator = new TurnHandleCoordinator({
      ...repoBase,
      journal: this.journal,
      subagentRuns: this.#subagentRuns,
      followUps: this.followUps,
      steering: this.steering,
      runs: this.runs,
      authorizationLedger: this.authorizationLedger,
      durableApprovals: this.durableApprovals,
      retainedIntents: this.#retainedIntents,
      assertNoCompaction: (id) => this.compactionRepo.assertNoCompaction(id)
    })
  }

  get retainedIntents(): RetainedUserIntentStore {
    return this.#retainedIntents
  }

  get approvalGrants(): ApprovalGrantsRepo {
    return this.#approvalGrants
  }

  get subagentRuns(): SubagentRunStorePort {
    return this.#subagentRuns
  }

  get codeModeStore(): CodeModeStoreRepo {
    return this.#codeModeStore
  }

  get codeModeReplay(): CodeModeReplayRepo {
    return this.#codeModeReplay
  }

  getCodeModeStore(sessionId: string, branchId?: string): CodeModeStorePort {
    const session = this.sessionsRepo.findSession(sessionId)
    return this.#codeModeStore.bind(sessionId, branchId ?? session.active_branch_id)
  }

  getCodeModeReplayStore(
    sessionId: string,
    options?: {
      readonly branchId?: string
      readonly getRunId?: () => string | null | undefined
    }
  ): CodeModeReplayStorePort {
    const session = this.sessionsRepo.findSession(sessionId)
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

  deleteSession(sessionId: string): void {
    this.sessionsRepo.deleteSession(sessionId)
  }

  getMemorySource(anchor: MemoryAnchorInput, projectId: string | null): MemorySource | null {
    return this.sessionsRepo.getMemorySource(anchor, projectId)
  }

  updateFollowUps(input: FollowUpRequest): FollowUp[] {
    this.sessionsRepo.findSession(input.sessionId)
    return this.followUps.update(input)
  }

  listSteering(sessionId: string): SteeringReceipt[] {
    this.sessionsRepo.findSession(sessionId)
    return this.steering.list(sessionId)
  }

  getSessionDiagnostics(sessionId: string): SessionDiagnostics {
    this.sessionsRepo.findSession(sessionId)
    return getSessionDiagnostics(this.database, sessionId)
  }

  getSessionCacheDiagnostics(sessionId: string): SessionTokenCacheSummary {
    this.sessionsRepo.findSession(sessionId)
    return getSessionCacheDiagnostics(this.database, sessionId)
  }

  getSessionContextProjections(sessionId: string): SessionContextProjections {
    this.sessionsRepo.findSession(sessionId)
    return getSessionContextProjections(this.database, sessionId)
  }

  toolRecovery(request: ToolRecoveryRequest): ToolRecoveryState {
    return manageToolRecovery(this.database, this, request)
  }

  getSessionPlanState(sessionId: string): SessionPlanState {
    const session = this.sessionsRepo.findSession(sessionId)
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
    this.sessionsRepo.findSession(input.sessionId)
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
    this.sessionsRepo.findSession(input.sessionId)
    return readArtifactPreview(this.eventLog.artifacts, input.sessionId, input.handle)
  }

  getObservationBackingStore(sessionId: string): ObservationBackingStore {
    this.sessionsRepo.findSession(sessionId)
    return this.eventLog.artifacts.createObservationBackingStore(sessionId)
  }

  readSessionTaint(sessionId: string): StoredSessionTaint | null {
    this.sessionsRepo.findSession(sessionId)
    const taint = this.authorizationLedger.readSessionTaint(sessionId)
    return {
      privateDataRead: taint.privateDataRead,
      untrustedExternalIngested: taint.untrustedExternalIngested
    }
  }

  recordSessionTaint(sessionId: string, update: StoredSessionTaintUpdate): void {
    this.sessionsRepo.findSession(sessionId)
    this.authorizationLedger.recordSessionTaint(sessionId, { ...update, actor: this.ownerId })
  }

  recordAuthorizationDecision(input: SessionAuthorizationDecisionInput): void {
    this.turnCoordinator.recordAuthorizationDecision(input)
  }

  getTaskGraphStore(sessionId: string): SessionTaskGraphPort {
    const session = this.sessionsRepo.findSession(sessionId)
    return this.taskGraph.bind(sessionId, session.active_branch_id, { actor: this.ownerId })
  }

  reconcileToolExecution(input: ReconcileToolExecutionInput): ReconciledToolExecution {
    return this.database.transaction(() => {
      this.sessionsRepo.findSession(input.sessionId)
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

  renewCompactionLease(sessionId: string): SessionLeaseRecord | null {
    return this.compactionRepo.renewCompactionLease(sessionId)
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

  recordToolTrace(runId: string, trace: ToolExecutionTrace): void {
    this.turnCoordinator.recordToolTrace(runId, trace)
  }

  recordAgentStep(runId: string, step: AgentStep): void {
    this.turnCoordinator.recordAgentStep(runId, step)
  }

  markRequestStarted(runId: string): void {
    this.turnCoordinator.markRequestStarted(runId)
  }

  getReplayMessages(runId: string): ChatProviderMessage[] {
    return this.turnCoordinator.getReplayMessages(runId)
  }

  previewTurn(sessionId: string, requestId: string, userMessage: ChatMessage): PendingTurnContext {
    return this.turnCoordinator.previewTurn(sessionId, requestId, userMessage)
  }

  startTurn(input: StartTurnInput): StartedRun {
    return this.turnCoordinator.startTurn(input)
  }

  retryTurn(input: RetryTurnInput): StartedRun {
    return this.turnCoordinator.retryTurn(input)
  }

  finishRun(runId: string, outcome: RunOutcome): void {
    this.turnCoordinator.finishRun(runId, outcome)
  }

  beginTurn(input: BeginTurnInput): TurnRunHandle {
    return this.turnCoordinator.beginTurn(input)
  }

  getRetryProfile(sessionId: string, retryRunId?: string): ExecutionProfileSnapshot {
    return this.runs.getRetryProfile(sessionId, retryRunId)
  }

  recoverInterruptedRuns(): number {
    const recoveredRuns = this.runs.recoverInterruptedRuns()
    this.#subagentRuns.recoverInterrupted()
    return recoveredRuns
  }
}

export type {
  ApprovalGrantRecord,
  BranchSessionOptions,
  ContextFoldRecord,
  ContextFoldStatus,
  CreateApprovalGrantInput,
  ExecutionProfileSnapshot,
  FindMatchingApprovalGrantInput,
  ListApprovalGrantsOptions,
  ListContextFoldsOptions,
  ListSessionConstraintsOptions,
  PersistedSession,
  RecordContextFoldInput,
  RecordSessionConstraintInput,
  ReconciledToolExecution,
  ReconcileToolExecutionInput,
  ReplaceSessionConstraintInput,
  RevokeAllApprovalGrantsInput,
  SessionBranchRecord,
  SessionConstraintRecord,
  SessionConstraintStatus,
  SessionSummary,
  SqliteSessionStoreDependencies,
  StartedRun,
  TurnRunHandle,
  UpdateExecutionModesInput
}
export { SqliteSessionStore }
