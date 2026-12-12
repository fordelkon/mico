import { SessionIdSchema } from '@mico/coding-agent/contracts'
import * as z from 'zod'

const FOLLOW_UP_LIMIT = 10
const FOLLOW_UP_TEXT_LIMIT = 65536
const FOLLOW_UP_PREFIX = 'follow-up:'

const id = z.string().trim().min(1).max(64)
const text = z.string().trim().min(1).max(FOLLOW_UP_TEXT_LIMIT)
const FollowUpsSchema = z.array(z.object({ id, text })).max(FOLLOW_UP_LIMIT)
const FollowUpRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ sessionId: SessionIdSchema, action: z.literal('add'), id, text }),
  z.strictObject({ sessionId: SessionIdSchema, action: z.literal('edit'), id, text }),
  z.strictObject({
    sessionId: SessionIdSchema,
    action: z.literal('swap'),
    firstId: id,
    secondId: id
  }),
  z.strictObject({ sessionId: SessionIdSchema, action: z.literal('remove'), id }),
  z.strictObject({ sessionId: SessionIdSchema, action: z.literal('list') })
])

type FollowUp = z.output<typeof FollowUpsSchema>[number]
type FollowUpRequest = z.output<typeof FollowUpRequestSchema>

export {
  FOLLOW_UP_LIMIT,
  FOLLOW_UP_TEXT_LIMIT,
  FOLLOW_UP_PREFIX,
  FollowUpsSchema,
  FollowUpRequestSchema,
  id as FollowUpIdSchema,
  type FollowUp,
  type FollowUpRequest
}
