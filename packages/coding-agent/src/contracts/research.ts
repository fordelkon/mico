import * as z from 'zod'

const MAX_TASKS_PER_BATCH = 3
const assignment = z.string().trim().min(1).max(2_048)

/**
 * Dual-mode research execution routing (LangChain Forked vs Isolated Subagents):
 * - `'isolated'` (default): clean-room worker context with only its task and project guidance.
 * - `'fork'`: inherits the parent turn's settled KV-cache prefix for warm deep investigations.
 */
const ResearchModeSchema = z.enum(['isolated', 'fork'])
type ResearchMode = z.infer<typeof ResearchModeSchema>

const ResearchInputSchema = z.strictObject({
  tasks: z
    .array(assignment)
    .min(1)
    .max(MAX_TASKS_PER_BATCH)
    .describe(
      'Up to 3 independent workspace questions. Avoid single-file or <=3-step lookups (run parallel Read/Grep directly to avoid the 1.5-3.3x Carpool delegation tax). Premise-guard: tag confirmed facts as [verified: path:line] and unverified guesses as [hypothesis] so workers verify assumptions before citing them.'
    ),
  mode: ResearchModeSchema.optional().describe(
    "Routing mode: 'isolated' (default) runs clean-room workers for independent searches or unbiased audits; 'fork' inherits the parent's warm KV-cache prefix to continue deep investigation over heavy already-loaded context (falls back to 'isolated' when cache is cold)."
  )
})
const ResearchResultsSchema = z
  .array(
    z.discriminatedUnion('status', [
      z.object({ task: assignment, status: z.literal('completed'), report: z.string() }),
      z.object({ task: assignment, status: z.literal('failed'), error: z.string() })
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
  ResearchInputSchema,
  ResearchModeSchema,
  ResearchResultsSchema,
  type ResearchMode,
  type ResearchResult
}
