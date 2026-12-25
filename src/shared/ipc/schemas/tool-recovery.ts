import { SessionIdSchema } from '@mico/coding-agent/contracts'
import * as z from 'zod'

const identity = {
  runId: z.string().min(1),
  stepIndex: z.number().int().nonnegative(),
  toolCallId: z.string().min(1)
}
const ToolRecoveryRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ sessionId: SessionIdSchema, action: z.literal('review') }),
  z.strictObject({
    sessionId: SessionIdSchema,
    action: z.literal('confirm'),
    ...identity,
    outcome: z.enum(['completed', 'failed', 'not_executed']),
    note: z.string().trim().min(1).max(1000)
  })
])
const ToolRecoveryStateSchema = z.strictObject({
  next: z
    .strictObject({
      ...identity,
      toolName: z.string().min(1),
      argumentsPreview: z.string().max(4096),
      truncated: z.boolean(),
      startedAt: z.number().int().nullable(),
      remaining: z.number().int().positive()
    })
    .nullable()
})

type ToolRecoveryRequest = z.infer<typeof ToolRecoveryRequestSchema>
type ToolRecoveryState = z.infer<typeof ToolRecoveryStateSchema>

export {
  ToolRecoveryRequestSchema,
  ToolRecoveryStateSchema,
  type ToolRecoveryRequest,
  type ToolRecoveryState
}
