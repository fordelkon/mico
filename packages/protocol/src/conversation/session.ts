import type { ApprovalMode, SandboxMode } from '../permissions/permissions'
import type { ThinkingSelection } from '../reasoning/reasoning'
import type { ChatMessage } from './chat'
import type { SteeringReceipt, TurnFailure } from './turn'

const SESSION_RECOVERY_STATUSES = ['failed', 'interrupted'] as const

type SessionRecoveryStatus = (typeof SESSION_RECOVERY_STATUSES)[number]

type ExecutionProfileSnapshot = {
  modelEntryId: string
  providerId: string
  modelId: string
  thinkingEffort: ThinkingSelection
  configurationDigest: string
}

type SessionSummary = {
  id: string
  branchId?: string
  branchName?: string
  title: string
  projectId?: string | null
  cwd?: string | null
  defaultProfile: ExecutionProfileSnapshot | null
  sandboxMode?: SandboxMode
  approvalMode?: ApprovalMode
  createdAt: number
  updatedAt: number
  lastActivityAt: number
}

type SessionRecovery = {
  runId: string
  turnId: string
  status: SessionRecoveryStatus
  failure: TurnFailure
  canRetry: boolean
  retryVia?: 'goals'
  blockedReason?: string
}

interface PersistedSession extends SessionSummary {
  messages: ChatMessage[]
  steering?: SteeringReceipt[]
  recovery?: SessionRecovery | null
}

export type { ExecutionProfileSnapshot, PersistedSession, SessionRecovery, SessionSummary }
export { SESSION_RECOVERY_STATUSES }
