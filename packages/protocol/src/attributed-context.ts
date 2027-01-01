import type { ContextTokenBreakdown } from './types/context-measurement'
import type {
  ContextProjectionBucket,
  ContextProjectionRing,
  ContextProjectionSourceKind
} from './types/context-projection'

const PROJECT_GUIDANCE_WRAPPER_PREFIX =
  'Context for the current user request; does not replace that request.'

/**
 * Canonical prefixes for all runtime-attributed and synthetic `role: 'user'` messages.
 * Producers and consumers across `@mico/agent-core` and `@mico/coding-agent` must share
 * these definitions so estimator bucketing, ring projection, and constraint triage stay aligned.
 */
const ATTRIBUTED_PREFIXES = {
  rootGuidance: 'Project instructions supplied by the user',
  rootGuidanceDiagnostic: 'Project instruction diagnostic for ',
  scopedGuidance: 'Scoped project instructions from ',
  designTokens: 'Design tokens from ',
  workspaceSnapshot: 'Workspace snapshot (',
  skillDiscovery: 'Skill discovery data for this request.',
  explicitSkill: 'The user explicitly invoked this skill.',
  mcpServerMap: 'MCP server capability map for this request',
  mcpToolsUnavailable: 'MCP tools are unavailable',
  recalledMemory: 'Saved memory reference for this request.',
  taskHandoff: 'Historical task progress from before the conversation checkpoint.',
  compactionCheckpoint: 'Historical conversation checkpoint:',
  branchSummary: '[Branch summary]',
  /** Legacy read-compatibility prefix for older persisted subagent checkpoints; new subagent compactions use canonical `toProviderCheckpointContext`. */
  subagentCheckpoint: '[Subagent compaction checkpoint — earlier steps summarized]',
  sessionConstraints: '<session-constraints>',
  checkpointFacts: '<checkpoint-facts>',
  foldedSpan: '[Folded span ',
  runtimeMeter: '[Runtime meter:',
  verifyNudge: 'Repeated file changes without an intervening check.',
  convergenceWarning: '[Convergence warning:',
  derivationCurrencyWarning: '[Derivation currency warning:',
  activeToolsUpdated: '[Active tools updated:',
  mcpGatePrefix: '[MCP tool gate ',
  outputRecovery: 'Output token limit hit.',
  repeatedToolFailures: 'The same tool requests failed repeatedly.',
  verificationBlocked: 'Verification gate blocked completion:',
  verificationSpecAudit: 'Before concluding, carefully audit your changes in ',
  verificationCitationAudit: 'Your response contains ungrounded file:line citation(s):',
  specCritic: 'Independent specification audit found concrete defect(s) in your modified files:',
  compactionRequest: 'Compaction checkpoint request — respond with text ONLY.'
} as const

const MEMORY_UNAVAILABLE_NOTICE =
  'Saved memory is unavailable. Use SearchMemory to inspect the error before relying on it.'

/** Match the standalone notice without interpreting JSON summary text as a status signal. */
function isMemoryUnavailableNotice(text: string): boolean {
  return text.endsWith(`\n${MEMORY_UNAVAILABLE_NOTICE}`)
}

/** Matches both single-tool and multi-tool oscillation failure notices from `RepeatedToolFailures`. */
const REPEATED_TOOL_OSCILLATION_PATTERN =
  /^The tools? "[^"]+"(?:, "[^"]+")* (?:has|have) failed with identical arguments \d+ times recently\./

/** Matches both unverified-edit and missing-expected-checks nudges from the verification gate. */
const VERIFICATION_GATE_UNVERIFIED_PATTERN =
  /^You modified [^\n]+(?: without running a passing test\/verification command since the last edit\.|, and required verification check\(s\) have not all passed)/

type AttributedMessageId =
  | 'root_guidance'
  | 'root_guidance_diagnostic'
  | 'scoped_guidance'
  | 'design_tokens'
  | 'workspace_snapshot'
  | 'skill_discovery'
  | 'explicit_skill'
  | 'mcp_server_map'
  | 'mcp_tools_unavailable'
  | 'recalled_memory'
  | 'task_handoff'
  | 'compaction_checkpoint'
  | 'branch_summary'
  | 'subagent_checkpoint'
  | 'session_constraints'
  | 'checkpoint_facts'
  | 'folded_span'
  | 'runtime_meter'
  | 'verify_nudge'
  | 'convergence_warning'
  | 'derivation_currency_warning'
  | 'active_tools_updated'
  | 'mcp_tool_gate'
  | 'output_recovery'
  | 'repeated_tool_failures'
  | 'oscillating_tool_failures'
  | 'verification_gate_blocked'
  | 'verification_gate_unverified'
  | 'verification_gate_spec_audit'
  | 'verification_gate_citation_audit'
  | 'spec_critic'
  | 'compaction_request'

