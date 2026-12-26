import type { UIMessageChunk } from 'ai'
import * as z from 'zod'
import type {
  ToolOutputDeltaData,
  ToolOutputNestedCall,
  TurnStartRequest,
  TurnStreamEvent
} from '../types/turn'
import { ChatUserMessageSchema, ThinkingSelectionSchema } from './chat'
import { CodeModeExecutionEventSchema } from './code-mode'
import { ContextMeasurementSchema } from './context-measurement'
import { ApprovalModeSchema, PermissionModeSchema, SandboxModeSchema } from './permissions'
import { SessionIdSchema, SteeringReceiptSchema, TurnRequestIdSchema } from './session'
import { SubagentStreamEventSchema } from './subagent'

const ToolOutputNestedCallSchema = z.strictObject({
  toolCallId: z.string().trim().min(1).max(200),
  toolName: z.string().trim().min(1).max(128),
  phase: z.enum(['start', 'delta', 'end', 'paused_approval']),
  isError: z.boolean().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  summary: z.string().max(1000).optional()
}) satisfies z.ZodType<ToolOutputNestedCall>

const ToolOutputDeltaDataSchema = z.strictObject({
  toolCallId: z.string().trim().min(1).max(200),
  toolName: z.string().trim().min(1).max(128),
  stream: z.enum(['preview', 'stderr', 'stdout']),
  delta: z.string(),
  parentToolCallId: z.string().trim().min(1).max(200).optional(),
  nestedCall: ToolOutputNestedCallSchema.optional()
}) satisfies z.ZodType<ToolOutputDeltaData>

const TurnStartRequestSchema = z.object({
  requestId: TurnRequestIdSchema,
  sessionId: SessionIdSchema,
  userMessage: ChatUserMessageSchema,
  thinkingEffort: ThinkingSelectionSchema.optional(),
  permissionMode: PermissionModeSchema.optional(),
  sandboxMode: SandboxModeSchema.optional(),
  approvalMode: ApprovalModeSchema.optional(),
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
])

export {
  ToolOutputDeltaDataSchema,
  ToolOutputNestedCallSchema,
  TurnStartRequestSchema,
  TurnStreamEventSchema
}
