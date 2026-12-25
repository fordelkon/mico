import {
  SessionIdSchema,
  TaskGraphSnapshotSchema,
  TaskProgressSchema
} from '@mico/coding-agent/contracts'
import * as z from 'zod'

const MAX_PLAN_CONSTRAINTS = 50
const MAX_PLAN_FOLDS = 50

const SessionPlanConstraintSchema = z.object({
  id: z.string().min(1),
  kind: z.string(),
  content: z.string(),
  createdAt: z.number().int().nonnegative()
})

const SessionPlanFoldSchema = z.object({
  id: z.string().min(1),
  summary: z.string(),
  startSequence: z.number().int().positive(),
  endSequence: z.number().int().positive(),
  estimatedSavedTokens: z.number().int().nonnegative(),
  retainedHandlesCount: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative()
})

const SessionPlanTaintSchema = z.object({
  privateDataRead: z.boolean(),
  untrustedExternalIngested: z.boolean()
})

const SessionPlanStateSchema = z.object({
  sessionId: SessionIdSchema,
  taskGraph: TaskGraphSnapshotSchema,
  taskProgress: TaskProgressSchema.nullable(),
  constraints: z.array(SessionPlanConstraintSchema).max(MAX_PLAN_CONSTRAINTS),
  folds: z.array(SessionPlanFoldSchema).max(MAX_PLAN_FOLDS),
  taint: SessionPlanTaintSchema
})

type SessionPlanConstraint = z.infer<typeof SessionPlanConstraintSchema>
type SessionPlanFold = z.infer<typeof SessionPlanFoldSchema>
type SessionPlanTaint = z.infer<typeof SessionPlanTaintSchema>
type SessionPlanState = z.infer<typeof SessionPlanStateSchema>

export type { SessionPlanConstraint, SessionPlanFold, SessionPlanState, SessionPlanTaint }
export {
  MAX_PLAN_CONSTRAINTS,
  MAX_PLAN_FOLDS,
  SessionPlanConstraintSchema,
  SessionPlanFoldSchema,
  SessionPlanStateSchema,
  SessionPlanTaintSchema
}
