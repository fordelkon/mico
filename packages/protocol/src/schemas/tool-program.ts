import * as z from 'zod'
import {
  type ItemRef,
  MAX_ARGUMENT_CHARS,
  MAX_FOR_EACH_ITEMS,
  MAX_PROGRAM_STEPS,
  MAX_SELECT_JSON_PATHS,
  MAX_SELECT_LINE_CHARS,
  MAX_SELECT_REGEX_CHARS,
  MAX_SELECT_TAIL,
  MAX_SELECT_TAKE,
  MAX_TEMPLATE_REFS,
  PROGRAM_TAINT_LABELS,
  type StepRef,
  type TemplateValue,
  TOOL_PROGRAM_TOOLS,
  type ToolProgramForEach,
  type ToolProgramInput,
  type ToolProgramSelect,
  type ToolProgramStep,
  type ToolProgramValue,
  type ToolProgramWhen
} from '../types/tool-program'

const StepRefSchema = z.strictObject({
  from_step: z.number().int().min(1).max(MAX_PROGRAM_STEPS),
  as: z.enum(['string', 'number']).optional()
}) satisfies z.ZodType<StepRef>

const ItemRefSchema = z.strictObject({
  item: z.literal(true),
  as: z.enum(['string', 'number']).optional()
}) satisfies z.ZodType<ItemRef>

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
}) satisfies z.ZodType<TemplateValue>

const ProgramTaintLabelSchema = z.enum(PROGRAM_TAINT_LABELS)

const ToolProgramToolSchema = z.enum(TOOL_PROGRAM_TOOLS)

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
]) satisfies z.ZodType<ToolProgramValue>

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
}) satisfies z.ZodType<ToolProgramSelect>

const ToolProgramForEachSchema = z.strictObject({
  from_step: z.number().int().min(1).max(MAX_PROGRAM_STEPS),
  max_items: z.number().int().min(1).max(MAX_FOR_EACH_ITEMS).optional(),
  mode: z.enum(['lines', 'json_array']).optional()
}) satisfies z.ZodType<ToolProgramForEach>

const ToolProgramWhenSchema = z.strictObject({
  from_step: z.number().int().min(1).max(MAX_PROGRAM_STEPS),
  condition: z.enum(['non_empty', 'empty', 'succeeded', 'failed']),
  contains: z.string().min(1).max(512).optional()
}) satisfies z.ZodType<ToolProgramWhen>

const ToolProgramStepSchema = z.strictObject({
  tool: ToolProgramToolSchema,
  input: z.record(z.string().min(1).max(64), ToolProgramValueSchema),
  select: ToolProgramSelectSchema.optional(),
  for_each: ToolProgramForEachSchema.optional(),
  when: ToolProgramWhenSchema.optional(),
  continue_on_error: z.boolean().optional()
}) satisfies z.ZodType<ToolProgramStep>

const ToolProgramStepsSchema = z.array(ToolProgramStepSchema).min(1).max(MAX_PROGRAM_STEPS)

const ToolProgramInputSchema = z.strictObject({
  steps: ToolProgramStepsSchema,
  return_steps: z
    .array(z.number().int().min(1).max(MAX_PROGRAM_STEPS))
    .min(1)
    .max(MAX_PROGRAM_STEPS)
    .optional()
}) satisfies z.ZodType<ToolProgramInput>

export {
  ItemRefSchema,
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
  ToolProgramWhenSchema
}
