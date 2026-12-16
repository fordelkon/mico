import { ProjectIdSchema, SessionIdSchema, SessionTitleSchema } from '@mico/coding-agent/contracts'
import * as z from 'zod'

const CreateSessionRequestSchema = z.object({
  title: SessionTitleSchema,
  projectId: ProjectIdSchema.optional()
})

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

export {
  type CompactionOutcome,
  CompactionOutcomeSchema,
  CompactionRequestSchema,
  CreateSessionRequestSchema
}