interface AttributedMessageDescriptor {
  readonly id: AttributedMessageId
  readonly prefixes: readonly string[]
  readonly legacyPrefixes?: readonly string[]
  readonly patterns?: readonly RegExp[]
  readonly estimatorBucket: keyof ContextTokenBreakdown | null
  readonly defaultRing: ContextProjectionRing
  readonly projectionSource: ContextProjectionSourceKind
  readonly projectionBucket: ContextProjectionBucket
  readonly excludeFromUserConstraintTriage: boolean
}

interface StrippedGuidanceWrapper {
  readonly text: string
  readonly hadWrapper: boolean
}

const ATTRIBUTED_CONTEXT_REGISTRY: readonly AttributedMessageDescriptor[] = [
  {
    id: 'root_guidance',
    prefixes: [ATTRIBUTED_PREFIXES.rootGuidance],
    estimatorBucket: 'workspaceGuidance',
    defaultRing: 'ring1_static',
    projectionSource: 'root_guidance',
    projectionBucket: 'workspaceGuidance',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'root_guidance_diagnostic',
    prefixes: [ATTRIBUTED_PREFIXES.rootGuidanceDiagnostic],
    legacyPrefixes: ['Project instruction diagnostic'],
    estimatorBucket: 'workspaceGuidance',
    defaultRing: 'ring1_static',
    projectionSource: 'root_guidance',
    projectionBucket: 'workspaceGuidance',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'scoped_guidance',
    prefixes: [ATTRIBUTED_PREFIXES.scopedGuidance],
    estimatorBucket: 'workspaceGuidance',
    defaultRing: 'tail',
    projectionSource: 'scoped_guidance',
    projectionBucket: 'workspaceGuidance',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'design_tokens',
    prefixes: [ATTRIBUTED_PREFIXES.designTokens],
    estimatorBucket: 'workspaceGuidance',
    defaultRing: 'tail',
    projectionSource: 'scoped_guidance',
    projectionBucket: 'workspaceGuidance',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'workspace_snapshot',
    prefixes: [ATTRIBUTED_PREFIXES.workspaceSnapshot],
    legacyPrefixes: ['Workspace context snapshot'],
    estimatorBucket: 'workspaceGuidance',
    defaultRing: 'extension',
    projectionSource: 'workspace_snapshot',
    projectionBucket: 'workspaceGuidance',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'skill_discovery',
    prefixes: [ATTRIBUTED_PREFIXES.skillDiscovery],
    legacyPrefixes: [
      'Skill discovery data',
      'Skill discovery',
      'Available skills',
      'Skill instructions'
    ],
    estimatorBucket: 'skillsAndMcpCatalog',
    defaultRing: 'ring1_static',
    projectionSource: 'skill_catalog',
    projectionBucket: 'skillsAndMcpCatalog',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'explicit_skill',
    prefixes: [ATTRIBUTED_PREFIXES.explicitSkill],
    estimatorBucket: 'skillsAndMcpCatalog',
    defaultRing: 'history',
    projectionSource: 'explicit_skill',
    projectionBucket: 'skillsAndMcpCatalog',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'mcp_server_map',
    prefixes: [ATTRIBUTED_PREFIXES.mcpServerMap],
    legacyPrefixes: ['MCP server capability map', 'MCP tools are available', 'Available MCP'],
    estimatorBucket: 'skillsAndMcpCatalog',
    defaultRing: 'ring1_static',
    projectionSource: 'mcp_server_map',
    projectionBucket: 'skillsAndMcpCatalog',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'mcp_tools_unavailable',
    prefixes: [ATTRIBUTED_PREFIXES.mcpToolsUnavailable],
    legacyPrefixes: ['MCP servers are unavailable'],
    estimatorBucket: 'skillsAndMcpCatalog',
    defaultRing: 'dynamic',
    projectionSource: 'runtime_warning',
    projectionBucket: 'skillsAndMcpCatalog',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'recalled_memory',
    prefixes: [ATTRIBUTED_PREFIXES.recalledMemory],
    legacyPrefixes: ['Saved memory reference', 'Remembered user and project context'],
    estimatorBucket: 'recalledMemory',
    defaultRing: 'dynamic',
    projectionSource: 'recalled_memory',
    projectionBucket: 'recalledMemory',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'task_handoff',
    prefixes: [ATTRIBUTED_PREFIXES.taskHandoff],
    legacyPrefixes: ['Saved task handoff'],
    estimatorBucket: 'recalledMemory',
    defaultRing: 'dynamic',
    projectionSource: 'task_handoff',
    projectionBucket: 'recalledMemory',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'compaction_checkpoint',
    prefixes: [ATTRIBUTED_PREFIXES.compactionCheckpoint],
    legacyPrefixes: ['Historical conversation checkpoint'],
    estimatorBucket: 'compactionCheckpoint',
    defaultRing: 'checkpoint',
    projectionSource: 'compaction_checkpoint',
    projectionBucket: 'compactionCheckpoint',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'branch_summary',
    prefixes: [ATTRIBUTED_PREFIXES.branchSummary],
    estimatorBucket: 'compactionCheckpoint',
    defaultRing: 'checkpoint',
    projectionSource: 'compaction_checkpoint',
    projectionBucket: 'compactionCheckpoint',
    excludeFromUserConstraintTriage: true
  },
  // Legacy read-compatibility entry for older persisted subagent checkpoints;
  // new subagent compactions emit canonical `toProviderCheckpointContext` (`compaction_checkpoint`).
  {
    id: 'subagent_checkpoint',
    prefixes: [ATTRIBUTED_PREFIXES.subagentCheckpoint],
    legacyPrefixes: ['[Subagent compaction checkpoint'],
    estimatorBucket: 'compactionCheckpoint',
    defaultRing: 'checkpoint',
    projectionSource: 'compaction_checkpoint',
    projectionBucket: 'compactionCheckpoint',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'session_constraints',
    prefixes: [ATTRIBUTED_PREFIXES.sessionConstraints],
    estimatorBucket: null,
    defaultRing: 'quarantine',
    projectionSource: 'session_constraints',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'checkpoint_facts',
    prefixes: [ATTRIBUTED_PREFIXES.checkpointFacts],
    estimatorBucket: null,
    defaultRing: 'checkpoint',
    projectionSource: 'compaction_checkpoint',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'folded_span',
    prefixes: [ATTRIBUTED_PREFIXES.foldedSpan],
    estimatorBucket: 'toolObservations',
    defaultRing: 'history',
    projectionSource: 'folded_span',
    projectionBucket: 'toolObservations',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'runtime_meter',
    prefixes: [ATTRIBUTED_PREFIXES.runtimeMeter],
    estimatorBucket: null,
    defaultRing: 'tail',
    projectionSource: 'runtime_meter',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'verify_nudge',
    prefixes: [ATTRIBUTED_PREFIXES.verifyNudge],
    estimatorBucket: null,
    defaultRing: 'tail',
    projectionSource: 'runtime_warning',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'convergence_warning',
    prefixes: [ATTRIBUTED_PREFIXES.convergenceWarning],
    estimatorBucket: null,
    defaultRing: 'dynamic',
    projectionSource: 'runtime_warning',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'derivation_currency_warning',
    prefixes: [ATTRIBUTED_PREFIXES.derivationCurrencyWarning],
    estimatorBucket: null,
    defaultRing: 'tail',
    projectionSource: 'runtime_warning',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'active_tools_updated',
    prefixes: [ATTRIBUTED_PREFIXES.activeToolsUpdated],
    estimatorBucket: null,
    defaultRing: 'tail',
    projectionSource: 'runtime_warning',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'mcp_tool_gate',
    prefixes: [ATTRIBUTED_PREFIXES.mcpGatePrefix],
    estimatorBucket: null,
    defaultRing: 'tail',
    projectionSource: 'runtime_warning',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'output_recovery',
    prefixes: [ATTRIBUTED_PREFIXES.outputRecovery],
    estimatorBucket: null,
    defaultRing: 'tail',
    projectionSource: 'output_recovery',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'repeated_tool_failures',
    prefixes: [ATTRIBUTED_PREFIXES.repeatedToolFailures],
    estimatorBucket: null,
    defaultRing: 'tail',
    projectionSource: 'tool_failure_warning',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'oscillating_tool_failures',
    prefixes: [],
    patterns: [REPEATED_TOOL_OSCILLATION_PATTERN],
    estimatorBucket: null,
    defaultRing: 'tail',
    projectionSource: 'tool_failure_warning',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'verification_gate_blocked',
    prefixes: [ATTRIBUTED_PREFIXES.verificationBlocked],
    estimatorBucket: null,
    defaultRing: 'extension',
    projectionSource: 'verification_gate',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'verification_gate_unverified',
    prefixes: [],
    patterns: [VERIFICATION_GATE_UNVERIFIED_PATTERN],
    estimatorBucket: null,
    defaultRing: 'extension',
    projectionSource: 'verification_gate',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'verification_gate_spec_audit',
    prefixes: [ATTRIBUTED_PREFIXES.verificationSpecAudit],
    estimatorBucket: null,
    defaultRing: 'extension',
    projectionSource: 'verification_gate',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'verification_gate_citation_audit',
    prefixes: [ATTRIBUTED_PREFIXES.verificationCitationAudit],
    estimatorBucket: null,
    defaultRing: 'extension',
    projectionSource: 'verification_gate',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'spec_critic',
    prefixes: [ATTRIBUTED_PREFIXES.specCritic],
    estimatorBucket: null,
    defaultRing: 'extension',
    projectionSource: 'spec_critic',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  },
  {
    id: 'compaction_request',
    prefixes: [ATTRIBUTED_PREFIXES.compactionRequest],
    estimatorBucket: null,
    defaultRing: 'tail',
    projectionSource: 'continuation_prompt',
    projectionBucket: 'conversationText',
    excludeFromUserConstraintTriage: true
  }
]

