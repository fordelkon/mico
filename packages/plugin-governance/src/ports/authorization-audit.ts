import type {
  ApprovalMode,
  CommandIntent,
  OsSandboxBackend,
  PermissionSessionRule
} from '@mico/protocol'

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
  readonly sandboxMode?: OsSandboxBackend
  readonly approvalMode?: ApprovalMode
  readonly grantId?: string
  readonly ruleScope?: PermissionSessionRule
  readonly modifiedArgsSha256?: string
  readonly feedback?: string
}

export type { SessionAuthorizationAuditRecord, SessionAuthorizationDecisionKind }
