const CONTEXT_TOKEN_BUCKETS = [
  'systemAndTools',
  'workspaceGuidance',
  'skillsAndMcpCatalog',
  'recalledMemory',
  'compactionCheckpoint',
  'conversationText',
  'toolObservations',
  'reasoning'
] as const

type ContextTokenBucket = (typeof CONTEXT_TOKEN_BUCKETS)[number]

/**
 * Content-free context token attribution (`claude-devtools` waterfall taxonomy).
 * Each count uses the same application heuristic as `estimatedInputTokens` so buckets sum
 * strictly to `estimatedInputTokens` without exposing message payloads.
 */
type ContextTokenBreakdown = {
  systemAndTools: number
  workspaceGuidance: number
  skillsAndMcpCatalog: number
  recalledMemory: number
  compactionCheckpoint?: number
  conversationText: number
  toolObservations: number
  reasoning: number
}

/**
 * Root instruction-file size diagnostics (`agentlint` guidance budget check).
 * Reports only byte metrics and threshold state without leaking file contents.
 */
type GuidanceDiagnostics = {
  rootBytes: number
  recommendedMaxBytes: number
  exceedsRecommendedBytes: boolean
}

type ContextToolDefinitionMetric = {
  name: string
  tokens: number
}

/** Approximate application-visible input projection, never model or wire usage. */
type ContextMeasurement = {
  policyId: 'unicode-heuristic-v1'
  estimatedInputTokens: number
  modelEntryId?: string
  contextWindow?: number
  maxTokens?: number
  applicationInputBudgetTokens?: number
  shortenedToolResults?: number
  archivedToolInputs?: number
  schemaTruncated?: boolean
  breakdown?: ContextTokenBreakdown
  /** Included in systemAndTools. Only identifiers and estimated counts cross the bridge. */
  toolDefinitions?: ContextToolDefinitionMetric[]
  cacheHitRate?: number
  guidanceDiagnostics?: GuidanceDiagnostics
}

export type { ContextMeasurement, ContextTokenBreakdown, ContextTokenBucket, GuidanceDiagnostics }
export { CONTEXT_TOKEN_BUCKETS }
