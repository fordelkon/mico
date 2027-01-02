/**
 * Legacy `DelegateResearch` transcript types and progress-matching helper kept
 * renderer-local for rendering historical session transcripts.
 */

const MAX_TASKS_PER_BATCH = 3

const RESEARCH_MODES = ['isolated', 'fork'] as const
const RESEARCH_OUTPUT_FORMATS = ['markdown', 'json'] as const
const RESEARCH_PREMISE_KINDS = ['checked', 'memory', 'hypothesis'] as const

type ResearchMode = (typeof RESEARCH_MODES)[number]
type ResearchOutputFormat = (typeof RESEARCH_OUTPUT_FORMATS)[number]
type ResearchPremiseKind = (typeof RESEARCH_PREMISE_KINDS)[number]

type ResearchPremise = {
  kind: ResearchPremiseKind
  source: string
  claim: string
}

type ResearchInput = {
  tasks: string[]
  mode?: ResearchMode
  role?: string
  taskRoles?: string[]
  outputFormat?: ResearchOutputFormat
  taskOutputFormats?: ResearchOutputFormat[]
  premises?: ResearchPremise[]
}

type ResearchResult =
  | {
      task: string
      status: 'completed'
      report: string
      roleUsed?: string
      outputFormat?: ResearchOutputFormat
      unverifiedPremises?: string[]
      forkFallbackReason?: string
    }
  | {
      task: string
      status: 'failed'
      error: string
      roleUsed?: string
      forkFallbackReason?: string
    }

const progressVerbs = { started: 'Started', completed: 'Completed', failed: 'Failed' } as const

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

export type { ResearchInput, ResearchResult }
export {
  getResearchTaskState,
  MAX_TASKS_PER_BATCH,
  RESEARCH_MODES,
  RESEARCH_OUTPUT_FORMATS,
  RESEARCH_PREMISE_KINDS
}
