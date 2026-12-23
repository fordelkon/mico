import * as z from 'zod'

const PermissionModeSchema = z.enum(['default', 'acceptEdits'])
const CommandIntentSchema = z.enum(['read_only', 'workspace_verify', 'standard', 'dangerous'])
const PermissionSessionRuleScopeSchema = z.enum(['bash_prefix', 'file_dir', 'mcp_tool'])
const PermissionSessionRuleSchema = z.strictObject({
  scope: PermissionSessionRuleScopeSchema,
  value: z.string().trim().min(1).max(512)
})
const SuggestedSessionRuleSchema = z.strictObject({
  scope: PermissionSessionRuleScopeSchema,
  value: z.string().trim().min(1).max(512),
  label: z.string().trim().min(1).max(160)
})
const PermissionResponseSchema = z
  .strictObject({
    approvalId: z.string().uuid(),
    decision: z.enum(['allow', 'deny', 'allow_session_rule', 'modify_and_allow']),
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
  })
const ToolPermissionDataSchema = z.object({
  approvalId: z.string().uuid(),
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
  state: z.enum(['pending', 'approved', 'denied', 'cancelled'])
})

type CommandIntent = z.infer<typeof CommandIntentSchema>
type PermissionMode = z.infer<typeof PermissionModeSchema>
type PermissionResponse = z.infer<typeof PermissionResponseSchema>
type PermissionSessionRuleScope = z.infer<typeof PermissionSessionRuleScopeSchema>
type PermissionSessionRule = z.infer<typeof PermissionSessionRuleSchema>
type SuggestedSessionRule = z.infer<typeof SuggestedSessionRuleSchema>
type ToolPermissionData = z.infer<typeof ToolPermissionDataSchema>

export {
  CommandIntentSchema,
  PermissionModeSchema,
  PermissionResponseSchema,
  PermissionSessionRuleSchema,
  PermissionSessionRuleScopeSchema,
  SuggestedSessionRuleSchema,
  ToolPermissionDataSchema
}
export type {
  CommandIntent,
  PermissionMode,
  PermissionResponse,
  PermissionSessionRule,
  PermissionSessionRuleScope,
  SuggestedSessionRule,
  ToolPermissionData
}
