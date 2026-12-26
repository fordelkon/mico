import type { JsonObject } from './json'

const PERMISSION_MODES = ['default', 'acceptEdits'] as const
const SANDBOX_MODES = ['read-only', 'workspace-write', 'full-access'] as const
const APPROVAL_MODES = ['plan', 'ask', 'accept-edits', 'auto', 'dont-ask'] as const
const OS_SANDBOX_BACKENDS = ['seatbelt', 'bwrap', 'none'] as const
const SANDBOX_NETWORK_POLICIES = ['deny', 'allowlist-proxy', 'unrestricted'] as const
const APPROVAL_GRANT_SCOPES = ['turn', 'session', 'workspace', 'global'] as const
const APPROVAL_GRANT_MATCHERS = [
  'bash_prefix',
  'file_dir',
  'mcp_tool',
  'network_domain',
  'code_mode_edit_plan'
] as const
const COMMAND_INTENTS = ['read_only', 'workspace_verify', 'standard', 'dangerous'] as const
const PERMISSION_SESSION_RULE_SCOPES = ['bash_prefix', 'file_dir', 'mcp_tool'] as const
const PERMISSION_DECISIONS = [
  'allow',
  'deny',
  'allow_session_rule',
  'allow_grant',
  'modify_and_allow'
] as const
const TOOL_PERMISSION_STATES = ['pending', 'approved', 'denied', 'cancelled'] as const

type PermissionMode = (typeof PERMISSION_MODES)[number]
type SandboxMode = (typeof SANDBOX_MODES)[number]
type ApprovalMode = (typeof APPROVAL_MODES)[number]
type OsSandboxBackend = (typeof OS_SANDBOX_BACKENDS)[number]
type SandboxNetworkPolicy = (typeof SANDBOX_NETWORK_POLICIES)[number]
type ApprovalGrantScope = (typeof APPROVAL_GRANT_SCOPES)[number]
type ApprovalGrantMatcherKind = (typeof APPROVAL_GRANT_MATCHERS)[number]
type CommandIntent = (typeof COMMAND_INTENTS)[number]
type PermissionSessionRuleScope = (typeof PERMISSION_SESSION_RULE_SCOPES)[number]
type PermissionDecision = (typeof PERMISSION_DECISIONS)[number]
type ToolPermissionState = (typeof TOOL_PERMISSION_STATES)[number]

type SessionExecutionModes = {
  sandboxMode: SandboxMode
  approvalMode: ApprovalMode
}

type SandboxContainmentStatus = {
  backend: OsSandboxBackend
  active: boolean
  networkPolicy: SandboxNetworkPolicy
  writableRoots?: string[]
  degradedReason?: string
}

type ApprovalGrantRequest = {
  scope: ApprovalGrantScope
  matcherKind: ApprovalGrantMatcherKind
  matcherValue: string
  schemaDigest?: string
  expiresAt?: number
}

type ApprovalGrant = {
  id: string
  scope: ApprovalGrantScope
  matcherKind: ApprovalGrantMatcherKind
  matcherValue: string
  schemaDigest?: string
  createdAt: number
  expiresAt?: number
  sessionId?: string
  workspaceId?: string
  revokedAt?: number | null
}

type SuggestedApprovalGrant = {
  scope: ApprovalGrantScope
  matcherKind: ApprovalGrantMatcherKind
  matcherValue: string
  label: string
  schemaDigest?: string
}

type ToolPermissionSubagentOrigin = {
  subagentRunId: string
  workerId: string
  role: string
}

type ToolPermissionClassifierVerdict = {
  decision: 'escalate' | 'deny'
  rationale?: string
}

type PermissionSessionRule = {
  scope: PermissionSessionRuleScope
  value: string
}

type SuggestedSessionRule = {
  scope: PermissionSessionRuleScope
  value: string
  label: string
}

type PermissionResponse = {
  approvalId: string
  decision: PermissionDecision
  sessionRule?: PermissionSessionRule
  grant?: ApprovalGrantRequest
  modifiedInput?: JsonObject
  feedback?: string
}

type ToolPermissionMcpContext = {
  serverId: string
  serverName: string
  target: string
  schemaDigest?: string
}

type ToolPermissionData = {
  approvalId: string
  toolCallId: string
  toolName: string
  cwd: string
  reason: string
  input: JsonObject
  intent?: CommandIntent
  suggestedSessionRule?: SuggestedSessionRule
  suggestedGrant?: SuggestedApprovalGrant
  allowEditInput?: boolean
  mcp?: ToolPermissionMcpContext
  sandboxMode?: SandboxMode
  approvalMode?: ApprovalMode
  containment?: SandboxContainmentStatus
  sourceSubagent?: ToolPermissionSubagentOrigin
  classifierVerdict?: ToolPermissionClassifierVerdict
  state: ToolPermissionState
}

