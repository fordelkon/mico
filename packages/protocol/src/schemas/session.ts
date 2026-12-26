import * as z from 'zod'
import {
  type ExecutionProfileSnapshot,
  MAX_STEERING_LENGTH,
  type PersistedSession,
  SESSION_RECOVERY_STATUSES,
  type SessionRecovery,
  type SessionSummary,
  STEERING_RECEIPT_STATUSES,
  type SteeringReceipt,
  type TurnSteerRequest
} from '../types/session'
import { ChatMessageSchema, ThinkingSelectionSchema } from './chat'
import { ApprovalModeSchema, SandboxModeSchema } from './permissions'
import { TurnFailureSchema } from './turn-failure'

const ModelEntryIdSchema = z.string().trim().min(1)
const SessionIdSchema = z.string().trim().min(1)
const TurnRequestIdSchema = z.string().trim().min(1)
const ProjectIdSchema = z.string().trim().min(1)
const SessionTitleSchema = z.string().trim().min(1).max(200)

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

const ExecutionProfileSnapshotSchema = z.object({
  modelEntryId: ModelEntryIdSchema,
  providerId: z.string().trim().min(1),
  modelId: z.string().trim().min(1),
  thinkingEffort: ThinkingSelectionSchema,
  configurationDigest: z.string().trim().min(1)
}) satisfies z.ZodType<ExecutionProfileSnapshot>

const SessionSummarySchema = z.object({
  id: SessionIdSchema,
  branchId: z.string().min(1).optional(),
  branchName: z.string().min(1).optional(),
  title: SessionTitleSchema,
  projectId: ProjectIdSchema.nullable().optional(),
  cwd: z.string().trim().min(1).nullable().optional(),
  defaultProfile: ExecutionProfileSnapshotSchema.nullable(),
  sandboxMode: SandboxModeSchema.optional(),
  approvalMode: ApprovalModeSchema.optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  lastActivityAt: z.number().int().nonnegative()
}) satisfies z.ZodType<SessionSummary>

const SessionRecoverySchema = z.object({
  runId: z.string().min(1),
  turnId: z.string().min(1),
  status: z.enum(SESSION_RECOVERY_STATUSES),
  failure: TurnFailureSchema,
  canRetry: z.boolean(),
  retryVia: z.literal('goals').optional(),
  blockedReason: z.string().optional()
}) satisfies z.ZodType<SessionRecovery>

const PersistedSessionSchema = SessionSummarySchema.extend({
  messages: z.array(ChatMessageSchema),
  steering: z.array(SteeringReceiptSchema).optional(),
  recovery: SessionRecoverySchema.nullable().optional()
}) satisfies z.ZodType<PersistedSession>

export {
  ExecutionProfileSnapshotSchema,
  ModelEntryIdSchema,
  PersistedSessionSchema,
  ProjectIdSchema,
  SessionIdSchema,
  SessionRecoverySchema,
  SessionSummarySchema,
  SessionTitleSchema,
  SteeringReceiptSchema,
  TurnRequestIdSchema,
  TurnSteerRequestSchema
}
