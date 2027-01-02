const MEMORY_SCOPES = ['user', 'project'] as const
const MEMORY_CATEGORIES = ['user', 'feedback', 'project', 'reference'] as const
const MEMORY_VERIFICATION_STATES = ['verified', 'unverified', 'rejected'] as const
const MEMORY_KNOWLEDGE_CLASSES = [
  'constraint',
  'procedural',
  'belief',
  'preference',
  'episodic'
] as const
const MEMORY_ENFORCEMENTS = ['hard_guardrail', 'default_policy', 'soft_style'] as const
const MEMORY_DRIFT_STATES = [
  'fresh',
  'moved',
  'changed',
  'unresolved',
  'missing',
  'unverified'
] as const
const MEMORY_TASK_PHASES = ['focused_execution', 'planning_or_qa', 'verification'] as const
const MEMORY_TAINT_LEVELS = ['clean', 'untrusted_context'] as const
const MEMORY_SOURCE_KINDS = ['user', 'assistant'] as const

const MAX_MEMORY_CONTENT_BYTES = 4 * 1024
const MAX_MEMORY_SEARCH_BYTES = 16 * 1024
const MAX_MEMORY_EVIDENCE_ITEMS = 8
const MAX_MEMORY_EVIDENCE_FILE_BYTES = 1024 * 1024
const MAX_MEMORY_CLAUSE_ITEMS = 8
const MAX_MEMORY_KEY_CHARS = 64
const MAX_MEMORY_SUMMARY_CHARS = 160
const MAX_MEMORY_SOURCE_QUOTE_CHARS = 320
const MAX_MEMORY_EVIDENCE_PATH_CHARS = 512
const MAX_MEMORY_EVIDENCE_SYMBOL_CHARS = 128
const MAX_MEMORY_PREFERENCES_BYTES = 8 * 1024
const MAX_SLOT0_GUARDRAIL_BYTES = 2_560
const MAX_RECALLED_TOPICS = 3

type MemoryScope = (typeof MEMORY_SCOPES)[number]
type MemoryCategory = (typeof MEMORY_CATEGORIES)[number]
type MemoryVerificationState = (typeof MEMORY_VERIFICATION_STATES)[number]
type MemoryKnowledgeClass = (typeof MEMORY_KNOWLEDGE_CLASSES)[number]
type MemoryEnforcement = (typeof MEMORY_ENFORCEMENTS)[number]
type MemoryDriftState = (typeof MEMORY_DRIFT_STATES)[number]
type MemoryTaskPhase = (typeof MEMORY_TASK_PHASES)[number]
type MemoryTaintLevel = (typeof MEMORY_TAINT_LEVELS)[number]
type MemorySourceKind = (typeof MEMORY_SOURCE_KINDS)[number]

const CATEGORY_DEFAULT_CLASS = {
  feedback: 'constraint',
  user: 'preference',
  project: 'procedural',
  reference: 'belief'
} satisfies Record<MemoryCategory, MemoryKnowledgeClass>

const CATEGORY_DEFAULT_ENFORCEMENT = {
  feedback: 'default_policy',
  user: 'soft_style',
  project: 'default_policy',
  reference: 'soft_style'
} satisfies Record<MemoryCategory, MemoryEnforcement>

interface KnowledgeDefaults {
  knowledgeClass: MemoryKnowledgeClass
  enforcement: MemoryEnforcement
}

/** Resolves default `knowledgeClass` and `enforcement` from `category` when omitted. */
function resolveKnowledgeDefaults(
  category: MemoryCategory,
  knowledgeClass?: MemoryKnowledgeClass,
  enforcement?: MemoryEnforcement
): KnowledgeDefaults {
  return {
    knowledgeClass: knowledgeClass ?? CATEGORY_DEFAULT_CLASS[category],
    enforcement: enforcement ?? CATEGORY_DEFAULT_ENFORCEMENT[category]
  }
}

