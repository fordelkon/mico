import type { ToolCall, ToolErrorKind } from '@mico/agent-core'
import type {
  ApprovalGrantRequest,
  ApprovalMode,
  CommandIntent,
  PermissionSessionRule,
  ToolPermissionData
} from '@mico/protocol'

import type {
  ApprovalGrantStorePort,
  SessionAuthorizationAuditRecord,
  SessionAuthorizationDecisionKind
} from '../../ports/session-store'
import {
  type ActiveBashSandbox,
  type ToolInput,
  type ToolOperation,
  ToolPermissionDeniedError
} from '../../ports/tool-contract'
import type { PathProtectionTier } from '../path-policy'
import type { SandboxPosture } from '../sandbox-posture'
import type { SessionApprovalRules } from './grants/session-rules'
import type { PermissionPolicyOptions } from './permission-policy'

class ToolClassifierBlockedError extends Error {
  readonly errorKind: ToolErrorKind = 'blocked'
  readonly classifierBlocked = true
  readonly rationale?: string

  constructor(message: string, rationale?: string) {
    super(message)
    this.name = 'ToolClassifierBlockedError'
    if (rationale !== undefined) this.rationale = rationale
  }
}

type ToolApprovalRequest = Readonly<ToolCall> &
  Pick<
    ToolPermissionData,
    | 'mcp'
    | 'intent'
    | 'suggestedSessionRule'
    | 'suggestedGrant'
    | 'allowEditInput'
    | 'sandboxMode'
    | 'approvalMode'
    | 'containment'
    | 'classifierVerdict'
    | 'sourceSubagent'
  > & {
    /** Resolved by the host before review. Never derive policy from the display reason. */
    isProtected?: boolean
    isSensitiveCredential?: boolean
    cwd: string
    reason: string
  }

type ToolApprovalDecision =
  | {
      approved: true
      sessionRule?: PermissionSessionRule
      grant?: ApprovalGrantRequest
      modifiedInput?: ToolInput
    }
  | {
      approved: false
      feedback?: string
    }

type ToolApprovalOutcome = boolean | ToolApprovalDecision

type AuthorizationDecisionKind = SessionAuthorizationDecisionKind

/** The evaluator fills optional fields before handing the read-only record to the host. */
type AuthorizationAuditRecord = {
  -readonly [Field in keyof SessionAuthorizationAuditRecord]: SessionAuthorizationAuditRecord[Field]
}

type ToolAuthorizationResult = {
  decision: AuthorizationDecisionKind
  modifiedInput?: ToolInput
  sessionRule?: PermissionSessionRule
  grantId?: string
}

type ToolPermissionGrantContext = {
  readonly sessionId: string
  readonly branchId?: string
  readonly projectId?: string
}

type MutablePermissionClassificationRequest = ToolCall & {
  cwd: string
  operation: ToolOperation
  reason: string
  signal: AbortSignal
  targetPath?: string
  protectionTier?: PathProtectionTier
  isProtected?: boolean
  isSensitiveCredential?: boolean
  intent?: CommandIntent
  activeSandbox?: ActiveBashSandbox
  sandboxPosture?: SandboxPosture
  approvalMode?: ApprovalMode
  mcp?: ToolPermissionData['mcp']
}

type PermissionClassificationRequest = Readonly<MutablePermissionClassificationRequest>

type PermissionClassificationVerdict =
  | { readonly decision: 'allow'; readonly rationale?: string }
  | { readonly decision: 'deny'; readonly reason: string; readonly rationale?: string }
  | { readonly decision: 'escalate'; readonly reason?: string; readonly rationale?: string }

type ResolvedPermissionWatermark =
  | {
      readonly kind: 'ready'
      readonly watermark: string
      /** Classifies using any context already fetched while computing this watermark. */
      readonly classify?: (
        request: PermissionClassificationRequest
      ) => Promise<PermissionClassificationVerdict | null>
    }
  | {
      readonly kind: 'bypass_cache'
    }

interface PermissionClassifier {
  classify(
    request: PermissionClassificationRequest
  ): Promise<PermissionClassificationVerdict | null>
  resolveWatermark?(signal: AbortSignal): Promise<ResolvedPermissionWatermark>
}

type ToolPermissionOptions = PermissionPolicyOptions & {
  requestApproval?: (
    request: ToolApprovalRequest,
    signal: AbortSignal
  ) => Promise<ToolApprovalOutcome>
  /**
   * Optional permission classifier evaluated strictly after `canAutoApprove()` and
   * `SessionApprovalRules.matches()`, and strictly before `requestApproval()`, subject
   * to the Hardline Floor invariants. Errors, timeouts, and malformed verdicts escalate
   * fail-closed to `requestApproval()`.
   */
  classifyPermission?: PermissionClassifier
  /** Optional deadline in ms for `classifyPermission` (defaults to 15_000 ms). */
  classifyPermissionTimeoutMs?: number
  /**
   * When true, commands classified as `dangerous` are hard-blocked before requesting
   * approval, even when an auto-approving host callback is configured.
   */
  blockDangerousCommands?: boolean
  /** Optional session-scoped approval rules (`bash_prefix`, `file_dir`, `mcp_tool`). */
  sessionRules?: SessionApprovalRules
  /** Workers retain local rules only, even when a headless host handles grants itself. */
  allowGrantSuggestions?: boolean
  /** Optional durable approval grant store queried alongside `sessionRules` and persisted on `allow_grant`. */
  approvalGrants?: ApprovalGrantStorePort
  /** Scope identifiers binding durable approval grant lookups and writes. */
  grantContext?: ToolPermissionGrantContext
  /** Invoked whenever the human explicitly approves or modifies a pending tool call. */
  onHumanApprovalConfirmed?: () => void
  /** Invoked around interactive approval waits (`true` before waiting, `false` in `finally`). */
  onApprovalWaitChange?: (waiting: boolean) => void
  /** Optional ref-counted execution timer pause hook invoked around interactive approval waits. */
  pauseTimer?: (reason: string) => () => void
  /** Optional audit callback invoked for every authorization decision. */
  onAuthorizationDecision?: (record: AuthorizationAuditRecord) => void
}

export {
  type AuthorizationAuditRecord,
  type AuthorizationDecisionKind,
  type MutablePermissionClassificationRequest,
  type PermissionClassificationRequest,
  type PermissionClassificationVerdict,
  type PermissionClassifier,
  type ResolvedPermissionWatermark,
  type ToolApprovalDecision,
  type ToolApprovalOutcome,
  type ToolApprovalRequest,
  type ToolAuthorizationResult,
  ToolClassifierBlockedError,
  ToolPermissionDeniedError,
  type ToolPermissionGrantContext,
  type ToolPermissionOptions
}
