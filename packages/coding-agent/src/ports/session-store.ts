import type { ExecutionJournal, ToolExecution } from '@mico/agent-core'
import type { ChatProviderMessage } from '@mico/ai-providers'
import type { CodeModeReplayStorePort, CodeModeStorePort } from '@mico/code-mode'
import type {
  ApprovalGrantMatcherKind,
  ApprovalGrantScope,
  ApprovalMode,
  ChatMessage,
  CommandIntent,
  ContextProjectionSnapshot,
  ExecutionProfileSnapshot,
  OsSandboxBackend,
  PermissionSessionRule,
  SessionSummary,
  SteeringReceipt,
  TaskGraphSnapshot,
  TaskGraphUpdateInput,
  TaskGraphUpdateResult,
  TaskProgress,
  TurnFailure,
  TurnStartRequest,
  TurnSteerRequest
} from '@mico/protocol'
import type { SubagentRunStorePort } from './subagent-store'

type ProviderUserMessage = Extract<ChatProviderMessage, { role: 'system' | 'user' }> & {
  role: 'user'
}

interface TurnContextSource {
  cwd: string | null
  projectId: string | null
  replayMessages: ChatProviderMessage[]
  /** Undefined until accepted; an accepted empty snapshot must also survive retry. */
  contextMessages: ProviderUserMessage[] | undefined
}

interface PendingTurnContext extends TurnContextSource {
  existing: boolean
  profile: ExecutionProfileSnapshot | undefined
}

/** A single accepted turn with synchronous acknowledgements for execution facts. */
interface TurnRunHandle extends ExecutionJournal, TurnContextSource {
  /** Check for eligible unread reports without staging them for acknowledgement. */
  hasPendingBackgroundNotices?(policyKey: string): boolean
  /** Stage unread notices for this attempt. Acknowledge them only alongside accepted model steps. */
  stageBackgroundNotices?(policyKey: string): readonly { key: string; text: string }[]
  /** Record the effect without adding an extra model step to the parent transcript. */
  recordNestedToolExecutionSettled?(execution: ToolExecution): void
  /** Resolves the original user message on this turn, including when retrying. */
  getSourceEventSeq?: () => number | undefined
  /** Retries keep the turn and acquire a fresh run. */
  readonly turnId: string
  readonly runId: string
  profile: ExecutionProfileSnapshot
  /** End of the original request and accepted context in replay, before any retried steps. */
  turnContextEnd?: number
  /** Optional durable, attempt-scoped receipt journal. Updates never authorize tool calls. */
  steering?: {
    receive(request: TurnSteerRequest): SteeringReceipt
    apply(ids: string[]): void
  }
  /** The latest successful handoff, only if covered by this turn's pinned checkpoint. */
  checkpointTaskProgress?: TaskProgress | null
  shouldGenerateTitle: boolean
  recordContext(messages: ProviderUserMessage[]): void
  recordContextProjection?(stepIndex: number, projection: ContextProjectionSnapshot): void
  complete(assistant: ChatMessage): void
  fail(failure: TurnFailure, assistant?: ChatMessage): void
  cancel(assistant?: ChatMessage): void
}

interface CheckpointSource {
  throughSequence: number
  sourceDigest: string
  messages: ChatProviderMessage[]
}

type CompactionNoticeReason =
  'rejected' | 'source_changed' | 'profile_changed' | 'cancelled' | 'failed'

interface CheckpointReference {
  sessionId: string
  coverage: { throughSequence: number }
  sourceDigest: string
}

type TurnInput = Pick<TurnStartRequest, 'sessionId' | 'requestId' | 'source'> & {
  userMessage: ChatMessage
}

interface ObservationSearchHit {
  handle: string
  toolName: string | null
  startLine: number
  endLine: number
  snippet: string
  score: number
}

interface ObservationLineSlice {
  text: string
  totalLines: number
  startLine: number
  endLine: number
}

interface ObservationRegexMatch {
  line: number
  text: string
}

