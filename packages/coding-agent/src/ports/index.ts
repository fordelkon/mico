import type { SessionGovernanceStore } from './governance-store'
import type { ObservationStore } from './observation-store'
import type { TaskProgressStore } from './task-progress-store'
import type { ThreadStore } from './thread-store'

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

export type { ToolProfile, TurnExecutionPolicy } from './execution-policy'
export type {
  ActiveBashSandbox,
  BashCommandClassification,
  BashCommandIntent,
  GitWriteScope,
  ToolExecutionGrant,
  ToolInput,
  ToolOperation
} from './tool-contract'
export type {
  ApprovalGrantStorePort,
  CreateApprovalGrantPortInput,
  DeclassifySessionTaintPortOptions,
  FindApprovalGrantPortInput,
  ListApprovalGrantsPortOptions,
  RevokeAllApprovalGrantsPortInput,
  SessionAuthorizationAuditRecord,
  SessionAuthorizationDecisionKind,
  SessionGovernanceStore,
  SessionSensitivityTier,
  StoredApprovalGrant,
  StoredContextFold,
  StoredSessionConstraint,
  StoredSessionTaint,
  StoredSessionTaintUpdate
} from './governance-store'
export type { ObservationBackingStore, ObservationStore } from './observation-store'
export type { SessionTaskGraphPort, TaskProgressStore } from './task-progress-store'
export type { SubagentEventSink } from './subagent-events'
export type {
  AgentCallContext,
  AgentOrchestrationPort,
  DiscardWorktreeResult,
  InspectWorktreeDiffRequest,
  MergeWorktreeRequest,
  MergeWorktreeResult,
  SpawnAgentRequest,
  StopAgentRequest,
  SubagentSendResult,
  SubagentSpawnEntryResult,
  SubagentSpawnResult,
  SubagentStopResult,
  SubagentWaitResult,
  SubagentWorktreeDiffFile,
  SubagentWorktreeDiffResult
} from './subagent-orchestrator'
export type {
  ListSubagentEventsOptions,
  ListSubagentRunsFilter,
  SubagentRunProgressUpdate,
  SubagentRunSettlement,
  SubagentRunStorePort,
  SubagentSteeringEntry,
  SubagentWorkerHistorySnapshot,
  SubagentWorktreeStateUpdate
} from './subagent-run-store'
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
  SessionProfileStore,
  SessionStore,
  SessionTitleStore,
  TurnAdmissionStore
}
export * from './code-mode'
