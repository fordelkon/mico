import * as z from 'zod'
import type { TurnStreamChunk } from '../types/stream'
import { decodeToolOutputDeltaData, decodeToolOutputNestedCall } from '../types/tool-output'
import {
  matchesTurnSource,
  type TurnSource,
  type TurnStartRequest,
  type TurnStreamEvent
} from '../types/turn'
import { ChatUserMessageSchema, ThinkingSelectionSchema } from './chat'
import { CodeModeExecutionEventSchema } from './code-mode'
import { ContextMeasurementSchema } from './context-measurement'
import { ApprovalModeSchema, SandboxModeSchema } from './permissions'
import { SessionIdSchema, SteeringReceiptSchema, TurnRequestIdSchema } from './session'
import { SubagentStreamEventSchema } from './subagent'

const ToolOutputNestedCallSchema = z.custom().transform((input, ctx) => {
  const call = decodeToolOutputNestedCall(input)
  if (call) return call
  ctx.addIssue({ code: 'custom', message: 'Invalid nested tool call.' })
  return z.NEVER
})

const ToolOutputDeltaDataSchema = z.custom().transform((input, ctx) => {
  const output = decodeToolOutputDeltaData(input)
  if (output) return output
  ctx.addIssue({ code: 'custom', message: 'Invalid tool output delta.' })
  return z.NEVER
})

const FollowUpIdSchema = z.string().trim().min(1).max(64)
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
  FollowUpIdSchema,
  ToolOutputDeltaDataSchema,
  ToolOutputNestedCallSchema,
  TurnStartRequestSchema,
  TurnStreamEventSchema
}
