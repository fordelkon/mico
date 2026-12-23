import type { AgentStep, ExecutionJournal } from '@mico/agent-core'
import type { ChatProviderMessage } from '@mico/ai-providers'
import type { ObservationBackingStore } from '../context/observations'
import type { TaskProgress } from '../contracts/task-progress'
import type {
  ChatMessage,
  ExecutionProfileSnapshot,
  SteeringReceipt,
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

/** Persistence supplied by the host for turn admission, recovery, and compaction. */
interface SessionStore {
  /** Latest acknowledged handoff in this session, including after a checkpoint or restart. */
  readTaskProgress?(sessionId: string): TaskProgress | null
  /** Optional restart-durable CAS + FTS5 observation store for `ReadToolResult` handles. */
  getObservationBackingStore?(sessionId: string): ObservationBackingStore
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
  | 'getDefaultProfile'
  | 'beginCompaction'
  | 'endCompaction'
  | 'recordCompactionNotice'
  | 'listConstraints'
  | 'recordConstraint'
>
type SessionTitleStore = Pick<SessionStore, 'renameSessionIfCurrentTitle'>

export type {
  CompactionNoticeReason,
  PendingTurnContext,
  ProviderUserMessage,
  SessionCompactionReadStore,
  SessionCompactionStore,
  SessionProfileStore,
  SessionStore,
  SessionTitleStore,
  StoredContextFold,
  StoredSessionConstraint,
  TurnAdmissionStore,
  TurnRunHandle
}
