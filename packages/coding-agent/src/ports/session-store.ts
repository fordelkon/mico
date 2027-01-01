import type { CodeModeReplayStorePort, CodeModeStorePort } from '@mico/code-mode'
import type { ApprovalGrantStorePort } from '../governance/ports/approval-grants'
import type { SessionAuthorizationAuditRecord } from '../governance/ports/authorization-audit'
import type {
  StoredSessionTaint,
  StoredSessionTaintUpdate
} from '../governance/ports/session-taint'
import type { ObservationStore } from './observation-store'
import type { SubagentRunStorePort } from './subagent-run-store'
import type { TaskProgressStore } from './task-progress-store'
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

/** Host persistence for turns, recovery, governance, and compaction. */
interface SessionStore extends ThreadStore, ObservationStore, TaskProgressStore {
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
  | 'readSessionTaint'
  | 'recordCompactionNotice'
  | 'listConstraints'
  | 'recordConstraint'
  | 'resolveFoldSequenceRange'
  | 'recordContextFold'
>

type SessionTitleStore = Pick<SessionStore, 'renameSessionIfCurrentTitle'>

export type {
  SessionAuthorizationAuditRecord,
  SessionCompactionReadStore,
  SessionCompactionStore,
  SessionProfileStore,
  SessionStore,
  SessionTitleStore,
  StoredContextFold,
  StoredSessionConstraint,
  StoredSessionTaint,
  StoredSessionTaintUpdate,
  TurnAdmissionStore
}
