import * as z from 'zod'

/** Approximate application-visible input projection, never model or wire usage. */
const ContextMeasurementSchema = z.object({
  policyId: z.literal('unicode-heuristic-v1'),
  estimatedInputTokens: z.number().int().nonnegative().finite(),
  applicationInputBudgetTokens: z.number().int().positive().optional(),
  shortenedToolResults: z.number().int().positive().optional(),
  archivedToolInputs: z.number().int().positive().optional(),
  schemaTruncated: z.boolean().optional()
})

type ContextMeasurement = z.infer<typeof ContextMeasurementSchema>

export { type ContextMeasurement, ContextMeasurementSchema }
