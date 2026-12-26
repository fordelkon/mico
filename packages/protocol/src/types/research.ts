const MAX_TASKS_PER_BATCH = 3

/**
 * Dual-mode research execution routing (LangChain Forked vs Isolated Subagents):
 * - `'isolated'` (default): clean-room worker context with only its task and project guidance.
 * - `'fork'`: inherits the parent turn's settled KV-cache prefix for warm deep investigations.
 */
const RESEARCH_MODES = ['isolated', 'fork'] as const
const RESEARCH_OUTPUT_FORMATS = ['markdown', 'json'] as const
const RESEARCH_FORK_FALLBACK_REASONS = [
  'heterogeneous_model',
  'cold_cache',
  'missing_context',
  'fork_disabled'
] as const
const RESEARCH_PREMISE_KINDS = ['checked', 'memory', 'hypothesis'] as const

type ResearchMode = (typeof RESEARCH_MODES)[number]
type ResearchOutputFormat = (typeof RESEARCH_OUTPUT_FORMATS)[number]
type ResearchForkFallbackReason = (typeof RESEARCH_FORK_FALLBACK_REASONS)[number]
type ResearchPremiseKind = (typeof RESEARCH_PREMISE_KINDS)[number]

type ResearchPremise = {
  kind: ResearchPremiseKind
  source: string
  claim: string
}

type ResearchTaskSpec = {
  task: string
  role?: string
  outputFormat?: ResearchOutputFormat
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

type ResearchResultMetadata = {
  roleUsed?: string
  outputFormat?: ResearchOutputFormat
  unverifiedPremises?: string[]
  forkFallbackReason?: string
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

export type {
  ResearchForkFallbackReason,
  ResearchInput,
  ResearchMode,
  ResearchOutputFormat,
  ResearchPremise,
  ResearchPremiseKind,
  ResearchResult,
  ResearchResultMetadata,
  ResearchTaskSpec
}
export {
  formatResearchProgress,
  getResearchTaskState,
  MAX_TASKS_PER_BATCH,
  RESEARCH_FORK_FALLBACK_REASONS,
  RESEARCH_MODES,
  RESEARCH_OUTPUT_FORMATS,
  RESEARCH_PREMISE_KINDS
}
