import type {
  ApprovalGrantMatcherKind,
  ApprovalGrantScope,
  ApprovalMode,
  CommandIntent,
  OsSandboxBackend,
  PermissionSessionRule
} from '@mico/protocol'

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
  readonly declassifiedAtTx?: number | null
}

interface DeclassifySessionTaintPortOptions {
  readonly txId?: number
  readonly actor?: string
  readonly now?: number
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
  readonly sandboxMode?: OsSandboxBackend
  readonly approvalMode?: ApprovalMode
  readonly grantId?: string
  readonly ruleScope?: PermissionSessionRule
  readonly modifiedArgsSha256?: string
  readonly feedback?: string
}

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
}
