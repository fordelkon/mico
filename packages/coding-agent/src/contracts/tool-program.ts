import * as z from 'zod'

const MAX_STEPS = 8
const MAX_ARGUMENT_CHARS = 4_096
const Argument = z.union([
  z.string().max(MAX_ARGUMENT_CHARS),
  z.number(),
  z.boolean(),
  z.strictObject({
    from_step: z
      .number()
      .int()
      .min(1)
      .max(MAX_STEPS - 1)
  })
])
const Selection = z.strictObject({
  contains: z.string().min(1).max(512).optional(),
  skip: z.number().int().nonnegative().optional(),
  take: z.number().int().positive().max(2_000).optional(),
  count: z.boolean().optional()
})
const ToolProgramStepsSchema = z
  .array(
    z.strictObject({
      tool: z.enum(['Read', 'Glob', 'Grep']),
      input: z.record(z.string().min(1).max(64), Argument),
      select: Selection.optional()
    })
  )
  .min(1)
  .max(MAX_STEPS)
type ToolProgramStep = z.infer<typeof ToolProgramStepsSchema>[number]

function formatProgramProgress(step: number): string {
  return `Started step ${step}.\n`
}

export { formatProgramProgress, MAX_ARGUMENT_CHARS, type ToolProgramStep, ToolProgramStepsSchema }
