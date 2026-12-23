import * as z from 'zod'

const MAX_TASKS_PER_BATCH = 3
const assignment = z.string().trim().min(1).max(2_048)
const ResearchRoleIdSchema = z.string().trim().min(1).max(64)

/**
 * Dual-mode research execution routing (LangChain Forked vs Isolated Subagents):
 * - `'isolated'` (default): clean-room worker context with only its task and project guidance.
 * - `'fork'`: inherits the parent turn's settled KV-cache prefix for warm deep investigations.
 */
const ResearchModeSchema = z.enum(['isolated', 'fork'])
type ResearchMode = z.infer<typeof ResearchModeSchema>

const ResearchOutputFormatSchema = z.enum(['markdown', 'json'])
type ResearchOutputFormat = z.infer<typeof ResearchOutputFormatSchema>

const ResearchForkFallbackReasonSchema = z.enum([
  'heterogeneous_model',
  'cold_cache',
  'missing_context',
  'fork_disabled'
])
type ResearchForkFallbackReason = z.infer<typeof ResearchForkFallbackReasonSchema>

const ResearchPremiseKindSchema = z.enum(['checked', 'memory', 'hypothesis'])
type ResearchPremiseKind = z.infer<typeof ResearchPremiseKindSchema>

const ResearchPremiseSchema = z.strictObject({
  kind: ResearchPremiseKindSchema,
  source: z.string().trim().min(1).max(256),
  claim: z.string().trim().min(1).max(512)
})
type ResearchPremise = z.infer<typeof ResearchPremiseSchema>

const ResearchTaskSchema = z.strictObject({
  task: assignment,
  role: ResearchRoleIdSchema.optional(),
  outputFormat: ResearchOutputFormatSchema.optional()
})
type ResearchTaskSpec = z.infer<typeof ResearchTaskSchema>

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
})

const ResearchResultMetadataSchema = z.object({
  roleUsed: ResearchRoleIdSchema.optional(),
  outputFormat: ResearchOutputFormatSchema.optional(),
  unverifiedPremises: z.array(z.string().trim().min(1)).optional(),
  forkFallbackReason: z.string().trim().min(1).max(64).optional()
})
type ResearchResultMetadata = z.infer<typeof ResearchResultMetadataSchema>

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
  .max(MAX_TASKS_PER_BATCH)
type ResearchResult = z.infer<typeof ResearchResultsSchema>[number]

function parseResearchResults(content: string): ResearchResult[] | undefined {
  try {
    return ResearchResultsSchema.safeParse(JSON.parse(content)).data
  } catch {
    // Plain-text errors and older preview fragments are not worker reports.
    return
  }
}

const progressVerbs = { started: 'Started', completed: 'Completed', failed: 'Failed' }

function formatResearchProgress(index: number, status: keyof typeof progressVerbs): string {
  return `${progressVerbs[status]} research task ${index + 1}.\n`
}

// Preview deltas can be split across chunks. Match only complete records and
// keep terminal states even when the stream replays a start notification.
function getResearchTaskState(index: number, preview: string) {
  if (preview.includes(formatResearchProgress(index, 'failed'))) return 'failed'
  if (preview.includes(formatResearchProgress(index, 'completed'))) return 'completed'
  if (preview.includes(formatResearchProgress(index, 'started'))) return 'running'
  return 'queued'
}

export {
  formatResearchProgress,
  getResearchTaskState,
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
  ResearchTaskSchema,
  type ResearchForkFallbackReason,
  type ResearchMode,
  type ResearchOutputFormat,
  type ResearchPremise,
  type ResearchPremiseKind,
  type ResearchResult,
  type ResearchResultMetadata,
  type ResearchTaskSpec
}
