import * as z from 'zod'
import { SessionIdSchema } from '@mico/protocol/schemas'
import { SessionPlanStateSchema } from './plan-state'

const id = z.string().trim().min(1).max(512)
const session = { sessionId: SessionIdSchema }
const branch = { ...session, branchId: id }
const content = z.string().trim().min(1).max(4096)
const SessionActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...session, action: z.literal('read') }),
  z.strictObject({
    ...branch,
    action: z.literal('fork'),
    head: id,
    name: z.string().trim().min(1).max(80)
  }),
  z.strictObject({ ...branch, action: z.literal('switch'), target: id }),
  z.strictObject({ ...branch, action: z.literal('add'), content }),
  z.strictObject({ ...branch, action: z.literal('replace'), id, content }),
  z.strictObject({ ...branch, action: z.literal('revoke'), id }),
  z.strictObject({ ...branch, action: z.literal('unfold'), id }),
  z.strictObject({ ...branch, action: z.literal('dismiss'), id }),
  z.strictObject({
    ...branch,
    action: z.literal('goal'),
    prompt: content,
    check: z.string().trim().min(1).max(160)
  }),
  z.strictObject({ ...branch, action: z.literal('run'), id, continuous: z.boolean().optional() }),
  z.strictObject({ ...branch, action: z.enum(['pause', 'resume', 'cancel', 'stop']), id })
])

const SessionOverviewSchema = z.strictObject({
  branchId: id,
  branches: z.array(z.strictObject({ id, name: z.string(), head: id.nullable() })),
  plan: SessionPlanStateSchema,
  decisions: z
    .array(
      z.strictObject({
        id,
        toolName: z.string(),
        decision: z.string(),
        decisionSource: z.enum(['policy', 'user', 'classifier']).nullable(),
        createdAt: z.number(),
        reason: z.string()
      })
    )
    .max(100),
  interrupted: z.array(z.strictObject({ id, toolName: z.string(), requestedAt: z.number() })),
  runningGoal: id.nullable(),
  goals: z.array(
    z.strictObject({
      id,
      prompt: z.string(),
      check: z.string(),
      status: z.string(),
      error: z.string().nullable(),
      turns: z.number(),
      maxTurns: z.number()
    })
  )
})

type SessionAction = z.infer<typeof SessionActionSchema>
type SessionOverview = z.infer<typeof SessionOverviewSchema>
export { SessionActionSchema, SessionOverviewSchema, type SessionAction, type SessionOverview }
