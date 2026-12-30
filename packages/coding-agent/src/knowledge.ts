/**
 * `@mico/coding-agent/knowledge` — Pure leaf contracts and utilities for desktop
 * non-session adapters (`memory`, `workspace`, `mcp`) without pulling runtime,
 * tools, agents, extensions, or session orchestration.
 */

export {
  MAX_MEMORY_EVIDENCE_FILE_BYTES,
  MAX_MEMORY_EVIDENCE_ITEMS,
  MAX_MEMORY_SEARCH_BYTES,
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
  type MemoryTaintLevel,
  MemoryTaintLevelSchema,
  type MemoryTaskPhase,
  MemoryTaskPhaseSchema,
  type MemoryToolRememberInput,
  MemoryToolRememberInputSchema,
  type MemoryVerificationState,
  MemoryVerificationStateSchema,
  MemoryVersionSchema
} from './memory/schema'
export type { McpTool, McpToolCallResult, McpToolSource } from './ports/mcp'
export {
  createHybridBm25Index,
  type HybridBm25Document,
  type PreparedBm25Index,
  searchHybridBm25
} from './search/hybrid-bm25'
export { redactSecrets, type SecretRedactionResult } from './security/secret-redactor'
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
