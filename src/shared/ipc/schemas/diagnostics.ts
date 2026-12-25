import { SessionIdSchema } from '@mico/coding-agent/contracts'
import * as z from 'zod'

const RECENT_RUN_LIMIT = 10
const count = z.number().int().nonnegative()
const tokens = z.number().finite().nonnegative().nullable()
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
  reportedTokens: tokens,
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

const RunCacheDiagnosticsSchema = z.strictObject({
  turnOrdinal: count,
  attempt: count,
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted']),
  reportedTokens: tokens,
  inputTokens: tokens,
  outputTokens: tokens,
  cachedInputTokens: tokens,
  cacheWriteTokens: tokens,
  tokenSteps: count,
  cachedSteps: count,
  cacheWriteSteps: count,
  sampled: z.boolean()
})
const AuxiliaryTokenBreakdownSchema = z.strictObject({
  subagentTokens: count,
  criticTokens: count,
  compactionTokens: count,
  classifierTokens: count
})
const SessionCacheDiagnosticsSchema = z.strictObject({
  sessionId: SessionIdSchema,
  reportedTokens: tokens,
  inputTokens: tokens,
  outputTokens: tokens,
  cachedInputTokens: tokens,
  cacheWriteTokens: tokens,
  tokenSteps: count,
  cachedSteps: count,
  cacheWriteSteps: count,
  auxiliaryTokens: AuxiliaryTokenBreakdownSchema.optional(),
  recent: z.array(RunCacheDiagnosticsSchema).max(RECENT_RUN_LIMIT)
})

type AuxiliaryTokenBreakdown = z.infer<typeof AuxiliaryTokenBreakdownSchema>
type RunDiagnostics = z.infer<typeof RunDiagnosticsSchema>
type SessionDiagnostics = z.infer<typeof SessionDiagnosticsSchema>
type RunCacheDiagnostics = z.infer<typeof RunCacheDiagnosticsSchema>
type SessionCacheDiagnostics = z.infer<typeof SessionCacheDiagnosticsSchema>

export {
  AuxiliaryTokenBreakdownSchema,
  RECENT_RUN_LIMIT,
  RunCacheDiagnosticsSchema,
  RunDiagnosticsSchema,
  SessionCacheDiagnosticsSchema,
  SessionDiagnosticsSchema,
  type AuxiliaryTokenBreakdown,
  type RunCacheDiagnostics,
  type RunDiagnostics,
  type SessionCacheDiagnostics,
  type SessionDiagnostics
}