/**
 * Strips leading whitespace and the optional `PROJECT_GUIDANCE_WRAPPER_PREFIX` envelope
 * from an attributed `role: 'user'` message payload.
 */
function stripGuidanceWrapper(text: string): StrippedGuidanceWrapper {
  const trimmed = text.trimStart()
  if (trimmed.startsWith(PROJECT_GUIDANCE_WRAPPER_PREFIX)) {
    return {
      text: trimmed.slice(PROJECT_GUIDANCE_WRAPPER_PREFIX.length).trimStart(),
      hadWrapper: true
    }
  }
  return { text: trimmed, hadWrapper: false }
}

function matchesDescriptor(candidate: string, descriptor: AttributedMessageDescriptor): boolean {
  for (const prefix of descriptor.prefixes) {
    if (candidate.startsWith(prefix)) return true
  }
  if (descriptor.legacyPrefixes) {
    for (const prefix of descriptor.legacyPrefixes) {
      if (candidate.startsWith(prefix)) return true
    }
  }
  if (descriptor.patterns) {
    for (const pattern of descriptor.patterns) {
      if (pattern.test(candidate)) return true
    }
  }
  return false
}

/**
 * Matches a `role: 'user'` message text (with or without `PROJECT_GUIDANCE_WRAPPER_PREFIX`)
 * against the canonical attributed/synthetic context registry.
 */
