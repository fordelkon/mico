import { SessionIdSchema } from '@mico/coding-agent/contracts'
import * as z from 'zod'

const RECENT_RUN_LIMIT = 10
const count = z.number().int().nonnegative()
const activity = {
  modelSteps: count,
  toolCalls: count,
  toolFailures: count,
  toolSuccesses: count,
  updatesReceived: count,
  updatesApplied: count
}

const RunDiagnosticsSchema = z.strictObject({
  turnOrdinal: count,
  attempt: count,
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted']),
  elapsedMs: count.nullable(),
  ...activity,
  repeatedFailures: count,
  permissionDenials: count,
  reportedTokens: z.number().finite().nonnegative().nullable(),
  tokenSteps: count,
  sampled: z.boolean()
})
const SessionDiagnosticsSchema = z.strictObject({
  sessionId: SessionIdSchema,
  turns: count,
  runs: count,
  failedRuns: count,
  cancelledRuns: count,
  interruptedRuns: count,
  checkpoints: count,
  compactionNotices: count,
  ...activity,
  recent: z.array(RunDiagnosticsSchema).max(RECENT_RUN_LIMIT)
})

type RunDiagnostics = z.infer<typeof RunDiagnosticsSchema>
type SessionDiagnostics = z.infer<typeof SessionDiagnosticsSchema>
export { RECENT_RUN_LIMIT, SessionDiagnosticsSchema, type RunDiagnostics, type SessionDiagnostics }
