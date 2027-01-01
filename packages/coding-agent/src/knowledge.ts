/**
 * `@mico/coding-agent/knowledge` — Pure leaf contracts and utilities for desktop
 * non-session adapters (`memory`, `workspace`, `mcp`) without pulling runtime,
 * tools, agents, extensions, or session orchestration.
 */

export {
  applyDriftMetadataOnly,
  applyEvidenceVerification,
  buildBannerMap,
  type EnrichedEvidenceMetadata,
  enrichEvidenceMetadata,
  normalizeLookupFilePath,
  normalizePosixEvidencePath,
  verifyMemoryEvidence
} from './knowledge/memory/evidence'
export {
  assertMutationPreconditions,
  assertTombstoneAllowsRecreate,
  assertWriteAuthorityAllowed,
  type BoundScope,
  bindMemoryScopes,
  computeContentSha256,
  computeRejectedFingerprint,
  resolveMemoryWritePolicy,
  stampWriteProvenance,
  validateSourceQuoteMatch,
  type WriteAuthority
} from './knowledge/memory/governance'
export {
  analyzeQuery as analyzeMemoryQuery,
  ASCII_ALNUM_PATTERN,
  commonWords,
  compareFileLookupPriority,
  extractDistinctiveTerms,
  extractHanRuns,
  MIN_FUZZY_TERM_LENGTH,
  normalizeMemoryText,
  type PackedRecall,
  packRecallSummaries,
  rankSearchRecords,
  recallSummaries,
  segmentWords as segmentMemoryWords,
  selectRecallRecords,
  silentEStemVariant,
  stemEnglishWord
} from './knowledge/memory/recall'
export type { TurnMemoryBinding } from './knowledge/memory/reference'
export type { McpTool, McpToolCallResult, McpToolSource } from './ports/mcp'
export {
  createHybridBm25Index,
  type HybridBm25Document,
  type PreparedBm25Index,
  searchHybridBm25
} from './knowledge/search/hybrid-bm25'
export {
  buildDecodedSafetyView,
  type DecodedSafetyView,
  hasStructuredSecretMaterial,
  redactSecrets,
  type SecretRedactionResult
} from './governance/security/secret-redactor'
export {
  catalogDescription,
  type ParsedSkillDocument,
  parseSkillDocument
} from './knowledge/skills/document'
export { MAX_SKILL_DOCUMENT_BYTES, MAX_SKILL_RESOURCE_BYTES } from './knowledge/skills/files'
export {
  checkSkillCollisionAgainstCatalog,
  type CollisionCandidate,
  detectSkillCollisions,
  type LintSkillOptions,
  lintSkillDocument
} from './knowledge/skills/lint'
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
} from './knowledge/skills/snapshot'
export {
  gradeSkillTrust,
  type SkillTrustAssessment,
  type SkillTrustFinding
} from './knowledge/skills/trust'
export {
  extractSymbolOutline,
  extractSymbolSourceBlock,
  isOutlineSourceExtension
} from './workspace/outline'
