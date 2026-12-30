/**
 * `@mico/plugin-knowledge` — Official Knowledge & Retrieval plugin and owned
 * Skills, Memory, and MCP capability implementations.
 */

// Plugin entrypoint
export { createKnowledgePlugin, type KnowledgePluginOptions } from './plugin'

// Skills subsystem
export {
  buildSkillMetadata,
  type CachedSkillParse,
  lookupStatGateCache,
  recordStatGateMiss,
  registerSkillCacheClearHook,
  sameStatIdentity,
  setStatGateEntry
} from './skills/cache'
export {
  discoverSkillRoots,
  formatSkill,
  formatSkillHeader,
  type RootDiscovery
} from './skills/discovery'
export { catalogDescription, type ParsedSkillDocument, parseSkillDocument } from './skills/document'
export {
  assertContained,
  assertOutputSize,
  MAX_SKILL_DOCUMENT_BYTES,
  MAX_SKILL_RESOURCE_BYTES,
  readSkillFile,
  readSkillFileWithStat,
  resolveResourcePath,
  type SkillFileReadResult,
  type SkillFileStatIdentity,
  toStatIdentity
} from './skills/files'
export {
  checkSkillCollisionAgainstCatalog,
  type CollisionCandidate,
  DEFAULT_SKILL_COLLISION_THRESHOLD,
  detectSkillCollisions,
  type LintSkillOptions,
  lintSkillDocument,
  MAX_SKILL_BODY_LINES,
  RECOMMENDED_SKILL_DESCRIPTION_MAX_LENGTH
} from './skills/lint'
export { PROJECT_SKILL_ROOTS, type ProjectSkillRoot, skillScope } from './skills/roots'
export {
  buildL0SkillDomainMap,
  clearSkillSnapshotCache,
  createSkillSnapshot,
  getSkillSnapshotCacheStats,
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
  type SkillSnapshotCacheStats,
  type SkillSnapshotOptions,
  type SkillSource,
  type SkillTrustPolicy
} from './skills/snapshot'
export {
  gradeSkillTrust,
  type SkillTrustAssessment,
  type SkillTrustFinding
} from './skills/trust'
export type { DiscoveryDiagnostic, RegisteredSkill } from './skills/types'

// Memory subsystem
export {
  type AttemptMemory,
  captureMemoryReference,
  type TurnMemory,
  type TurnMemoryBinding
} from './memory/reference'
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

// MCP subsystem
export {
  buildMcpGateNotice,
  createMcpAnnotationPredicate,
  type McpAnnotationGate,
  type McpToolAnnotationLookup,
  type ToolCallPredicate,
  type ToolCallPredicateDecision
} from './mcp/annotation-gate'
export {
  buildL0McpServerMap,
  computeMcpToolSchemaDigest,
  createMcpTools,
  DEFAULT_MCP_L0_MAX_BYTES,
  MAX_MCP_INLINE_BYTES,
  MCP_DEFERRED_SCHEMA_BYTES_THRESHOLD,
  MCP_DEFERRED_TOOL_COUNT_THRESHOLD,
  MCP_EXACT_TOOLS_MAX,
  MCP_INLINE_SCHEMA_PAGE_BYTES,
  type McpL0ServerDigest,
  type McpL0ServerMap,
  type McpPresentedOutput,
  type McpPresenterOptions,
  type McpSpillObservationHook,
  type McpTool,
  type McpToolCallResult,
  type McpToolSource,
  type McpToolsOptions,
  presentMcpCallOutput,
  shouldDeferMcpSchemas
} from './mcp/mcp-tools'
export {
  applyJsonFieldProjection,
  type FieldProjectionResult,
  MAX_JSON_TRAVERSAL_DEPTH
} from './mcp/projection'
export {
  bindMcpStubDescriptors,
  type BoundMcpStubDescriptor,
  renderBoundMcpStubs,
  renderMcpStubDeclarations
} from './mcp/stub-renderer'

// Prompt discovery & policy sections
export {
  ASSISTANT_FALLBACK_POLICY,
  buildCodeModePolicy,
  type BuildCodeModePolicyOptions,
  EVIDENCE_POLICY,
  formatMcpServerMapContext,
  MAX_MCP_SERVER_MAP_BYTES,
  MCP_POLICY,
  MCP_SERVER_MAP_HEADER,
  MEMORY_POLICY,
  RECOVERY_POLICY,
  skillDiscovery,
  SKILLS_POLICY,
  SUBAGENT_POLICY,
  WORKING_METHOD_POLICY
} from './prompt/agent-instructions'

// Workspace sources
export {
  type DiscoveryOptions,
  prepareWorkspaceSources,
  type WorkspaceDiscovery,
  type WorkspaceSources
} from './workspace/sources'

// Knowledge tools
export {
  ActiveToolController,
  type ActiveToolStepState,
  type SetActiveToolsOptions
} from './tools/active-tools'
export {
  createMemoryTools,
  type MemoryRememberToolInput,
  MemoryRememberToolInputSchema,
  type MemoryTools,
  type SearchMemoryDriftHint
} from './tools/memory-tools'
export {
  createSaveSkillTool,
  type SaveSkillToolOptions,
  SKILL_EXTRACTION_REMINDER
} from './tools/save-skill'
export {
  createLoadSkillTool,
  createReadSkillResourceTool,
  createSearchSkillsTool,
  SKILL_APPLICABILITY_GATE_REMINDER
} from './tools/skill-tools'
export { checkYamlSyntax } from './tools/yaml-syntax-check'
