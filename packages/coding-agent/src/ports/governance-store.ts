import type { CommandIntent, PermissionSessionRule } from '@mico/protocol'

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
}

interface StoredSessionTaintUpdate {
  readonly privateDataRead?: boolean
  readonly untrustedExternalIngested?: boolean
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
  readonly sandboxMode?: 'seatbelt' | 'bwrap' | 'none'
  readonly ruleScope?: PermissionSessionRule
  readonly modifiedArgsSha256?: string
  readonly feedback?: string
}

/**
 * Optional governance persistence port for monotonic Lethal Trifecta taint,
 * quarantined constraints, authorization audit ledger, context folds, and
 * unsettled tool outcome detection.
 */
interface SessionGovernanceStore {
  /** Optional durable session taint flags (monotonic across restarts and compaction). */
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

export type {
  SessionAuthorizationAuditRecord,
  SessionAuthorizationDecisionKind,
  SessionGovernanceStore,
  StoredContextFold,
  StoredSessionConstraint,
  StoredSessionTaint,
  StoredSessionTaintUpdate
}
