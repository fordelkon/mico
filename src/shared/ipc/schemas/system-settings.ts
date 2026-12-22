import * as z from 'zod'

const seconds = z.number().int().min(0).max(3600)
const NetworkSettingsSchema = z.strictObject({
  discovery: seconds,
  firstResponse: seconds,
  idle: seconds
})
type NetworkPreferences = z.infer<typeof NetworkSettingsSchema>
const DEFAULT_TIMEOUTS: NetworkPreferences = { discovery: 0, firstResponse: 0, idle: 0 }

const period = z.enum(['7', '30', '90', 'all'])
type UsagePeriod = z.infer<typeof period>
const count = z.number().int().nonnegative()
const UsageRowSchema = z.strictObject({
  model: z.string(),
  workspace: z.string(),
  runs: count,
  failed: count,
  calls: count,
  checkpoints: count,
  steps: count,
  reportedSteps: count,
  tokens: count.nullable(),
  input: count.nullable(),
  output: count.nullable(),
  cacheRead: count.nullable(),
  cacheWrite: count.nullable()
})
type UsageRow = z.infer<typeof UsageRowSchema>

const SystemSettingsRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('network') }),
  z.strictObject({ action: z.literal('save-network'), settings: NetworkSettingsSchema }),
  z.strictObject({ action: z.literal('about') }),
  z.strictObject({ action: z.literal('usage'), period }),
  z.strictObject({ action: z.literal('export-usage'), period }),
  z.strictObject({ action: z.literal('storage') }),
  z.strictObject({ action: z.literal('open-folder') }),
  z.strictObject({ action: z.literal('clear-cache') }),
  z.strictObject({ action: z.literal('export-sessions') })
])
const SystemSettingsResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('network'), settings: NetworkSettingsSchema }),
  z.strictObject({
    kind: z.literal('about'),
    version: z.string(),
    platform: z.string(),
    electron: z.string(),
    chrome: z.string(),
    node: z.string()
  }),
  z.strictObject({ kind: z.literal('usage'), rows: z.array(UsageRowSchema), period }),
  z.strictObject({
    kind: z.literal('storage'),
    sessions: count,
    sessionBytes: count,
    providerBytes: count,
    memoryBytes: count,
    cacheBytes: count
  }),
  z.strictObject({ kind: z.literal('action'), completed: z.boolean() })
])
type SystemSettingsRequest = z.infer<typeof SystemSettingsRequestSchema>
type SystemSettingsResult = z.infer<typeof SystemSettingsResultSchema>

export {
  DEFAULT_TIMEOUTS,
  NetworkSettingsSchema,
  SystemSettingsRequestSchema,
  SystemSettingsResultSchema
}
export type {
  NetworkPreferences,
  UsagePeriod,
  UsageRow,
  SystemSettingsRequest,
  SystemSettingsResult
}
