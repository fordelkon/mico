import * as z from 'zod'
import { ContextMeasurementSchema } from '../context/measurement.schema'
import { ApprovalModeSchema, SandboxModeSchema } from '../permissions/permissions.schema'
import { FollowUpIdSchema, SessionIdSchema, TurnRequestIdSchema } from '../primitives/ids.schema'
import { SubagentStreamEventSchema } from '../subagents/subagent.schema'
import { CodeModeExecutionEventSchema } from '../tools/code-mode.schema'
import { decodeToolOutputDeltaData } from '../tools/output'
import { ThinkingSelectionSchema } from '../reasoning/reasoning.schema'
import { ChatUserMessageSchema } from './chat.schema'
import {
  MAX_STEERING_LENGTH,
  matchesTurnSource,
  STEERING_RECEIPT_STATUSES,
  type SteeringReceipt,
  TURN_FAILURE_CODES,
  type TurnFailure,
  type TurnSource,
  type TurnStartRequest,
  type TurnSteerRequest,
  type TurnStreamChunk,
  type TurnStreamEvent
} from './turn'

const TurnFailureCodeSchema = z.enum(TURN_FAILURE_CODES)

const TurnFailureSchema = z.object({
  code: TurnFailureCodeSchema,
  message: z.string()
}) satisfies z.ZodType<TurnFailure>

const TurnSteerRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  requestId: TurnRequestIdSchema,
  id: z.string().trim().min(1).max(128),
  text: z.string().trim().min(1).max(MAX_STEERING_LENGTH)
}) satisfies z.ZodType<TurnSteerRequest>

const SteeringReceiptSchema = TurnSteerRequestSchema.extend({
  turnId: z.string().min(1),
  turnOrdinal: z.number().int().positive(),
  status: z.enum(STEERING_RECEIPT_STATUSES)
}) satisfies z.ZodType<SteeringReceipt>

const TurnSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('new') }),
  z.strictObject({ kind: z.literal('queued'), itemId: FollowUpIdSchema }),
  z.strictObject({ kind: z.literal('retry'), runId: z.string().trim().min(1) })
]) satisfies z.ZodType<TurnSource>

const TurnStartRequestSchema = z
  .strictObject({
    requestId: TurnRequestIdSchema,
    sessionId: SessionIdSchema,
    userMessage: ChatUserMessageSchema,
    thinkingEffort: ThinkingSelectionSchema.optional(),
    sandboxMode: SandboxModeSchema.optional(),
    approvalMode: ApprovalModeSchema.optional(),
    source: TurnSourceSchema.optional()
  })
  .refine(matchesTurnSource, {
    message: 'The request ID does not match the turn source.'
  }) satisfies z.ZodType<TurnStartRequest>

const TurnStreamEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('steering'),
    requestId: TurnRequestIdSchema,
    receipt: SteeringReceiptSchema
  }),
  z.object({
    type: z.literal('chunk'),
    requestId: TurnRequestIdSchema,
    chunk: z
      .custom<TurnStreamChunk>()
      .refine(
        (chunk) =>
          chunk?.type !== 'data-tool-output-delta' ||
          decodeToolOutputDeltaData(chunk.data) !== undefined,
        { message: 'Invalid tool output delta.' }
      )
  }),
  z.object({
    type: z.literal('context-measurement'),
    requestId: TurnRequestIdSchema,
    measurement: ContextMeasurementSchema
  }),
  z.object({
    type: z.literal('code-mode'),
    requestId: TurnRequestIdSchema,
    event: CodeModeExecutionEventSchema
  }),
  z.object({
    type: z.literal('subagent'),
    requestId: TurnRequestIdSchema,
    event: SubagentStreamEventSchema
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
]) satisfies z.ZodType<TurnStreamEvent>

export {
  SteeringReceiptSchema,
  TurnFailureSchema,
  TurnStartRequestSchema,
  TurnSteerRequestSchema,
  TurnStreamEventSchema
}
