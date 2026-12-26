import {
  ApprovalModeSchema,
  ProjectIdSchema,
  SandboxModeSchema,
  SessionIdSchema,
  SessionTitleSchema
} from '@mico/protocol/schemas'
import * as z from 'zod'

const CreateSessionRequestSchema = z.object({
  title: SessionTitleSchema,
  projectId: ProjectIdSchema.optional(),
  sandboxMode: SandboxModeSchema.optional(),
  approvalMode: ApprovalModeSchema.optional()
})

const SetSessionExecutionModesRequestSchema = z
  .strictObject({
    sessionId: SessionIdSchema,
    sandboxMode: SandboxModeSchema.optional(),
    approvalMode: ApprovalModeSchema.optional()
  })
  .refine(
    (value) => value.sandboxMode !== undefined || value.approvalMode !== undefined,
    'Specify at least one execution mode to update.'
  )

/**
 * Durable terminal outcome of one manual summary. `accepted` carries the
 * checkpoint id recorded with the summary; `cancelled` and `failed` are
 * recorded as durable notices before the outcome reaches the renderer.
 */
const CompactionOutcomeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('accepted'), checkpointEventId: z.string().min(1) }),
  z.object({ status: z.literal('cancelled') }),
  z.object({ status: z.literal('failed'), message: z.string().min(1) })
])

const CompactionRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  requestId: z.string().trim().min(1).max(200)
})

type CompactionOutcome = z.output<typeof CompactionOutcomeSchema>
type SetSessionExecutionModesRequest = z.output<typeof SetSessionExecutionModesRequestSchema>

export {
  type CompactionOutcome,
  CompactionOutcomeSchema,
  CompactionRequestSchema,
  CreateSessionRequestSchema,
  type SetSessionExecutionModesRequest,
  SetSessionExecutionModesRequestSchema
}