const SANDBOX_MODE_RANK = {
  'read-only': 0,
  'workspace-write': 1,
  'full-access': 2
} as const satisfies Readonly<Record<SandboxMode, number>>

/**
 * Privilege lattice for approval modes (strictly ascending permissiveness):
 * `plan` (read-only planning) < `dont-ask` (fail-closed headless deny) <
 * `ask` (interactive prompt) < `accept-edits` (auto-approve workspace edits) <
 * `auto` (classifier-assisted auto approval within an active OS sandbox).
 */
const APPROVAL_MODE_RANK = {
  plan: 0,
  'dont-ask': 1,
  ask: 2,
  'accept-edits': 3,
  auto: 4
} as const satisfies Readonly<Record<ApprovalMode, number>>

/** Projects orthogonal execution modes down to the legacy 2-value `PermissionMode` fail-closed. */
function toLegacyPermissionMode(modes: SessionExecutionModes): PermissionMode {
  if (modes.sandboxMode === 'read-only') return 'default'
  return modes.approvalMode === 'accept-edits' || modes.approvalMode === 'auto'
    ? 'acceptEdits'
    : 'default'
}

/** Lifts a legacy 2-value `PermissionMode` into orthogonal `SessionExecutionModes`. */
function fromLegacyPermissionMode(mode: PermissionMode): SessionExecutionModes {
  if (mode === 'acceptEdits') {
    return { sandboxMode: 'workspace-write', approvalMode: 'accept-edits' }
  }
  return { sandboxMode: 'workspace-write', approvalMode: 'ask' }
}

/** Normalizes a raw legacy permission mode string to a valid `PermissionMode`, failing closed to `'default'`. */
function normalizeLegacyPermissionMode(mode: string | null | undefined): PermissionMode {
  const normalized = mode?.trim()
  if (normalized === 'acceptEdits' || normalized === 'accept-edits') return 'acceptEdits'
  return 'default'
}

/**
 * Monotonic sandbox attenuation: inherits `parent` when `requested` is omitted,
 * allows narrowing toward `'read-only'`, and never widens above `parent`.
 */
function attenuateSandboxMode(parent: SandboxMode, requested?: SandboxMode): SandboxMode {
  if (requested === undefined) return parent
  return SANDBOX_MODE_RANK[requested] <= SANDBOX_MODE_RANK[parent] ? requested : parent
}

/**
 * Monotonic approval attenuation: inherits `parent` when `requested` is omitted,
 * allows narrowing along the privilege lattice, and never widens above `parent`.
 */
function attenuateApprovalMode(parent: ApprovalMode, requested?: ApprovalMode): ApprovalMode {
  if (requested === undefined) return parent
  return APPROVAL_MODE_RANK[requested] <= APPROVAL_MODE_RANK[parent] ? requested : parent
}

/**
 * Auto-approval requires non-full-access sandbox bounds, active OS containment
 * (`seatbelt` or `bwrap`), and an available classifier. Fails closed otherwise.
 */
function canUseAutoApproval(
  sandboxMode: SandboxMode,
  containment?: SandboxContainmentStatus,
  classifierAvailable = true
): boolean {
  if (!classifierAvailable) return false
  if (sandboxMode === 'full-access') return false
  if (containment === undefined) return false
  return containment.active && containment.backend !== 'none'
}

export type {
  ApprovalGrant,
  ApprovalGrantMatcherKind,
  ApprovalGrantRequest,
  ApprovalGrantScope,
  ApprovalMode,
  CommandIntent,
  OsSandboxBackend,
  PermissionDecision,
  PermissionMode,
  PermissionResponse,
  PermissionSessionRule,
  PermissionSessionRuleScope,
  SandboxContainmentStatus,
  SandboxMode,
  SandboxNetworkPolicy,
  SessionExecutionModes,
  SuggestedApprovalGrant,
  SuggestedSessionRule,
  ToolPermissionClassifierVerdict,
  ToolPermissionData,
  ToolPermissionMcpContext,
  ToolPermissionState,
  ToolPermissionSubagentOrigin
}
export {
  APPROVAL_GRANT_MATCHERS,
  APPROVAL_GRANT_SCOPES,
  APPROVAL_MODES,
  attenuateApprovalMode,
  attenuateSandboxMode,
  COMMAND_INTENTS,
  canUseAutoApproval,
  fromLegacyPermissionMode,
  normalizeLegacyPermissionMode,
  OS_SANDBOX_BACKENDS,
  PERMISSION_DECISIONS,
  PERMISSION_MODES,
  PERMISSION_SESSION_RULE_SCOPES,
  SANDBOX_MODES,
  SANDBOX_NETWORK_POLICIES,
  TOOL_PERMISSION_STATES,
  toLegacyPermissionMode
}
