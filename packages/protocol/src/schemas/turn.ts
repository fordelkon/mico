import type { UIMessageChunk } from 'ai'
import * as z from 'zod'
import type { TurnStartRequest, TurnStreamEvent } from '../types/turn'
import { ChatUserMessageSchema, ThinkingSelectionSchema } from './chat'
import { ContextMeasurementSchema } from './context-measurement'
import { PermissionModeSchema } from './permissions'
import { SessionIdSchema, SteeringReceiptSchema, TurnRequestIdSchema } from './session'

const TurnStartRequestSchema = z.object({
  requestId: TurnRequestIdSchema,
  sessionId: SessionIdSchema,
  userMessage: ChatUserMessageSchema,
  thinkingEffort: ThinkingSelectionSchema.optional(),
  permissionMode: PermissionModeSchema.optional(),
  retry: z.boolean().optional(),
  retryRunId: z.string().trim().min(1).optional()
}) satisfies z.ZodType<TurnStartRequest>

const TurnStreamEventSchema: z.ZodType<TurnStreamEvent> = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('steering'),
    requestId: TurnRequestIdSchema,
    receipt: SteeringReceiptSchema
  }),
  z.object({
    type: z.literal('chunk'),
    requestId: TurnRequestIdSchema,
    chunk: z.custom<UIMessageChunk>()
  }),
  z.object({
    type: z.literal('context-measurement'),
    requestId: TurnRequestIdSchema,
    measurement: ContextMeasurementSchema
  }),
  z.object({
    type: z.literal('error'),
    requestId: TurnRequestIdSchema,
    message: z.string().min(1),
    admissionRejected: z.literal(true).optional()
  }),
  z.object({
    type: z.literal('retry'),
    requestId: TurnRequestIdSchema,
    attempt: z.number().int().min(2),
    maxAttempts: z.number().int().min(2),
    retryDelayMs: z.number().int().min(0)
  }),
  z.object({ type: z.literal('cancelled'), requestId: TurnRequestIdSchema }),
  z.object({ type: z.literal('finish'), requestId: TurnRequestIdSchema })
])

export { TurnStartRequestSchema, TurnStreamEventSchema }
