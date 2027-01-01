/**
 * `@mico/coding-agent/knowledge` — Pure leaf contracts and utilities for desktop
 * non-session adapters (`memory`, `workspace`, `mcp`) without pulling runtime,
 * tools, agents, extensions, or session orchestration.
 */

export {
  applyDriftMetadataOnly,
  applyEvidenceVerification,
  applyStaleAnnotation,
  buildBannerMap,
  computeNormalizedTokenSha,
  computeTokenJaccard,
  type EnrichedEvidenceMetadata,
  enrichEvidenceMetadata,
  extractNormalizedTokens,
  isWithinCanonicalRoot,
  type MemoryEvidenceVerification,
  MOVED_TOKEN_JACCARD_THRESHOLD,
  type NormalizedTokenOptions,
  normalizeLookupFilePath,
  normalizePosixEvidencePath,
  type ParsedEvidenceSpec,
  parseEvidencePathSpec,
  readWorkspaceGitBranch,
  recordIdentity,
  resolveEvidenceFiles,
  verifyMemoryEvidence
} from './memory/evidence'
export {
  assertMutationPreconditions,
  assertSafeMemoryWrite,
  assertTombstoneAllowsRecreate,
  assertWriteAuthorityAllowed,
  type BoundScope,
  type BoundScopes,
  bindMemoryScopes,
  computeContentSha256,
  computeRejectedFingerprint,
  DEFAULT_MAX_ACTIVE_RECORDS_PER_SCOPE,
  type ExistingEntryPrecondition,
  NO_PROJECT_WORKSPACE,
  type StampedProvenance,
  stampWriteProvenance,
  validateSourceQuoteMatch,
  type WriteAuthority
} from './memory/governance'
export {
  escapeMemoryPromptJson,
  escapeMemoryPromptLabel,
  formatFileMemoryHint,
  hasMemoryEvidence,
  hasMemorySource,
  isStaleMemoryDrift,
  MAX_FILE_MEMORY_HINT_BYTES,
  projectRecallSummary,
  type SerializedRecallSummary,
  serializeRecallSummaryLine
} from './memory/projection'
export {
  ASCII_ALNUM_PATTERN,
  ASCII_ALPHA_PATTERN,
  commonWords,
  compareFileLookupPriority,
  type DetailedSearchRanking,
  driftRankingMultiplier,
  extractDistinctiveTerms,
  extractHanRuns,
  extractWordFrequencies,
  formatRecallSummaries,
  HAN_BIGRAM_PATTERN,
  isWithinEditDistanceOne,
  MIN_FUZZY_CANDIDATE_LENGTH,
  MIN_FUZZY_TERM_LENGTH,
  normalizeMemoryText,
  type PackedRecall,
  packRecallSummaries,
  PROXIMITY_BOOST,
  PROXIMITY_WINDOW_CHARS,
  type QueryWordSpec,
  queryWordSpec,
  rankSearchRecords,
  rankSearchRecordsDetailed,
  recallSummaries,
  type SelectedRecallRecords,
  type SelectRecallOptions,
  selectRecallRecords,
  silentEStemVariant,
  stemEnglishWord,
  wordSegmenter
} from './memory/recall'
export type { TurnMemory, TurnMemoryBinding } from './memory/reference'
export {
  CATEGORY_DEFAULT_CLASS,
  CATEGORY_DEFAULT_ENFORCEMENT,
  type KnowledgeDefaults,
  MAX_MEMORY_CLAUSE_ITEMS,
  MAX_MEMORY_CONTENT_BYTES,
  MAX_MEMORY_EVIDENCE_FILE_BYTES,
  MAX_MEMORY_EVIDENCE_ITEMS,
  MAX_MEMORY_PREFERENCES_BYTES,
  MAX_MEMORY_SEARCH_BYTES,
  MAX_RECALLED_TOPICS,
  MAX_SLOT0_GUARDRAIL_BYTES,
  type MemoryCategory,
  type MemoryContext,
  type MemoryDriftState,
  MemoryDriftStateSchema,
  type MemoryEnforcement,
  MemoryEnforcementSchema,
  type MemoryEvidence,
  MemoryEvidencePathsSchema,
  MemoryEvidenceSchema,
  type MemoryForgetInput,
  MemoryForgetInputSchema,
  type MemoryKnowledgeClass,
  MemoryKnowledgeClassSchema,
  type MemoryProvenance,
  MemoryProvenanceSchema,
  type MemoryQueryOptions,
  type MemoryReceipt,
  type MemoryRecord,
  type MemoryRememberInput,
  MemoryRememberInputSchema,
  type MemoryRevisionCheckResult,
  type MemoryRevisionDependency,
  type MemoryScope,
  type MemorySearchInput,
  MemorySearchInputSchema,
  type MemorySearchResult,
  type MemorySourceKind,
  MemorySourceKindSchema,
  type MemoryTaintLevel,
  MemoryTaintLevelSchema,
  type MemoryTaskPhase,
  MemoryTaskPhaseSchema,
  type MemoryToolRememberInput,
  MemoryToolRememberInputSchema,
  type MemoryVerificationState,
  MemoryVerificationStateSchema,
  MemoryVersionSchema,
  resolveKnowledgeDefaults
} from './memory/schema'
export type { McpTool, McpToolCallResult, McpToolSource } from './ports/mcp'
export {
  createHybridBm25Index,
  type HybridBm25Document,
  type PreparedBm25Index,
  searchHybridBm25
} from './search/hybrid-bm25'
export {
  buildDecodedSafetyView,
  type DecodedSafetyView,
  hasStructuredSecretMaterial,
  redactSecrets,
  type SecretRedactionResult
} from './security/secret-redactor'
export {
  catalogDescription,
  type ParsedSkillDocument,
  parseSkillDocument
} from './skills/document'
export { MAX_SKILL_DOCUMENT_BYTES, MAX_SKILL_RESOURCE_BYTES } from './skills/files'
export {
  checkSkillCollisionAgainstCatalog,
  type CollisionCandidate,
  detectSkillCollisions,
  type LintSkillOptions,
  lintSkillDocument
} from './skills/lint'
export {
  buildL0SkillDomainMap,
  clearSkillSnapshotCache,
  createSkillSnapshot,
  SKILL_ROOTS,
  skillCatalog,
  type SkillDiagnostic,
  type SkillL0DomainCluster,
  type SkillL0DomainMap,
  type SkillMetadata,
  type SkillPreferences,
  type SkillRootDescriptor,
  skillSettingsCatalog,
  type SkillSnapshot,
  type SkillSnapshotOptions,
  type SkillSource,
  type SkillTrustPolicy
} from './skills/snapshot'
export {
  gradeSkillTrust,
  type SkillTrustAssessment,
  type SkillTrustFinding
} from './skills/trust'
export {
  extractSymbolOutline,
  extractSymbolSourceBlock,
  isOutlineSourceExtension
} from './workspace/outline'
