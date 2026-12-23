import * as z from 'zod'

const MAX_PROGRAM_STEPS = 12
const MAX_STEPS = MAX_PROGRAM_STEPS
const MAX_FOR_EACH_ITEMS = 16
const DEFAULT_FOR_EACH_ITEMS = 8
const MAX_PROGRAM_CONCURRENCY = 6
const MAX_TOTAL_SUBCALLS = 24
const MAX_ARGUMENT_CHARS = 4_096
const MAX_SELECT_JSON_PATHS = 16
const MAX_SELECT_REGEX_CHARS = 256
const MAX_SELECT_TAKE = 2_000
const MAX_SELECT_TAIL = 2_000
const MAX_SELECT_LINE_CHARS = 4_096
const MAX_TEMPLATE_REFS = 16

const StepRefSchema = z.strictObject({
  from_step: z.number().int().min(1).max(MAX_PROGRAM_STEPS),
  as: z.enum(['string', 'number']).optional()
})

const ItemRefSchema = z.strictObject({
  item: z.literal(true),
  as: z.enum(['string', 'number']).optional()
})

const TemplateRefSchema = z.union([
  z.strictObject({
    from_step: z.number().int().min(1).max(MAX_PROGRAM_STEPS)
  }),
  z.strictObject({
    item: z.literal(true)
  })
])

const TemplateValueSchema = z.strictObject({
  template: z.string().min(1).max(MAX_ARGUMENT_CHARS),
  refs: z
    .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/), TemplateRefSchema)
    .refine(
      (refs) => Object.keys(refs).length <= MAX_TEMPLATE_REFS,
      `Template refs cannot exceed ${MAX_TEMPLATE_REFS} entries.`
    )
    .optional()
})

const ProgramTaintLabelSchema = z.enum(['clean', 'private_local', 'untrusted_external'])

const ToolProgramToolSchema = z.enum([
  'Read',
  'Glob',
  'Grep',
  'ReadToolResult',
  'SearchMemory',
  'SearchSkills',
  'ReadSkillResource',
  'SearchMcpTools',
  'CallMcpTool'
])

const ToolProgramScalarOrRefSchema = z.union([
  z.string().max(MAX_ARGUMENT_CHARS),
  z.number(),
  z.boolean(),
  z.null(),
  StepRefSchema,
  ItemRefSchema,
  TemplateValueSchema
])

const ToolProgramNestedValueSchema = z.union([
  ToolProgramScalarOrRefSchema,
  z.array(ToolProgramScalarOrRefSchema).max(64),
  z.record(
    z.string().min(1).max(64),
    z.union([ToolProgramScalarOrRefSchema, z.array(ToolProgramScalarOrRefSchema).max(64), z.json()])
  )
])

const ToolProgramValueSchema = z.union([
  z.string().max(MAX_ARGUMENT_CHARS),
  z.number(),
  z.boolean(),
  StepRefSchema,
  ItemRefSchema,
  TemplateValueSchema,
  z.array(ToolProgramScalarOrRefSchema).max(64),
  z.record(z.string().min(1).max(64), ToolProgramNestedValueSchema)
])

const ToolProgramFieldSelectSchema = z.strictObject({
  delimiter: z.string().min(1).max(16),
  index: z.number().int().nonnegative().max(64)
})

const ToolProgramSelectSchema = z.strictObject({
  json_extract: z
    .array(z.string().trim().min(1).max(128))
    .min(1)
    .max(MAX_SELECT_JSON_PATHS)
    .optional(),
  strip_header: z.boolean().optional(),
  contains: z.string().min(1).max(512).optional(),
  exclude: z.string().min(1).max(512).optional(),
  regex: z.string().min(1).max(MAX_SELECT_REGEX_CHARS).optional(),
  regex_group: z.number().int().nonnegative().max(16).optional(),
  field: ToolProgramFieldSelectSchema.optional(),
  trim: z.boolean().optional(),
  unique: z.boolean().optional(),
  sort: z.enum(['asc', 'desc']).optional(),
  skip: z.number().int().nonnegative().optional(),
  take: z.number().int().positive().max(MAX_SELECT_TAKE).optional(),
  tail: z.number().int().positive().max(MAX_SELECT_TAIL).optional(),
  max_line_chars: z.number().int().positive().max(MAX_SELECT_LINE_CHARS).optional(),
  count: z.boolean().optional()
})