type PolicyInput = Pick<
  MemoryRecord,
  'category' | 'knowledgeClass' | 'enforcement' | 'pinned' | 'verificationState'
>

interface MemoryPolicy extends KnowledgeDefaults {
  priority: 'guardrail' | 'pinned' | 'normal'
  group: 'pinned_guardrails' | 'preferences' | 'topics'
}

/** Apply category defaults before routing or ranking a record. */
function resolveMemoryPolicy(record: PolicyInput): MemoryPolicy {
  const defaults = resolveKnowledgeDefaults(
    record.category,
    record.knowledgeClass,
    record.enforcement
  )
  if (record.verificationState === 'rejected')
    return { ...defaults, priority: 'normal', group: 'topics' }
  if (defaults.enforcement === 'hard_guardrail')
    return { ...defaults, priority: 'guardrail', group: 'pinned_guardrails' }
  if (record.pinned) return { ...defaults, priority: 'pinned', group: 'pinned_guardrails' }
  const background =
    defaults.knowledgeClass === 'preference' || defaults.knowledgeClass === 'constraint'
  return { ...defaults, priority: 'normal', group: background ? 'preferences' : 'topics' }
}

type MemoryEvidence = {
  filePath: string
  sha256: string
  symbol?: string
  snippetSha256?: string
  normalizedTokenSha?: string
  gitBranch?: string
}

type MemoryProvenance = {
  sourceSessionId?: string
  sourceEventSeq?: number
  sourceKind?: MemorySourceKind
}

type MemoryRecallSummary = {
  scope: MemoryScope
  key: string
  revision: number
  projectId?: string
  category: MemoryCategory
  summary: string
  verificationState?: MemoryVerificationState
  sourceKind?: MemorySourceKind
  hasSource?: boolean
  hasEvidence?: boolean
  taintLevel?: MemoryTaintLevel
  conditions?: string[]
  exceptions?: string[]
  knowledgeClass?: MemoryKnowledgeClass
  enforcement?: MemoryEnforcement
  pinned?: boolean
  driftState?: MemoryDriftState
}

type MemorySearchInput = {
  query: string
  scope?: MemoryScope
  limit?: number
}

type MemoryRememberInput = {
  scope: MemoryScope
  key: string
  category: MemoryCategory
  summary: string
  content: string
  expectedRevision?: number
  evidence?: MemoryEvidence[]
  provenance?: MemoryProvenance
  verificationState?: MemoryVerificationState
  knowledgeClass?: MemoryKnowledgeClass
  enforcement?: MemoryEnforcement
  conditions?: string[]
  exceptions?: string[]
  pinned?: boolean
  sourceQuote?: string
  taintLevel?: MemoryTaintLevel
}

interface MemoryToolRememberInput
  extends Omit<MemoryRememberInput, 'provenance' | 'taintLevel' | 'evidence'> {
  evidencePaths?: string[]
}

type MemoryForgetInput = {
  scope: MemoryScope
  key: string
  expectedRevision: number
}

interface MemoryRecord {
  scope: MemoryScope
  projectId?: string
  key: string
  category: MemoryCategory
  summary: string
  content: string
  revision: number
  updatedAt: number
  evidence?: MemoryEvidence[]
  createdAt?: string
  lastVerifiedAt?: string
  provenance?: MemoryProvenance
  verificationState?: MemoryVerificationState
  knowledgeClass?: MemoryKnowledgeClass
  enforcement?: MemoryEnforcement
  conditions?: string[]
  exceptions?: string[]
  pinned?: boolean
  driftState?: MemoryDriftState
  driftDetail?: string
  resolvedFilePath?: string
  resolvedSymbol?: string
  taintLevel?: MemoryTaintLevel
  sourceQuote?: string
}

interface MemorySearchResult {
  records: MemoryRecord[]
  truncated: boolean
  abstained?: boolean
  corpusMissing?: string[]
  termFrequencies?: Record<string, number>
  perRecordMissingTerms?: Record<string, string[]>
}

