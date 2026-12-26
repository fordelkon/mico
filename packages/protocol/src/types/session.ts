import type { ChatMessage, ThinkingSelection } from './chat'
import type { ApprovalMode, SandboxMode } from './permissions'
import type { TurnFailure } from './turn-failure'

const MAX_STEERING_LENGTH = 8_192
const MAX_STEERING_UPDATES = 32
const STEERING_RECEIPT_STATUSES = ['pending', 'applied', 'expired'] as const
const SESSION_RECOVERY_STATUSES = ['failed', 'interrupted'] as const

type SteeringReceiptStatus = (typeof STEERING_RECEIPT_STATUSES)[number]
type SessionRecoveryStatus = (typeof SESSION_RECOVERY_STATUSES)[number]

type TurnSteerRequest = {
  sessionId: string
  requestId: string
  id: string
  text: string
}

type SteeringReceipt = {
  sessionId: string
  requestId: string
  id: string
  text: string
  turnId: string
  turnOrdinal: number
  status: SteeringReceiptStatus
}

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

type PersistedSession = {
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
  messages: ChatMessage[]
  steering?: SteeringReceipt[]
  recovery?: SessionRecovery | null
}

export type {
  ExecutionProfileSnapshot,
  PersistedSession,
  SessionRecovery,
  SessionRecoveryStatus,
  SessionSummary,
  SteeringReceipt,
  SteeringReceiptStatus,
  TurnSteerRequest
}
export {
  MAX_STEERING_LENGTH,
  MAX_STEERING_UPDATES,
  SESSION_RECOVERY_STATUSES,
  STEERING_RECEIPT_STATUSES
}
