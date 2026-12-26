import type {
  ApprovalGrantMatcherKind,
  ApprovalGrantScope,
  ApprovalMode,
  CommandIntent,
  OsSandboxBackend,
  PermissionSessionRule
} from '@mico/protocol'
import type { CodeModeReplayStorePort, CodeModeStorePort } from './code-mode'
import type { SubagentRunStorePort } from './subagent-run-store'

type SessionSensitivityTier = 'none' | 'workspace_source' | 'sensitive_secret'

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
}