const ToolProgramForEachSchema = z.strictObject({
  from_step: z.number().int().min(1).max(MAX_PROGRAM_STEPS),
  max_items: z.number().int().min(1).max(MAX_FOR_EACH_ITEMS).optional(),
  mode: z.enum(['lines', 'json_array']).optional()
})

const ToolProgramWhenSchema = z.strictObject({
  from_step: z.number().int().min(1).max(MAX_PROGRAM_STEPS),
  condition: z.enum(['non_empty', 'empty', 'succeeded', 'failed']),
  contains: z.string().min(1).max(512).optional()
})

const ToolProgramStepSchema = z.strictObject({
  tool: ToolProgramToolSchema,
  input: z.record(z.string().min(1).max(64), ToolProgramValueSchema),
  select: ToolProgramSelectSchema.optional(),
  for_each: ToolProgramForEachSchema.optional(),
  when: ToolProgramWhenSchema.optional(),
  continue_on_error: z.boolean().optional()
})

const ToolProgramStepsSchema = z.array(ToolProgramStepSchema).min(1).max(MAX_PROGRAM_STEPS)

const ToolProgramInputSchema = z.strictObject({
  steps: ToolProgramStepsSchema,
  return_steps: z
    .array(z.number().int().min(1).max(MAX_PROGRAM_STEPS))
    .min(1)
    .max(MAX_PROGRAM_STEPS)
    .optional()
})

type ProgramTaintLabel = z.infer<typeof ProgramTaintLabelSchema>
type ToolProgramTool = z.infer<typeof ToolProgramToolSchema>
type ToolProgramValue = z.infer<typeof ToolProgramValueSchema>
type ToolProgramSelect = z.infer<typeof ToolProgramSelectSchema>
type ToolProgramForEach = z.infer<typeof ToolProgramForEachSchema>
type ToolProgramWhen = z.infer<typeof ToolProgramWhenSchema>
type ToolProgramStep = z.infer<typeof ToolProgramStepSchema>
type ToolProgramInput = z.infer<typeof ToolProgramInputSchema>

function formatProgramProgress(step: number): string {
  return `Started step ${step}.\n`
}

export {
  DEFAULT_FOR_EACH_ITEMS,
  formatProgramProgress,
  ItemRefSchema,
  MAX_ARGUMENT_CHARS,
  MAX_FOR_EACH_ITEMS,
  MAX_PROGRAM_CONCURRENCY,
  MAX_PROGRAM_STEPS,
  MAX_SELECT_JSON_PATHS,
  MAX_SELECT_LINE_CHARS,
  MAX_SELECT_REGEX_CHARS,
  MAX_SELECT_TAIL,
  MAX_SELECT_TAKE,
  MAX_STEPS,
  MAX_TEMPLATE_REFS,
  MAX_TOTAL_SUBCALLS,
  ProgramTaintLabelSchema,
  StepRefSchema,
  TemplateValueSchema,
  ToolProgramForEachSchema,
  ToolProgramInputSchema,
  ToolProgramSelectSchema,
  ToolProgramStepSchema,
  ToolProgramStepsSchema,
  ToolProgramToolSchema,
  ToolProgramValueSchema,
  ToolProgramWhenSchema,
  type ProgramTaintLabel,
  type ToolProgramForEach,
  type ToolProgramInput,
  type ToolProgramSelect,
  type ToolProgramStep,
  type ToolProgramTool,
  type ToolProgramValue,
  type ToolProgramWhen
}