interface ObservationStoreMeta {
  toolName?: string
  toolCallId?: string
  runId?: string
  kind?: string
}

interface ObservationBackingStore {
  get(handle: string): string | undefined
  has(handle: string): boolean
  put(handle: string, text: string, meta?: ObservationStoreMeta): void
  pinHandles?(handles: ReadonlySet<string>, checkpointId: string): number
  search?(query: string, options?: { handle?: string; limit?: number }): ObservationSearchHit[]
  readLines?(handle: string, startLine: number, endLine: number): ObservationLineSlice | undefined
  searchRegex?(
    handle: string,
    pattern: string,
    maxMatches?: number
  ): ObservationRegexMatch[] | undefined
}

interface SessionTaskGraphPort {
  read(): TaskGraphSnapshot | Promise<TaskGraphSnapshot>
  update(input: TaskGraphUpdateInput): TaskGraphUpdateResult | Promise<TaskGraphUpdateResult>
}

interface StoredApprovalGrant {
  readonly id: string
  readonly scope: ApprovalGrantScope
  readonly sessionId: string | null
  readonly branchId?: string | null
  readonly projectId: string | null
  readonly matcherKind: ApprovalGrantMatcherKind
  readonly matcherValue: string
  readonly canonicalCwd?: string | null
  readonly schemaDigest: string
  readonly label?: string | null
  readonly createdAt: number
  readonly expiresAt: number | null
  readonly lastUsedAt?: number | null
  readonly useCount?: number
  readonly revokedAt: number | null
}

interface FindApprovalGrantPortInput {
  readonly sessionId?: string | null
  readonly branchId?: string | null
  readonly projectId?: string | null
  readonly matcherKind: ApprovalGrantMatcherKind
  readonly matcherValue: string
  readonly canonicalCwd?: string | null
  readonly schemaDigest?: string
  readonly now?: number
}

interface CreateApprovalGrantPortInput {
  readonly id?: string
  readonly scope: ApprovalGrantScope
  readonly sessionId?: string | null
  readonly branchId?: string | null
  readonly projectId?: string | null
  readonly matcherKind: ApprovalGrantMatcherKind
  readonly matcherValue: string
  readonly canonicalCwd?: string | null
  readonly schemaDigest?: string | null
  readonly label?: string | null
  readonly createdBy?: string
  readonly expiresAt?: number | null
  readonly now?: number
}

interface ListApprovalGrantsPortOptions {
  readonly sessionId?: string
  readonly branchId?: string
  readonly projectId?: string
  readonly scope?: ApprovalGrantScope
  readonly includeExpired?: boolean
  readonly includeRevoked?: boolean
  readonly now?: number
}

interface RevokeAllApprovalGrantsPortInput {
  readonly sessionId?: string
  readonly branchId?: string
  readonly projectId?: string
  readonly scope?: ApprovalGrantScope
  readonly reason?: string
  readonly now?: number
}

/**
 * Durable scope-layered approval grant persistence port.
 * Implementations bind MCP grants to exact `schemaDigest` values (fail-closed on drift)
 * and enforce canonical workspace/directory boundaries.
 */
interface ApprovalGrantStorePort {
  findMatchingGrant(
    input: FindApprovalGrantPortInput
  ): StoredApprovalGrant | null | Promise<StoredApprovalGrant | null>
  createGrant(
    input: CreateApprovalGrantPortInput
  ): StoredApprovalGrant | Promise<StoredApprovalGrant>
  recordUse(
    grantId: string,
    now?: number
  ): StoredApprovalGrant | null | void | Promise<StoredApprovalGrant | null | void>
  listGrants(
    options?: ListApprovalGrantsPortOptions
  ): readonly StoredApprovalGrant[] | Promise<readonly StoredApprovalGrant[]>
  revokeGrant(grantId: string, reason?: string, now?: number): boolean | Promise<boolean>
  revokeAllGrants(input?: RevokeAllApprovalGrantsPortInput): number | Promise<number>
  revokeBySchemaDrift(
    matcherKind: ApprovalGrantMatcherKind,
    matcherValue: string,
    currentSchemaDigest: string,
    now?: number
  ): number | Promise<number>
}

