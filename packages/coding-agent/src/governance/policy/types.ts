import type { ToolCall, ToolErrorKind } from '@mico/agent-core'
import type {
  ApprovalGrantRequest,
  ApprovalMode,
  CommandIntent,
  PermissionSessionRule,
  ToolPermissionData
} from '@mico/protocol'

import type { ApprovalGrantStorePort } from '../../ports/governance-store'
import type { ActiveBashSandbox, ToolInput, ToolOperation } from '../../ports/tool-contract'
import type { PathProtectionTier } from '../../workspace/fs/path-policy'
import type { SandboxPosture } from '../sandbox/sandbox-posture'
import type { SessionApprovalRules } from './session-rules'

class ToolPermissionDeniedError extends Error {
  readonly errorKind: ToolErrorKind = 'denied'

  constructor(message: string) {
    super(message)
    this.name = 'ToolPermissionDeniedError'
  }
}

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

type AuthorizationDecisionKind =
  | 'auto_approved'
  | 'user_approved'
  | 'user_modified'
  | 'session_rule_approved'
  | 'user_denied'
  | 'policy_blocked'
  | 'approval_expired'
  | 'approval_cancelled'

type AuthorizationAuditRecord = {
  toolCallId: string
  toolName: string
  argsSha256: string
  decision: AuthorizationDecisionKind
  reason: string
  intent?: CommandIntent
  sandboxMode?: ActiveBashSandbox
  approvalMode?: ApprovalMode
  grantId?: string
  ruleScope?: PermissionSessionRule
  modifiedArgsSha256?: string
  feedback?: string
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

type ClassifyPermissionFn = (
  request: PermissionClassificationRequest
) => Promise<PermissionClassificationVerdict | null>

type ToolPermissionOptions = {
  /** Controls how unresolved tool requests are reviewed. Defaults to `ask`. */
  approvalMode?: ApprovalMode
  /** Active kernel sandbox posture used for containment-first fast paths and taint gating. */
  sandboxPosture?: SandboxPosture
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
  classifyPermission?: ClassifyPermissionFn
  /** Optional deadline in ms for `classifyPermission` (defaults to 15_000 ms). */
  classifyPermissionTimeoutMs?: number
  /**
   * Allows read-only commands and contained workspace checks without prompting.
   * Dangerous commands always require explicit approval (or block).
   */
  autoAllowSafeCommands?: boolean
  /**
   * When true, commands classified as `dangerous` are hard-blocked before requesting
   * approval, even when an auto-approving host callback is configured.
   */
  blockDangerousCommands?: boolean
  /**
   * When true, `file-read` calls targeting sensitive credential files (`.env`, `.env.*`,
   * `.npmrc`, `.yarnrc*`, `.netrc`, `.pypirc`) require explicit approval.
   */
  protectSensitiveReads?: boolean
  /**
   * Active OS sandbox enforcing shell execution.
   * Used to produce accurate command approval reasons.
   */
  activeSandbox?: ActiveBashSandbox
  /**
   * Files or directories denied for reading (`Read`, `Grep`, `Glob`). Matching paths are
   * hard-blocked before requesting approval.
   */
  deniedReadPaths?: readonly string[]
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
  type ClassifyPermissionFn,
  type MutablePermissionClassificationRequest,
  type PermissionClassificationRequest,
  type PermissionClassificationVerdict,
  type ToolApprovalDecision,
  type ToolApprovalOutcome,
  type ToolApprovalRequest,
  type ToolAuthorizationResult,
  ToolClassifierBlockedError,
  ToolPermissionDeniedError,
  type ToolPermissionGrantContext,
  type ToolPermissionOptions
}
