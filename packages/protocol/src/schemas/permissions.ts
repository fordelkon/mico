import * as z from 'zod'
import {
  APPROVAL_GRANT_MATCHERS,
  APPROVAL_GRANT_SCOPES,
  APPROVAL_MODES,
  type ApprovalGrant,
  type ApprovalGrantRequest,
  COMMAND_INTENTS,
  OS_SANDBOX_BACKENDS,
  PERMISSION_DECISIONS,
  PERMISSION_MODES,
  PERMISSION_SESSION_RULE_SCOPES,
  type PermissionResponse,
  type PermissionSessionRule,
  SANDBOX_MODES,
  SANDBOX_NETWORK_POLICIES,
  type SandboxContainmentStatus,
  type SessionExecutionModes,
  type SuggestedApprovalGrant,
  type SuggestedSessionRule,
  TOOL_PERMISSION_STATES,
  type ToolPermissionClassifierVerdict,
  type ToolPermissionData,
  type ToolPermissionMcpContext,
  type ToolPermissionSubagentOrigin
} from '../types/permissions'

const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/)

const PermissionModeSchema = z.enum(PERMISSION_MODES)
const SandboxModeSchema = z.enum(SANDBOX_MODES)
const ApprovalModeSchema = z.enum(APPROVAL_MODES)
const OsSandboxBackendSchema = z.enum(OS_SANDBOX_BACKENDS)
const SandboxNetworkPolicySchema = z.enum(SANDBOX_NETWORK_POLICIES)
const ApprovalGrantScopeSchema = z.enum(APPROVAL_GRANT_SCOPES)
const ApprovalGrantMatcherKindSchema = z.enum(APPROVAL_GRANT_MATCHERS)
const CommandIntentSchema = z.enum(COMMAND_INTENTS)
const PermissionSessionRuleScopeSchema = z.enum(PERMISSION_SESSION_RULE_SCOPES)

const SessionExecutionModesSchema = z.strictObject({
  sandboxMode: SandboxModeSchema,
  approvalMode: ApprovalModeSchema
}) satisfies z.ZodType<SessionExecutionModes>

const SandboxContainmentStatusSchema = z.strictObject({
  backend: OsSandboxBackendSchema,
  active: z.boolean(),
  networkPolicy: SandboxNetworkPolicySchema,
  writableRoots: z.array(z.string().min(1).max(1024)).max(64).optional(),
  degradedReason: z.string().trim().min(1).max(512).optional()
}) satisfies z.ZodType<SandboxContainmentStatus>

const ApprovalGrantRequestSchema = z.strictObject({
  scope: ApprovalGrantScopeSchema,
  matcherKind: ApprovalGrantMatcherKindSchema,
  matcherValue: z.string().trim().min(1).max(512),
  schemaDigest: sha256Hex.optional(),
  expiresAt: z.number().int().positive().optional()
}) satisfies z.ZodType<ApprovalGrantRequest>

const ApprovalGrantSchema = ApprovalGrantRequestSchema.extend({
  id: z.string().trim().min(1).max(128),
  createdAt: z.number().int().nonnegative(),
  sessionId: z.string().trim().min(1).max(128).optional(),
  workspaceId: z.string().trim().min(1).max(512).optional(),
  revokedAt: z.number().int().nonnegative().nullable().optional()
}) satisfies z.ZodType<ApprovalGrant>

const SuggestedApprovalGrantSchema = z.strictObject({
  scope: ApprovalGrantScopeSchema,
  matcherKind: ApprovalGrantMatcherKindSchema,
  matcherValue: z.string().trim().min(1).max(512),
  label: z.string().trim().min(1).max(160),
  schemaDigest: sha256Hex.optional()
}) satisfies z.ZodType<SuggestedApprovalGrant>

const ToolPermissionSubagentOriginSchema = z.strictObject({
  subagentRunId: z.string().trim().min(1).max(128),
  workerId: z.string().trim().min(1).max(128),
  role: z.string().trim().min(1).max(64)
}) satisfies z.ZodType<ToolPermissionSubagentOrigin>

