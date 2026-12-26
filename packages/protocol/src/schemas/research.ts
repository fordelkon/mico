import * as z from 'zod'
import {
  MAX_TASKS_PER_BATCH,
  RESEARCH_FORK_FALLBACK_REASONS,
  RESEARCH_MODES,
  RESEARCH_OUTPUT_FORMATS,
  RESEARCH_PREMISE_KINDS,
  type ResearchInput,
  type ResearchPremise,
  type ResearchResult,
  type ResearchResultMetadata,
  type ResearchTaskSpec
} from '../types/research'

const assignment = z.string().trim().min(1).max(2_048)
const ResearchRoleIdSchema = z.string().trim().min(1).max(64)

const ResearchModeSchema = z.enum(RESEARCH_MODES)
const ResearchOutputFormatSchema = z.enum(RESEARCH_OUTPUT_FORMATS)
const ResearchForkFallbackReasonSchema = z.enum(RESEARCH_FORK_FALLBACK_REASONS)
const ResearchPremiseKindSchema = z.enum(RESEARCH_PREMISE_KINDS)

const ResearchPremiseSchema = z.strictObject({
  kind: ResearchPremiseKindSchema,
  source: z.string().trim().min(1).max(256),
  claim: z.string().trim().min(1).max(512)
}) satisfies z.ZodType<ResearchPremise>

const ResearchTaskSchema = z.strictObject({
  task: assignment,
  role: ResearchRoleIdSchema.optional(),
  outputFormat: ResearchOutputFormatSchema.optional()
}) satisfies z.ZodType<ResearchTaskSpec>

const ResearchInputSchema = z.strictObject({
  tasks: z
    .array(assignment)
    .min(1)
    .max(MAX_TASKS_PER_BATCH)
    .describe(
      'Up to 3 independent workspace questions. Avoid single-file or <=3-step lookups (run parallel Read/Grep directly to avoid the 1.5-3.3x Carpool delegation tax). Premise-guard: tag Fact:/Memory: assertions with [checked: path:line], [memory: scope/key], or [hypothesis], or supply structured premises.'
    ),
  mode: ResearchModeSchema.optional().describe(
    "Routing mode: 'isolated' (default) runs clean-room workers for independent searches or unbiased audits; 'fork' inherits the parent's warm KV-cache prefix to continue deep investigation over heavy already-loaded context (falls back to 'isolated' when cache is cold or worker model differs)."
  ),
  role: ResearchRoleIdSchema.optional().describe(
    'Optional named research role ID or name applied to tasks in this delegation when roles are configured.'
  ),
  taskRoles: z
    .array(ResearchRoleIdSchema)
    .max(MAX_TASKS_PER_BATCH)
    .optional()
    .describe(
      'Optional per-task role IDs or names aligned by index with tasks, overriding the batch role for each task.'
    ),
  outputFormat: ResearchOutputFormatSchema.optional().describe(
    "Optional output format for worker reports: 'markdown' (default) or 'json' for structured machine-readable findings."
  ),
  taskOutputFormats: z
    .array(ResearchOutputFormatSchema)
    .max(MAX_TASKS_PER_BATCH)
    .optional()
    .describe(
      'Optional per-task output formats aligned by index with tasks, overriding the batch outputFormat for each task.'
    ),
  premises: z
    .array(ResearchPremiseSchema)
    .max(16)
    .optional()
    .describe(
      'Optional structured premises passed to workers with explicit provenance (checked, memory, or hypothesis). Workers verify [memory] and [hypothesis] items and emit a Premise Verdicts section.'
    )
}) satisfies z.ZodType<ResearchInput>

const ResearchResultMetadataSchema = z.object({
  roleUsed: ResearchRoleIdSchema.optional(),
  outputFormat: ResearchOutputFormatSchema.optional(),
  unverifiedPremises: z.array(z.string().trim().min(1)).optional(),
  forkFallbackReason: z.string().trim().min(1).max(64).optional()
}) satisfies z.ZodType<ResearchResultMetadata>

const ResearchResultsSchema = z
  .array(
    z.discriminatedUnion('status', [
      z.object({
        task: assignment,
        status: z.literal('completed'),
        report: z.string(),
        roleUsed: ResearchRoleIdSchema.optional(),
        outputFormat: ResearchOutputFormatSchema.optional(),
        unverifiedPremises: z.array(z.string().trim().min(1)).optional(),
        forkFallbackReason: z.string().trim().min(1).max(64).optional()
      }),
      z.object({
        task: assignment,
        status: z.literal('failed'),
        error: z.string(),
        roleUsed: ResearchRoleIdSchema.optional(),
        forkFallbackReason: z.string().trim().min(1).max(64).optional()
      })
    ])
  )
  .min(1)
  .max(MAX_TASKS_PER_BATCH) satisfies z.ZodType<ResearchResult[]>

function parseResearchResults(content: string): ResearchResult[] | undefined {
  try {
    return ResearchResultsSchema.safeParse(JSON.parse(content)).data
  } catch {
    // Plain-text errors and older preview fragments are not worker reports.
    return
  }
}

export {
  parseResearchResults,
  ResearchForkFallbackReasonSchema,
  ResearchInputSchema,
  ResearchModeSchema,
  ResearchOutputFormatSchema,
  ResearchPremiseKindSchema,
  ResearchPremiseSchema,
  ResearchResultMetadataSchema,
  ResearchResultsSchema,
  ResearchRoleIdSchema,
  ResearchTaskSchema
}
