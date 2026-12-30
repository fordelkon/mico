import type {
  ObservationStore,
  SubagentRunStorePort,
  TaskProgressStore
} from '@mico/coding-agent/primitives'
import type { CodeModeReplayStorePort, CodeModeStorePort } from '@mico/plugin-code-mode'
import type {
  ApprovalGrantStorePort,
  DeclassifySessionTaintPortOptions,
  SessionAuthorizationAuditRecord,
  StoredSessionTaint,
  StoredSessionTaintUpdate
} from '@mico/plugin-governance'
import type { ThreadStore } from './thread-store'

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

/**
 * Optional governance persistence port for scoped Lethal Trifecta taint,
 * durable approval grants, quarantined constraints, authorization audit ledger,
 * context folds, and unsettled tool outcome detection.
 */
interface SessionGovernanceStore {
  /** Optional durable approval grant store across turn/session/workspace/global scopes. */
  readonly approvalGrants?: ApprovalGrantStorePort
  /** Optional durable multi-agent subagent run, event, steering, and worker history store. */
  readonly subagentRuns?: SubagentRunStorePort
  /** Optional branch-scoped Code Mode key-value store port (or default single-session binding). */
  readonly codeModeStore?: CodeModeStorePort
  /** Optional durable Code Mode `cm_log` replay store port. */
  readonly codeModeReplay?: CodeModeReplayStorePort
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
  /** Optional explicit human-boundary taint declassification hook. */
  declassifySessionTaint?(
    sessionId: string,
    options?: DeclassifySessionTaintPortOptions
  ): StoredSessionTaint | void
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

/** Composed persistence contract supplied by hosts for turn admission, recovery, governance, and compaction. */
type SessionStore = ThreadStore & ObservationStore & SessionGovernanceStore & TaskProgressStore

/** Narrow dependency views keep each runtime seam focused on its owned operations. */
type TurnAdmissionStore = Pick<
  SessionStore,
  | 'approvalGrants'
  | 'subagentRuns'
  | 'codeModeStore'
  | 'codeModeReplay'
  | 'getCodeModeStore'
  | 'getCodeModeReplayStore'
  | 'beginTurn'
  | 'getRetryProfile'
  | 'previewTurn'
  | 'readTaskProgress'
  | 'getObservationBackingStore'
  | 'readSessionTaint'
  | 'recordSessionTaint'
  | 'declassifySessionTaint'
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
  ActiveBashSandbox,
  AgentCallContext,
  AgentOrchestrationPort,
  BashCommandClassification,
  BashCommandIntent,
  DiscardWorktreeResult,
  GitWriteScope,
  InspectWorktreeDiffRequest,
  ListSubagentEventsOptions,
  ListSubagentRunsFilter,
  MergeWorktreeRequest,
  MergeWorktreeResult,
  ObservationBackingStore,
  ObservationStore,
  SessionTaskGraphPort,
  SpawnAgentRequest,
  StopAgentRequest,
  SubagentEventSink,
  SubagentRunProgressUpdate,
  SubagentRunSettlement,
  SubagentRunStorePort,
  SubagentSendResult,
  SubagentSpawnEntryResult,
  SubagentSpawnResult,
  SubagentSteeringEntry,
  SubagentStopResult,
  SubagentWaitResult,
  SubagentWorkerHistorySnapshot,
  SubagentWorktreeDiffFile,
  SubagentWorktreeDiffResult,
  SubagentWorktreeStateUpdate,
  TaskProgressStore,
  ToolExecutionGrant,
  ToolInput,
  ToolOperation,
  ToolProfile,
  TurnExecutionPolicy
} from '@mico/coding-agent/primitives'
export {
  type CodeModeApprovalPreflight,
  type CodeModeApprovalPromptDecision,
  type CodeModeApprovalPromptHost,
  type CodeModeApprovalPromptOutcome,
  type CodeModeMcpDescriptorMeta,
  type CodeModePreApprovedDecision,
  type CodeModePreflightApprovalRequest,
  type CodeModeReplayStorePort,
  type CodeModeStoredReplayEntry,
  type CodeModeStoredReplayRecord,
  type CodeModeStoreMutation,
  type CodeModeStorePort,
  type CodeModeToolDescriptor,
  type CodeModeToolSearchOptions,
  MAX_CODE_MODE_STORE_KEY_BYTES,
  MAX_CODE_MODE_STORE_KEYS,
  MAX_CODE_MODE_STORE_TOTAL_BYTES,
  type NestedToolCallRequest,
  type NestedToolCallResult,
  type NestedToolCallRunner
} from '@mico/plugin-code-mode'
export type {
  ApprovalGrantStorePort,
  CreateApprovalGrantPortInput,
  DeclassifySessionTaintPortOptions,
  FindApprovalGrantPortInput,
  ListApprovalGrantsPortOptions,
  RevokeAllApprovalGrantsPortInput,
  SessionAuthorizationAuditRecord,
  SessionAuthorizationDecisionKind,
  SessionSensitivityTier,
  StoredApprovalGrant,
  StoredSessionTaint,
  StoredSessionTaintUpdate
} from '@mico/plugin-governance'
export type {
  CheckpointReference,
  CheckpointSource,
  CompactionNoticeReason,
  PendingTurnContext,
  ProviderUserMessage,
  ThreadStore,
  TurnContextSource,
  TurnRunHandle
} from './thread-store'
export type {
  SessionCompactionReadStore,
  SessionCompactionStore,
  SessionGovernanceStore,
  SessionProfileStore,
  SessionStore,
  SessionTitleStore,
  StoredContextFold,
  StoredSessionConstraint,
  TurnAdmissionStore
}
