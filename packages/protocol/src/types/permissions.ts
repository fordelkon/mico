import type { JsonObject } from './json'

const PERMISSION_MODES = ['default', 'acceptEdits'] as const
const COMMAND_INTENTS = ['read_only', 'workspace_verify', 'standard', 'dangerous'] as const
const PERMISSION_SESSION_RULE_SCOPES = ['bash_prefix', 'file_dir', 'mcp_tool'] as const
const PERMISSION_DECISIONS = ['allow', 'deny', 'allow_session_rule', 'modify_and_allow'] as const
const TOOL_PERMISSION_STATES = ['pending', 'approved', 'denied', 'cancelled'] as const

type PermissionMode = (typeof PERMISSION_MODES)[number]
type CommandIntent = (typeof COMMAND_INTENTS)[number]
type PermissionSessionRuleScope = (typeof PERMISSION_SESSION_RULE_SCOPES)[number]
type PermissionDecision = (typeof PERMISSION_DECISIONS)[number]
type ToolPermissionState = (typeof TOOL_PERMISSION_STATES)[number]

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
  modifiedInput?: JsonObject
  feedback?: string
}

type ToolPermissionMcpContext = {
  serverId: string
  serverName: string
  target: string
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
  allowEditInput?: boolean
  mcp?: ToolPermissionMcpContext
  state: ToolPermissionState
}

export type {
  CommandIntent,
  PermissionDecision,
  PermissionMode,
  PermissionResponse,
  PermissionSessionRule,
  PermissionSessionRuleScope,
  SuggestedSessionRule,
  ToolPermissionData,
  ToolPermissionMcpContext,
  ToolPermissionState
}
export {
  COMMAND_INTENTS,
  PERMISSION_DECISIONS,
  PERMISSION_MODES,
  PERMISSION_SESSION_RULE_SCOPES,
  TOOL_PERMISSION_STATES
}
