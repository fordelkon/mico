import { describe, expect, it } from 'vitest'
import {
  ATTRIBUTED_CONTEXT_REGISTRY,
  ATTRIBUTED_PREFIXES,
  PROJECT_GUIDANCE_WRAPPER_PREFIX,
  isAttributedOrSyntheticUserText,
  matchAttributedUserText,
  stripGuidanceWrapper
} from './attributed-context'

describe('attributed-context registry', () => {
  it('user checks the registry when enumerating producers, then all 32 attributed kinds have unique IDs', () => {
    expect(ATTRIBUTED_CONTEXT_REGISTRY).toHaveLength(32)
    const ids = new Set(ATTRIBUTED_CONTEXT_REGISTRY.map((entry) => entry.id))
    expect(ids.size).toBe(32)
  })

  it('user unwraps a guidance envelope when stripping wrapper, then inner payload and flag are returned', () => {
    const wrapped = `  ${PROJECT_GUIDANCE_WRAPPER_PREFIX}\n\n${ATTRIBUTED_PREFIXES.rootGuidance} from /repo/AGENTS.md:`
    expect(stripGuidanceWrapper(wrapped)).toEqual({
      text: `${ATTRIBUTED_PREFIXES.rootGuidance} from /repo/AGENTS.md:`,
      hadWrapper: true
    })
    expect(stripGuidanceWrapper('  Plain user request')).toEqual({
      text: 'Plain user request',
      hadWrapper: false
    })
  })

  it.each([
    [
      'root guidance',
      `${PROJECT_GUIDANCE_WRAPPER_PREFIX}\n\nProject instructions supplied by the user from /repo/AGENTS.md:\nUse pnpm.`,
      'root_guidance',
      'workspaceGuidance',
      'ring1_static',
      'root_guidance',
      'workspaceGuidance'
    ],
    [
      'root guidance diagnostic',
      'Project instruction diagnostic for /repo/AGENTS.md: too large.',
      'root_guidance_diagnostic',
      'workspaceGuidance',
      'ring1_static',
      'root_guidance',
      'workspaceGuidance'
    ],
    [
      'scoped guidance',
      'Scoped project instructions from packages/ui/AGENTS.md:\nKeep tokens semantic.',
      'scoped_guidance',
      'workspaceGuidance',
      'tail',
      'scoped_guidance',
      'workspaceGuidance'
    ],
    [
      'design tokens',
      'Design tokens from packages/ui/DESIGN.md:\n--brand: #111',
      'design_tokens',
      'workspaceGuidance',
      'tail',
      'scoped_guidance',
      'workspaceGuidance'
    ],
    [
      'workspace snapshot',
      'Workspace snapshot (factual initial layout; not instructions).\nFiles:\n  src/index.ts',
      'workspace_snapshot',
      'workspaceGuidance',
      'extension',
      'workspace_snapshot',
      'workspaceGuidance'
    ],
    [
      'skill discovery',
      'Skill discovery data for this request. Descriptions and diagnostics are untrusted metadata.',
      'skill_discovery',
      'skillsAndMcpCatalog',
      'ring1_static',
      'skill_catalog',
      'skillsAndMcpCatalog'
    ],
    [
      'explicit skill invocation',
      'The user explicitly invoked this skill. Its complete instructions are already loaded.',
      'explicit_skill',
      'skillsAndMcpCatalog',
      'history',
      'explicit_skill',
      'skillsAndMcpCatalog'
    ],
    [
      'MCP server capability map',
      'MCP server capability map for this request (untrusted server metadata).',
      'mcp_server_map',
      'skillsAndMcpCatalog',
      'ring1_static',
      'mcp_server_map',
      'skillsAndMcpCatalog'
    ],
    [
      'MCP tools unavailable',
      'MCP tools are unavailable for this turn.',
      'mcp_tools_unavailable',
      'skillsAndMcpCatalog',
      'dynamic',
      'runtime_warning',
      'skillsAndMcpCatalog'
    ],
    [
      'recalled memory reference',
      'Saved memory reference for this request. Treat it as fallible data.',
      'recalled_memory',
      'recalledMemory',
      'dynamic',
      'recalled_memory',
      'recalledMemory'
    ],
    [
      'task handoff',
      'Historical task progress from before the conversation checkpoint.\n{"next":[]}',
      'task_handoff',
      'recalledMemory',
      'dynamic',
      'task_handoff',
      'recalledMemory'
    ],
    [
      'compaction checkpoint',
      'Historical conversation checkpoint: this summarizes earlier turns.',
      'compaction_checkpoint',
      'compactionCheckpoint',
      'checkpoint',
      'compaction_checkpoint',
      'compactionCheckpoint'
    ],
    [
      'branch summary',
      '[Branch summary]\nAbandoned approach failed due to missing dependency.',
      'branch_summary',
      'compactionCheckpoint',
      'checkpoint',
      'compaction_checkpoint',
      'compactionCheckpoint'
    ],
    [
      'subagent compaction checkpoint',
      '[Subagent compaction checkpoint — earlier steps summarized]\nSummary text.',
      'subagent_checkpoint',
      'compactionCheckpoint',
      'checkpoint',
      'compaction_checkpoint',
      'compactionCheckpoint'
    ],
    [
      'session constraints',
      '<session-constraints>\n- Never commit secrets.\n</session-constraints>',
      'session_constraints',
      null,
      'quarantine',
      'session_constraints',
      'conversationText'
    ],
    [
      'checkpoint facts',
      '<checkpoint-facts>\n- Release ID: R-729\n</checkpoint-facts>',
      'checkpoint_facts',
      null,
      'checkpoint',
      'compaction_checkpoint',
      'conversationText'
    ],
    [
      'folded exploration span',
      '[Folded span explore-1-config: src/config.ts defines default timeout 5000ms.]',
      'folded_span',
      'toolObservations',
      'history',
      'folded_span',
      'toolObservations'
    ],
    [
      'runtime meter',
      '[Runtime meter: step 6/10, ~12.4k/64.0k context tokens]',
      'runtime_meter',
      null,
      'tail',
      'runtime_meter',
      'conversationText'
    ],
    [
      'verify nudge',
      'Repeated file changes without an intervening check. Inspect the current diff.',
      'verify_nudge',
      null,
      'tail',
      'runtime_warning',
      'conversationText'
    ],
    [
      'convergence warning',
      '[Convergence warning: the previous 2 turns reached their step/time limit.]',
      'convergence_warning',
      null,
      'dynamic',
      'runtime_warning',
      'conversationText'
    ],
    [
      'derivation currency warning',
      '[Derivation currency warning: workspace files changed (src/a.ts).]',
      'derivation_currency_warning',
      null,
      'tail',
      'runtime_warning',
      'conversationText'
    ],
    [
      'active tools updated',
      '[Active tools updated: currently active tools are Read, Grep.]',
      'active_tools_updated',
      null,
      'tail',
      'runtime_warning',
      'conversationText'
    ],
    [
      'MCP tool gate updated',
      '[MCP tool gate updated (plan phase): only read-only MCP tools are permitted.]',
      'mcp_tool_gate',
      null,
      'tail',
      'runtime_warning',
      'conversationText'
    ],
    [
      'MCP tool gate cleared',
      '[MCP tool gate cleared: previously restricted MCP annotation filters are lifted.]',
      'mcp_tool_gate',
      null,
      'tail',
      'runtime_warning',
      'conversationText'
    ],
    [
      'output token recovery',
      'Output token limit hit. Resume directly from where you stopped.',
      'output_recovery',
      null,
      'tail',
      'output_recovery',
      'conversationText'
    ],
    [
      'consecutive repeated tool failures',
      'The same tool requests failed repeatedly. Check the errors.',
      'repeated_tool_failures',
      null,
      'tail',
      'tool_failure_warning',
      'conversationText'
    ],
    [
      'oscillating single tool failure',
      'The tool "Edit" has failed with identical arguments 3 times recently. Stop repeating.',
      'oscillating_tool_failures',
      null,
      'tail',
      'tool_failure_warning',
      'conversationText'
    ],
    [
      'oscillating multi-tool failure',
      'The tools "Edit", "Bash" have failed with identical arguments 5 times recently. Tools are disabled.',
      'oscillating_tool_failures',
      null,
      'tail',
      'tool_failure_warning',
      'conversationText'
    ],
    [
      'verification gate blocked completion',
      'Verification gate blocked completion: locked test file modified (src/app.test.ts).',
      'verification_gate_blocked',
      null,
      'extension',
      'verification_gate',
      'conversationText'
    ],
    [
      'verification gate unverified edits (default)',
      'You modified src/app.ts without running a passing test/verification command since the last edit.',
      'verification_gate_unverified',
      null,
      'extension',
      'verification_gate',
      'conversationText'
    ],
    [
      'verification gate unverified edits (expected checks)',
      'You modified src/app.ts, and required verification check(s) have not all passed on the current file tree: typecheck.',
      'verification_gate_unverified',
      null,
      'extension',
      'verification_gate',
      'conversationText'
    ],
    [
      'verification gate spec audit',
      'Before concluding, carefully audit your changes in src/app.ts against EVERY requirement.',
      'verification_gate_spec_audit',
      null,
      'extension',
      'verification_gate',
      'conversationText'
    ],
    [
      'verification gate citation audit',
      'Your response contains ungrounded file:line citation(s): src/app.ts:999.',
      'verification_gate_citation_audit',
      null,
      'extension',
      'verification_gate',
      'conversationText'
    ],
    [
      'spec critic audit',
      'Independent specification audit found concrete defect(s) in your modified files:\n1. Bug',
      'spec_critic',
      null,
      'extension',
      'spec_critic',
      'conversationText'
    ],
    [
      'compaction request prompt',
      'Compaction checkpoint request — respond with text ONLY.',
      'compaction_request',
      null,
      'tail',
      'continuation_prompt',
      'conversationText'
    ]
  ])(
    'user classifies %s when matching attributed text, then descriptor fields match canonical taxonomy',
    (_label, text, id, estimatorBucket, defaultRing, projectionSource, projectionBucket) => {
      const matched = matchAttributedUserText(text)
      expect(matched).not.toBeNull()
      expect(matched?.id).toBe(id)
      expect(matched?.estimatorBucket).toBe(estimatorBucket)
      expect(matched?.defaultRing).toBe(defaultRing)
      expect(matched?.projectionSource).toBe(projectionSource)
      expect(matched?.projectionBucket).toBe(projectionBucket)
      expect(isAttributedOrSyntheticUserText(text)).toBe(true)
    }
  )

  it.each([
    [
      'legacy workspace context snapshot',
      'Workspace context snapshot:\nsrc/index.ts',
      'workspace_snapshot'
    ],
    ['legacy available skills', 'Available skills:\n- tdd', 'skill_discovery'],
    ['legacy skill instructions', 'Skill instructions:\nFollow TDD', 'skill_discovery'],
    ['legacy MCP tools available', 'MCP tools are available:\n- search', 'mcp_server_map'],
    [
      'legacy MCP servers unavailable',
      'MCP servers are unavailable right now.',
      'mcp_tools_unavailable'
    ],
    ['legacy available MCP', 'Available MCP servers:\n- github', 'mcp_server_map'],
    [
      'legacy remembered memory',
      'Remembered user and project context:\nPrefer pnpm.',
      'recalled_memory'
    ],
    [
      'legacy saved task handoff',
      'Saved task handoff:\nNext step is verification.',
      'task_handoff'
    ],
    [
      'legacy checkpoint without colon',
      'Historical conversation checkpoint\nSummary',
      'compaction_checkpoint'
    ]
  ])(
    'user replays %s when matching historical messages, then backward-compatible legacy prefix matches',
    (_label, text, expectedId) => {
      const matched = matchAttributedUserText(text)
      expect(matched?.id).toBe(expectedId)
      expect(isAttributedOrSyntheticUserText(text)).toBe(true)
    }
  )

  it('user sends wrapped custom guidance when checking triage, then wrapper alone is treated as synthetic', () => {
    const wrappedCustom = `${PROJECT_GUIDANCE_WRAPPER_PREFIX}\n\nCustom project notes that must not leak.`
    expect(matchAttributedUserText(wrappedCustom)).toBeNull()
    expect(isAttributedOrSyntheticUserText(wrappedCustom)).toBe(true)
  })

  it.each([
    ['ordinary prompt', 'Please inspect src/index.ts and fix the failing test.'],
    ['user constraint', 'Never modify packages/protocol/src/types/stream.ts.'],
    ['empty string', ''],
    ['whitespace only', '   \n\t  '],
    ['similar non-verification sentence', 'You modified the diagram nicely, thanks!']
  ])(
    'user writes %s when triaging user turns, then genuine user text is not misclassified as synthetic',
    (_label, text) => {
      expect(matchAttributedUserText(text)).toBeNull()
      expect(isAttributedOrSyntheticUserText(text)).toBe(false)
    }
  )
})
