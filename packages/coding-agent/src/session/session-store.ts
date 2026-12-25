import type { AgentStep, ExecutionJournal } from '@mico/agent-core'
import type { ChatProviderMessage } from '@mico/ai-providers'
import type { ObservationBackingStore } from '../context/observations'
import type { TaskProgress } from '../contracts/task-progress'
import type {
  ChatMessage,
  CommandIntent,
  ContextProjectionSnapshot,
  ExecutionProfileSnapshot,
  PermissionSessionRule,
  SteeringReceipt,
  TaskGraphSnapshot,
  TaskGraphUpdateInput,
  TaskGraphUpdateResult,
  TurnSteerRequest,
  SessionSummary,
  TurnFailure
} from '../contracts'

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
  /** Resolves the original user message on this turn, including when retrying. */
  getSourceEventSeq?: () => number | undefined
  readonly runId?: string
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
  recordStep(this: void, step: AgentStep): void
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

interface StoredSessionTaint {
  readonly privateDataRead: boolean
  readonly untrustedExternalIngested: boolean
}

interface StoredSessionTaintUpdate {
  readonly privateDataRead?: boolean
  readonly untrustedExternalIngested?: boolean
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
  readonly sandboxMode?: 'seatbelt' | 'bwrap' | 'none'
  readonly ruleScope?: PermissionSessionRule
  readonly modifiedArgsSha256?: string
  readonly feedback?: string
}

interface SessionTaskGraphPort {
  read(): TaskGraphSnapshot | Promise<TaskGraphSnapshot>
  update(input: TaskGraphUpdateInput): TaskGraphUpdateResult | Promise<TaskGraphUpdateResult>
}

/** Persistence supplied by the host for turn admission, recovery, and compaction. */
interface SessionStore {
  /** Latest acknowledged handoff in this session, including after a checkpoint or restart. */
  readTaskProgress?(sessionId: string): TaskProgress | null
  /** Optional restart-durable CAS + FTS5 observation store for `ReadToolResult` handles. */
  getObservationBackingStore?(sessionId: string): ObservationBackingStore
  /** Optional durable session taint flags (monotonic across restarts and compaction). */
  readSessionTaint?(sessionId: string): StoredSessionTaint | null
  recordSessionTaint?(sessionId: string, update: StoredSessionTaintUpdate): void
  /** Optional tamper-evident authorization decision audit ledger hook. */
  recordAuthorizationDecision?(
    input: SessionAuthorizationAuditRecord & {
      readonly sessionId: string
      readonly runId?: string | null
    }
  ): void
  /** Optional durable branch-scoped structured Task DAG store. */
  getTaskGraphStore?(sessionId: string): SessionTaskGraphPort
  /** Optional check indicating whether any tool call in this session has an unsettled/unknown outcome. */
  hasUnsettledToolOutcomes?(sessionId: string): boolean
  /** Optional mid-turn compaction lease acquisition while a turn run is active (CompactionTurnAdmission.tla). */
  beginMidTurnCompaction?(sessionId: string): void
  /** Optional mid-turn checkpoint commit at a settled completed-turn boundary while a run is active. */
  acceptMidTurnContextCheckpoint?(
    input: CheckpointReference & {
      summary: string
      trigger: 'manual' | 'auto'
    }
  ): { checkpointEventId: string }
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
  previewTurn(sessionId: string, requestId: string, userMessage: ChatMessage): PendingTurnContext
  beginTurn(input: {
    sessionId: string
    requestId: string
    userMessage: ChatMessage
    profile: ExecutionProfileSnapshot
    retry: boolean
    retryRunId?: string
  }): TurnRunHandle
  getRetryProfile(sessionId: string, retryRunId?: string): ExecutionProfileSnapshot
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
  recordCompactionNotice(
    input: CheckpointReference & {
      reason: CompactionNoticeReason
      message: string
    }
  ): void
}

/** Narrow dependency views keep each runtime seam focused on its owned operations. */
type TurnAdmissionStore = Pick<
  SessionStore,
  | 'beginTurn'
  | 'getRetryProfile'
  | 'previewTurn'
  | 'readTaskProgress'
  | 'getObservationBackingStore'
  | 'readSessionTaint'
  | 'recordSessionTaint'
  | 'recordAuthorizationDecision'
  | 'getTaskGraphStore'
  | 'hasUnsettledToolOutcomes'
  | 'listConstraints'
  | 'listContextFolds'
  | 'resolveFoldSequenceRange'
  | 'recordContextFold'
  | 'getCompactionSource'
  | 'getLatestCheckpointCoverage'
>
type SessionProfileStore = Pick<
  SessionStore,
  'getDefaultProfile' | 'updateDefaultProfile' | 'updateDefaultProfileIfCurrent'
>
type SessionCompactionReadStore = Pick<
  SessionStore,
  'getCompactionSource' | 'getLatestCheckpointCoverage'
>
type SessionCompactionStore = Pick<
  SessionStore,
  | 'getCompactionSource'
  | 'getLatestCheckpointCoverage'
  | 'acceptContextCheckpoint'
  | 'acceptMidTurnContextCheckpoint'
  | 'getDefaultProfile'
  | 'beginCompaction'
  | 'beginMidTurnCompaction'
  | 'endCompaction'
  | 'hasUnsettledToolOutcomes'
  | 'recordCompactionNotice'
  | 'listConstraints'
  | 'recordConstraint'
  | 'resolveFoldSequenceRange'
  | 'recordContextFold'
>
type SessionTitleStore = Pick<SessionStore, 'renameSessionIfCurrentTitle'>

export type {
  CompactionNoticeReason,
  PendingTurnContext,
  ProviderUserMessage,
  SessionAuthorizationAuditRecord,
  SessionAuthorizationDecisionKind,
  SessionCompactionReadStore,
  SessionCompactionStore,
  SessionProfileStore,
  SessionStore,
  SessionTaskGraphPort,
  SessionTitleStore,
  StoredContextFold,
  StoredSessionConstraint,
  StoredSessionTaint,
  StoredSessionTaintUpdate,
  TurnAdmissionStore,
  TurnRunHandle
}
