import * as z from 'zod'

const PermissionModeSchema = z.enum(['default', 'acceptEdits'])
const CommandIntentSchema = z.enum(['read_only', 'workspace_verify', 'standard', 'dangerous'])
const PermissionResponseSchema = z.strictObject({
  approvalId: z.string().uuid(),
  decision: z.enum(['allow', 'deny'])
})
const ToolPermissionDataSchema = z.object({
  approvalId: z.string().uuid(),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  cwd: z.string().min(1),
  reason: z.string().min(1),
  input: z.record(z.string(), z.json()),
  intent: CommandIntentSchema.optional(),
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
type ToolPermissionData = z.infer<typeof ToolPermissionDataSchema>

export {
  CommandIntentSchema,
  PermissionModeSchema,
  PermissionResponseSchema,
  ToolPermissionDataSchema
}
export type { CommandIntent, PermissionMode, PermissionResponse, ToolPermissionData }
