import * as z from 'zod'
import { ChatMessageSchema, ThinkingSelectionSchema } from './chat'
const ModelEntryIdSchema = z.string().trim().min(1)

const SessionIdSchema = z.string().trim().min(1)
const TurnRequestIdSchema = z.string().trim().min(1)
const MAX_STEERING_LENGTH = 8_192
const MAX_STEERING_UPDATES = 32
const TurnSteerRequestSchema = z.strictObject({
  sessionId: SessionIdSchema,
  requestId: TurnRequestIdSchema,
  id: z.string().trim().min(1).max(128),
  text: z.string().trim().min(1).max(MAX_STEERING_LENGTH)
})
const SteeringReceiptSchema = TurnSteerRequestSchema.extend({
  turnId: z.string().min(1),
  turnOrdinal: z.number().int().positive(),
  status: z.enum(['pending', 'applied', 'expired'])
})
type TurnSteerRequest = z.infer<typeof TurnSteerRequestSchema>
type SteeringReceipt = z.infer<typeof SteeringReceiptSchema>
const ProjectIdSchema = z.string().trim().min(1)
const SessionTitleSchema = z.string().trim().min(1).max(200)
const ExecutionProfileSnapshotSchema = z.object({
  modelEntryId: ModelEntryIdSchema,
  providerId: z.string().trim().min(1),
  modelId: z.string().trim().min(1),
  thinkingEffort: ThinkingSelectionSchema,
  configurationDigest: z.string().trim().min(1)
})
const SessionSummarySchema = z.object({
  id: SessionIdSchema,
  branchId: z.string().min(1).optional(),
  branchName: z.string().min(1).optional(),
  title: SessionTitleSchema,
  projectId: ProjectIdSchema.nullable().optional(),
  cwd: z.string().trim().min(1).nullable().optional(),
  defaultProfile: ExecutionProfileSnapshotSchema.nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  lastActivityAt: z.number().int().nonnegative()
})
const SessionRecoverySchema = z.object({
  runId: z.string().min(1),
  turnId: z.string().min(1),
  status: z.enum(['failed', 'interrupted']),
  failure: z.object({
    code: z.enum([
      'provider_error',
      'step_limit',
      'token_limit',
      'aborted',
      'no_model',
      'process_interrupted'
    ]),
    message: z.string()
  }),
  canRetry: z.boolean(),
  blockedReason: z.string().optional()
})
type SessionRecovery = z.infer<typeof SessionRecoverySchema>
const PersistedSessionSchema = SessionSummarySchema.extend({
  messages: z.array(ChatMessageSchema),
  steering: z.array(SteeringReceiptSchema).optional(),
  recovery: SessionRecoverySchema.nullable().optional()
})

type ExecutionProfileSnapshot = z.infer<typeof ExecutionProfileSnapshotSchema>
type SessionSummary = z.infer<typeof SessionSummarySchema>
type PersistedSession = z.infer<typeof PersistedSessionSchema>

export type { ExecutionProfileSnapshot, PersistedSession, SessionRecovery, SessionSummary }
export {
  MAX_STEERING_LENGTH,
  MAX_STEERING_UPDATES,
  TurnRequestIdSchema,
  TurnSteerRequestSchema,
  SteeringReceiptSchema,
  type TurnSteerRequest,
  type SteeringReceipt,
  ModelEntryIdSchema,
  ExecutionProfileSnapshotSchema,
  PersistedSessionSchema,
  ProjectIdSchema,
  SessionIdSchema,
  SessionRecoverySchema,
  SessionSummarySchema,
  SessionTitleSchema
}
