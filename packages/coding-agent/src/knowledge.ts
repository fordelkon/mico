/**
 * `@mico/coding-agent/knowledge` — Pure leaf contracts and utilities for desktop
 * non-session adapters (`memory`, `workspace`, `mcp`) without pulling runtime,
 * tools, agents, extensions, or session orchestration.
 */

export { redactSecrets } from './governance/security/secret-redactor'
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
  type TurnMemoryBinding,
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
export { searchHybridBm25 } from './knowledge/search/hybrid-bm25'
export { parseSkillDocument } from './knowledge/skills/document'
export { MAX_SKILL_DOCUMENT_BYTES } from './knowledge/skills/files'
export { checkSkillCollisionAgainstCatalog, lintSkillDocument } from './knowledge/skills/lint'
export {
  buildL0SkillDomainMap,
  clearSkillSnapshotCache,
  createSkillSnapshot,
  SKILL_ROOTS,
  skillCatalog,
  type SkillMetadata,
  skillSettingsCatalog,
  type SkillSnapshot
} from './knowledge/skills/snapshot'
export { gradeSkillTrust } from './knowledge/skills/trust'
export type { McpTool, McpToolCallResult, McpToolSource } from './ports/mcp'
export { extractSymbolSourceBlock } from './workspace/outline'