function matchAttributedUserText(text: string): AttributedMessageDescriptor | null {
  const { text: candidate } = stripGuidanceWrapper(text)
  if (candidate.length === 0) return null
  for (const descriptor of ATTRIBUTED_CONTEXT_REGISTRY) {
    if (matchesDescriptor(candidate, descriptor)) return descriptor
  }
  return null
}

/**
 * Returns `true` when `text` is wrapped in `PROJECT_GUIDANCE_WRAPPER_PREFIX` or matches
 * an attributed/synthetic descriptor excluded from genuine user constraint triage.
 */
function isAttributedOrSyntheticUserText(text: string): boolean {
  const { text: candidate, hadWrapper } = stripGuidanceWrapper(text)
  if (hadWrapper) return true
  if (candidate.length === 0) return false
  for (const descriptor of ATTRIBUTED_CONTEXT_REGISTRY) {
    if (matchesDescriptor(candidate, descriptor)) {
      return descriptor.excludeFromUserConstraintTriage
    }
  }
  return false
}

export {
  ATTRIBUTED_CONTEXT_REGISTRY,
  ATTRIBUTED_PREFIXES,
  MEMORY_UNAVAILABLE_NOTICE,
  PROJECT_GUIDANCE_WRAPPER_PREFIX,
  REPEATED_TOOL_OSCILLATION_PATTERN,
  VERIFICATION_GATE_UNVERIFIED_PATTERN,
  isAttributedOrSyntheticUserText,
  isMemoryUnavailableNotice,
  matchAttributedUserText,
  stripGuidanceWrapper
}
export type { AttributedMessageDescriptor, AttributedMessageId, StrippedGuidanceWrapper }