type SessionAuthorizationDecisionKind =
  | 'auto_approved'
  | 'user_approved'
  | 'user_modified'
  | 'session_rule_approved'
  | 'user_denied'
  | 'policy_blocked'
  | 'approval_expired'
  | 'approval_cancelled'

interface SessionAuthorizationAuditRecord {
  readonly toolCallId: string
  readonly toolName: string
  readonly argsSha256: string
  readonly decision: SessionAuthorizationDecisionKind
  readonly reason: string
  readonly intent?: CommandIntent
  /** Historical ledger key for the effective OS backend. Approval requests use sandboxMode for filesystem access. */
  readonly sandboxMode?: OsSandboxBackend
  readonly approvalMode?: ApprovalMode
  /** Identifies the durable grant when a session_rule_approved decision reused stored consent. */
  readonly grantId?: string
  readonly ruleScope?: PermissionSessionRule
  readonly modifiedArgsSha256?: string
  readonly feedback?: string
}

type SessionSensitivityTier = 'none' | 'workspace_source' | 'sensitive_secret'

interface StoredSessionTaint {
  readonly privateDataRead: boolean
  readonly untrustedExternalIngested: boolean
  readonly sensitivityTier?: SessionSensitivityTier
  readonly taintedTurnId?: string | null
  readonly declassifiedAtTx?: number | null
}

interface StoredSessionTaintUpdate {
  readonly privateDataRead?: boolean
  readonly untrustedExternalIngested?: boolean
  readonly sensitivityTier?: SessionSensitivityTier
  readonly taintedTurnId?: string | null
}

interface StoredSessionConstraint {
  readonly id: string
  readonly kind: string
  readonly content: string
}

interface StoredContextFold {
  readonly id: string
  readonly summary: string
  readonly startSequence: number
  readonly endSequence: number
  readonly retainedHandles?: readonly string[]
  readonly estimatedSavedTokens?: number
}

