import type { ToolCall, ToolErrorKind } from '@mico/agent-core'
import type {
  CommandIntent,
  PermissionMode,
  PermissionSessionRule,
  ToolPermissionData
} from '@mico/protocol'

import type { ActiveBashSandbox, ToolInput, ToolOperation } from '../../ports/tool-contract'
import type { SessionApprovalRules } from './session-rules'

class ToolPermissionDeniedError extends Error {
  readonly errorKind: ToolErrorKind = 'denied'

  constructor(message: string) {
    super(message)
    this.name = 'ToolPermissionDeniedError'
  }
}

type ToolApprovalRequest = Readonly<ToolCall> &
  Pick<ToolPermissionData, 'mcp' | 'intent' | 'suggestedSessionRule' | 'allowEditInput'> & {
    cwd: string
    reason: string
  }

type ToolApprovalDecision =
  | {
      approved: true
      sessionRule?: PermissionSessionRule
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
  ruleScope?: PermissionSessionRule
  modifiedArgsSha256?: string
  feedback?: string
}

type ToolAuthorizationResult = {
  decision: AuthorizationDecisionKind
  modifiedInput?: ToolInput
  sessionRule?: PermissionSessionRule
}

type MutablePermissionClassificationRequest = ToolCall & {
  cwd: string
  operation: ToolOperation
  reason: string
  signal: AbortSignal
  targetPath?: string
  isProtected?: boolean
  isSensitiveCredential?: boolean
  intent?: CommandIntent
  activeSandbox?: ActiveBashSandbox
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
  permissionMode?: PermissionMode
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
   * When true, strictly validated `read_only` and `workspace_verify` Bash commands run
   * without prompting. Dangerous commands always require explicit approval (or block).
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
   * Active OS sandbox enforcing Bash execution (`'seatbelt'`, `'bwrap'`, or `'none'`).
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
  ToolPermissionDeniedError,
  type ToolPermissionOptions
}