const ToolPermissionClassifierVerdictSchema = z.strictObject({
  decision: z.enum(['escalate', 'deny']),
  rationale: z.string().trim().min(1).max(1000).optional()
}) satisfies z.ZodType<ToolPermissionClassifierVerdict>

const ToolPermissionMcpContextSchema = z.object({
  serverId: z.uuid(),
  serverName: z.string().min(1).max(128),
  target: z.string().min(1).max(4096),
  schemaDigest: sha256Hex.optional()
}) satisfies z.ZodType<ToolPermissionMcpContext>

const PermissionSessionRuleSchema = z.strictObject({
  scope: PermissionSessionRuleScopeSchema,
  value: z.string().trim().min(1).max(512)
}) satisfies z.ZodType<PermissionSessionRule>

const SuggestedSessionRuleSchema = z.strictObject({
  scope: PermissionSessionRuleScopeSchema,
  value: z.string().trim().min(1).max(512),
  label: z.string().trim().min(1).max(160)
}) satisfies z.ZodType<SuggestedSessionRule>

const PermissionResponseSchema = z
  .strictObject({
    approvalId: z.uuid(),
    decision: z.enum(PERMISSION_DECISIONS),
    sessionRule: PermissionSessionRuleSchema.optional(),
    grant: ApprovalGrantRequestSchema.optional(),
    modifiedInput: z.record(z.string(), z.json()).optional(),
    feedback: z.string().trim().max(1000).optional()
  })
  .superRefine((value, ctx) => {
    if (value.decision === 'allow_session_rule' && !value.sessionRule) {
      ctx.addIssue({
        code: 'custom',
        path: ['sessionRule'],
        message: 'A session rule is required when decision is allow_session_rule.'
      })
    }
    if (value.decision === 'allow_grant' && !value.grant) {
      ctx.addIssue({
        code: 'custom',
        path: ['grant'],
        message: 'An approval grant is required when decision is allow_grant.'
      })
    }
    if (value.decision === 'modify_and_allow' && !value.modifiedInput) {
      ctx.addIssue({
        code: 'custom',
        path: ['modifiedInput'],
        message: 'Modified tool input is required when decision is modify_and_allow.'
      })
    }
  }) satisfies z.ZodType<PermissionResponse>

const ToolPermissionDataSchema = z.object({
  approvalId: z.uuid(),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  cwd: z.string().min(1),
  reason: z.string().min(1),
  input: z.record(z.string(), z.json()),
  intent: CommandIntentSchema.optional(),
  suggestedSessionRule: SuggestedSessionRuleSchema.optional(),
  suggestedGrant: SuggestedApprovalGrantSchema.optional(),
  allowEditInput: z.boolean().optional(),
  mcp: ToolPermissionMcpContextSchema.optional(),
  sandboxMode: SandboxModeSchema.optional(),
  approvalMode: ApprovalModeSchema.optional(),
  containment: SandboxContainmentStatusSchema.optional(),
  sourceSubagent: ToolPermissionSubagentOriginSchema.optional(),
  classifierVerdict: ToolPermissionClassifierVerdictSchema.optional(),
  state: z.enum(TOOL_PERMISSION_STATES)
}) satisfies z.ZodType<ToolPermissionData>

export {
  ApprovalGrantMatcherKindSchema,
  ApprovalGrantRequestSchema,
  ApprovalGrantSchema,
  ApprovalGrantScopeSchema,
  ApprovalModeSchema,
  CommandIntentSchema,
  OsSandboxBackendSchema,
  PermissionModeSchema,
  PermissionResponseSchema,
  PermissionSessionRuleSchema,
  PermissionSessionRuleScopeSchema,
  SandboxContainmentStatusSchema,
  SandboxModeSchema,
  SandboxNetworkPolicySchema,
  SessionExecutionModesSchema,
  SuggestedApprovalGrantSchema,
  SuggestedSessionRuleSchema,
  ToolPermissionClassifierVerdictSchema,
  ToolPermissionDataSchema,
  ToolPermissionMcpContextSchema,
  ToolPermissionSubagentOriginSchema
}