/** Host persistence for turns, recovery, governance, observations, task progress, and compaction. */
interface SessionStore {
  previewTurn(input: TurnInput): PendingTurnContext
  beginTurn(input: TurnInput & { profile: ExecutionProfileSnapshot }): TurnRunHandle
  getRetryProfile(sessionId: string, runId: string): ExecutionProfileSnapshot
  getDefaultProfile(sessionId: string): ExecutionProfileSnapshot | null
  updateDefaultProfile(sessionId: string, profile: ExecutionProfileSnapshot): void
  updateDefaultProfileIfCurrent(
    sessionId: string,
    expected: ExecutionProfileSnapshot | null,
    profile: ExecutionProfileSnapshot
  ): void
  renameSessionIfCurrentTitle(
    sessionId: string,
    currentTitle: string,
    title: string
  ): SessionSummary | null
  beginCompaction(sessionId: string): void
  /** Optional mid-turn compaction lease acquisition while a turn run is active (CompactionTurnAdmission.tla). */
  beginMidTurnCompaction?(sessionId: string): void
  endCompaction(sessionId: string): void
  getLatestCheckpointCoverage(sessionId: string): number
  /** Optionally select an earlier completed prefix; never go behind the latest checkpoint. */
  getCompactionSource(
    sessionId: string,
    options?: { beforeSequence: number }
  ): CheckpointSource | null
  acceptContextCheckpoint(
    input: CheckpointReference & {
      summary: string
      trigger: 'manual' | 'auto'
    }
  ): { checkpointEventId: string }
  /** Optional mid-turn checkpoint commit at a settled completed-turn boundary while a run is active. */
  acceptMidTurnContextCheckpoint?(
    input: CheckpointReference & {
      summary: string
      trigger: 'manual' | 'auto'
    }
  ): { checkpointEventId: string }
  recordCompactionNotice(
    input: CheckpointReference & {
      reason: CompactionNoticeReason
      message: string
    }
  ): void
  /** Optional restart-durable CAS + search observation backing store for `ReadToolResult`. */
  getObservationBackingStore?(sessionId: string): ObservationBackingStore
  /** Latest acknowledged handoff in this session, including after a checkpoint or restart. */
  readTaskProgress?(sessionId: string): TaskProgress | null
  /** Optional durable branch-scoped structured Task DAG store. */
  getTaskGraphStore?(sessionId: string): SessionTaskGraphPort
  /** Optional durable approval grant store across turn/session/workspace/global scopes. */
  readonly approvalGrants?: ApprovalGrantStorePort
  /** Optional durable multi-agent subagent run, event, steering, and worker history store. */
  readonly subagentRuns?: SubagentRunStorePort
  /** Optional factory returning a session/branch-scoped `CodeModeStorePort`. */
  getCodeModeStore?(sessionId: string, branchId?: string): CodeModeStorePort
  /** Optional factory returning a session/branch-scoped `CodeModeReplayStorePort`. */
  getCodeModeReplayStore?(
    sessionId: string,
    options?: {
      readonly branchId?: string
      readonly getRunId?: () => string | null | undefined
    }
  ): CodeModeReplayStorePort
  /** Optional durable session taint flags (monotonic within a scope across restarts and compaction). */
  readSessionTaint?(sessionId: string): StoredSessionTaint | null
  recordSessionTaint?(sessionId: string, update: StoredSessionTaintUpdate): void
  /** Optional tamper-evident authorization decision audit ledger hook. */
  recordAuthorizationDecision?(
    input: SessionAuthorizationAuditRecord & {
      readonly sessionId: string
      readonly runId?: string | null
    }
  ): void
  /** Optional check indicating whether any tool call in this session has an unsettled/unknown outcome. */
  hasUnsettledToolOutcomes?(sessionId: string): boolean
  /** Optional quarantined session constraints surviving lossy compaction. */
  listConstraints?(sessionId: string): readonly StoredSessionConstraint[]
  recordConstraint?(input: {
    sessionId: string
    kind?: string
    content: string
    scope?: string
  }): void
  /** Optional durable model-initiated context fold overlays. */
  listContextFolds?(sessionId: string): readonly StoredContextFold[]
  resolveFoldSequenceRange?(
    sessionId: string,
    coveredToolCallIds?: readonly string[]
  ): { startSequence: number; endSequence: number } | null
  recordContextFold?(input: {
    sessionId: string
    startSequence: number
    endSequence: number
    summary: string
    retainedHandles?: readonly string[]
    estimatedSavedTokens?: number
  }): void
}

/** Minimal profile seam for `SessionModelProfile`. */
type SessionProfileStore = Pick<
  SessionStore,
  'getDefaultProfile' | 'updateDefaultProfile' | 'updateDefaultProfileIfCurrent'
>

export type {
  ApprovalGrantStorePort,
  CheckpointReference,
  CheckpointSource,
  CompactionNoticeReason,
  CreateApprovalGrantPortInput,
  FindApprovalGrantPortInput,
  ListApprovalGrantsPortOptions,
  ObservationBackingStore,
  ObservationLineSlice,
  ObservationRegexMatch,
  ObservationSearchHit,
  ObservationStoreMeta,
  PendingTurnContext,
  ProviderUserMessage,
  RevokeAllApprovalGrantsPortInput,
  SessionAuthorizationAuditRecord,
  SessionAuthorizationDecisionKind,
  SessionProfileStore,
  SessionSensitivityTier,
  SessionStore,
  SessionTaskGraphPort,
  StoredApprovalGrant,
  StoredContextFold,
  StoredSessionConstraint,
  StoredSessionTaint,
  StoredSessionTaintUpdate,
  TurnContextSource,
  TurnRunHandle
}
