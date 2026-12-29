import type { AgentStep, ExecutionJournal, ToolExecution } from '@mico/agent-core'
import type { ChatProviderMessage } from '@mico/ai-providers'
import type {
  ChatMessage,
  ContextProjectionSnapshot,
  ExecutionProfileSnapshot,
  SessionSummary,
  SteeringReceipt,
  TaskProgress,
  TurnFailure,
  TurnStartRequest,
  TurnSteerRequest
} from '@mico/protocol'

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

type TurnInput = Pick<TurnStartRequest, 'sessionId' | 'requestId' | 'source'> & {
  userMessage: ChatMessage
}

/** Core required persistence port for turn admission, WAL execution, profiles, titles, and checkpoints. */
interface ThreadStore {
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
}

export type {
  CheckpointReference,
  CheckpointSource,
  CompactionNoticeReason,
  PendingTurnContext,
  ProviderUserMessage,
  ThreadStore,
  TurnContextSource,
  TurnRunHandle
}
