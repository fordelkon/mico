import * as z from 'zod'
import {
  ModelEntryIdSchema,
  ProjectIdSchema,
  SessionIdSchema,
  SessionTitleSchema
} from '../primitives/ids.schema'
import { ApprovalModeSchema, SandboxModeSchema } from '../permissions/permissions.schema'
import { ThinkingSelectionSchema } from '../reasoning/reasoning.schema'
import { ChatMessageSchema } from './chat.schema'
import {
  type ExecutionProfileSnapshot,
  type PersistedSession,
  SESSION_RECOVERY_STATUSES,
  type SessionRecovery,
  type SessionSummary
} from './session'
import { SteeringReceiptSchema, TurnFailureSchema } from './turn.schema'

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

export { PersistedSessionSchema, SessionRecoverySchema, SessionSummarySchema }
