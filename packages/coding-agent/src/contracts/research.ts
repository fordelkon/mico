import * as z from 'zod'

const MAX_TASKS_PER_BATCH = 3
const assignment = z.string().trim().min(1).max(2_048)
const ResearchInputSchema = z.strictObject({
  tasks: z.array(assignment).min(1).max(MAX_TASKS_PER_BATCH)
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
  ResearchResultsSchema,
  type ResearchResult
}