interface MemoryReceipt {
  scope: MemoryScope
  key: string
  revision: number
  deleted: boolean
  relatedActiveKeys?: string[]
}

interface MemoryQueryOptions {
  cwd?: string
  taskPhase?: MemoryTaskPhase
  snapshotCommitSeq?: number
  dryRun?: boolean
}

interface MemoryRevisionDependency {
  scope: MemoryScope
  key: string
  revision: number
}

interface MemoryRevisionCheckResult {
  scope: MemoryScope
  key: string
  expectedRevision: number
  currentRevision: number | null
  stale: boolean
}

interface MemoryContext {
  /** A citation is a literal span of the current human message, never an assistant inference. */
  validateSourceQuote?(quote: string): string | null
  /** One JSON line per summary with scope, key and revision enables in-turn invalidation. */
  preferences(requestText?: string, options?: MemoryQueryOptions): Promise<string>
  search(input: MemorySearchInput, options?: MemoryQueryOptions): Promise<MemorySearchResult>
  remember(input: MemoryRememberInput, signal?: AbortSignal): Promise<MemoryReceipt>
  forget(input: MemoryForgetInput, signal?: AbortSignal): Promise<MemoryReceipt>
  /** Returns project memories bound via evidence to `filePath`, with staleness verified. */
  forFilePath?(filePath: string, options?: MemoryQueryOptions): Promise<readonly MemoryRecord[]>
  /** Verifies whether plan-fenced memory dependencies still match current head revisions. */
  checkRevisions?(
    deps: readonly MemoryRevisionDependency[]
  ): Promise<readonly MemoryRevisionCheckResult[]>
}

export type {
  MemoryCategory,
  MemoryContext,
  MemoryDriftState,
  MemoryEnforcement,
  MemoryEvidence,
  MemoryForgetInput,
  MemoryKnowledgeClass,
  MemoryPolicy,
  MemoryProvenance,
  MemoryQueryOptions,
  MemoryRecallSummary,
  MemoryReceipt,
  MemoryRecord,
  MemoryRememberInput,
  MemoryRevisionCheckResult,
  MemoryRevisionDependency,
  MemoryScope,
  MemorySearchInput,
  MemorySearchResult,
  MemorySourceKind,
  MemoryTaintLevel,
  MemoryTaskPhase,
  MemoryToolRememberInput,
  MemoryVerificationState
}
export {
  CATEGORY_DEFAULT_CLASS,
  CATEGORY_DEFAULT_ENFORCEMENT,
  MAX_MEMORY_CLAUSE_ITEMS,
  MAX_MEMORY_CONTENT_BYTES,
  MAX_MEMORY_EVIDENCE_FILE_BYTES,
  MAX_MEMORY_EVIDENCE_ITEMS,
  MAX_MEMORY_EVIDENCE_PATH_CHARS,
  MAX_MEMORY_EVIDENCE_SYMBOL_CHARS,
  MAX_MEMORY_KEY_CHARS,
  MAX_MEMORY_PREFERENCES_BYTES,
  MAX_MEMORY_SEARCH_BYTES,
  MAX_MEMORY_SOURCE_QUOTE_CHARS,
  MAX_MEMORY_SUMMARY_CHARS,
  MAX_RECALLED_TOPICS,
  MAX_SLOT0_GUARDRAIL_BYTES,
  MEMORY_CATEGORIES,
  MEMORY_DRIFT_STATES,
  MEMORY_ENFORCEMENTS,
  MEMORY_KNOWLEDGE_CLASSES,
  MEMORY_SCOPES,
  MEMORY_SOURCE_KINDS,
  MEMORY_TAINT_LEVELS,
  MEMORY_TASK_PHASES,
  MEMORY_VERIFICATION_STATES,
  resolveKnowledgeDefaults,
  resolveMemoryPolicy
}
