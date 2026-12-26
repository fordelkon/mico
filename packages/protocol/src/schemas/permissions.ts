import * as z from 'zod'
import {
  COMMAND_INTENTS,
  PERMISSION_DECISIONS,
  PERMISSION_MODES,
  PERMISSION_SESSION_RULE_SCOPES,
  type PermissionResponse,
  type PermissionSessionRule,
  type SuggestedSessionRule,
  TOOL_PERMISSION_STATES,
  type ToolPermissionData
} from '../types/permissions'

const PermissionModeSchema = z.enum(PERMISSION_MODES)
const CommandIntentSchema = z.enum(COMMAND_INTENTS)
const PermissionSessionRuleScopeSchema = z.enum(PERMISSION_SESSION_RULE_SCOPES)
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
  allowEditInput: z.boolean().optional(),
  mcp: z
    .object({
      serverId: z.uuid(),
      serverName: z.string().min(1).max(128),
      target: z.string().min(1).max(4096)
    })
    .optional(),
  state: z.enum(TOOL_PERMISSION_STATES)
}) satisfies z.ZodType<ToolPermissionData>

export {
  CommandIntentSchema,
  PermissionModeSchema,
  PermissionResponseSchema,
  PermissionSessionRuleSchema,
  PermissionSessionRuleScopeSchema,
  SuggestedSessionRuleSchema,
  ToolPermissionDataSchema
}
