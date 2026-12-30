# @mico/plugin-knowledge

[简体中文](README.zh-CN.md) · [ADR-010](../../docs/adr/010-minimal-agent-kernel-and-plugins.md) · [Tools, skills and MCP](../../docs/architecture/tools-skills-mcp.md) · [Context and memory](../../docs/architecture/context-and-memory.md)

This plugin physically owns Mico's progressive-disclosure knowledge and retrieval stack: skills discovery, linting, and trust grading; bi-temporal memory schemas and tools; MCP discovery/call tools with standalone `ts_stub` rendering and fail-closed annotation gating; prompt instruction policies; workspace source capture; cache-safe active-tool control; and YAML syntax validation. It owns the `yaml` runtime dependency alongside `zod` (keeping YAML out of the kernel) and depends strictly on [`@mico/coding-agent`](../coding-agent/README.md), [`@mico/agent-core`](../agent-core/README.md), [`@mico/ai-providers`](../ai-providers/README.md), and [`@mico/protocol`](../protocol/README.md), with zero cross-plugin or `@mico/agent-runtime` imports.

## Entry points

| [Public export](src/index.ts) | Use it for | Ownership |
| --- | --- | --- |
| [`createKnowledgePlugin`](src/plugin.ts) | Composable knowledge plugin for `createSession` | Registers skill, MCP, and memory tools, injects L0 skill/MCP prompt maps, and enforces optional fail-closed MCP annotation gates in `onBeforeToolCall`. |
| [`createSkillSnapshot`](src/skills/snapshot.ts), [`buildL0SkillDomainMap`](src/skills/snapshot.ts), [`parseSkillDocument`](src/skills/document.ts), [`lintSkillDocument`](src/skills/lint.ts), [`gradeSkillTrust`](src/skills/trust.ts), [`SKILL_ROOTS`](src/skills/snapshot.ts) | Skills discovery, caching, lint and trust (`skills/*`) | Discovers workspace/user skill roots, validates path containment and byte caps, caches parses by stat identity, checks collisions, and grades skill trust. |
| [`MemoryToolRememberInputSchema`](src/memory/schema.ts), [`captureMemoryReference`](src/memory/reference.ts), [`createMemoryTools`](src/tools/memory-tools.ts) | Bi-temporal memory contracts and tools (`memory/*`) | Defines Zod memory schemas, turn/attempt memory bindings, and `SearchMemory`, `RememberMemory`, and `ForgetMemory` with symbol-anchored evidence hashes. |
| [`createMcpTools`](src/mcp/mcp-tools.ts), [`renderMcpStubDeclarations`](src/mcp/stub-renderer.ts), [`createMcpAnnotationPredicate`](src/mcp/annotation-gate.ts), [`applyJsonFieldProjection`](src/mcp/projection.ts), [`presentMcpCallOutput`](src/mcp/mcp-tools.ts) | Progressive MCP discovery, `ts_stub` rendering and gating (`mcp/*`) | Provides `SearchMcpTools` and `CallMcpTool` with deferred schemas, standalone TypeScript stub output, outbound payload redaction/projection, and annotation gating. |
| [`createSearchSkillsTool`](src/tools/skill-tools.ts), [`createLoadSkillTool`](src/tools/skill-tools.ts), [`createReadSkillResourceTool`](src/tools/skill-tools.ts), [`createSaveSkillTool`](src/tools/save-skill.ts) | Skill retrieval and manual skill extraction | Implements `SearchSkills`, `LoadSkill`, `ReadSkillResource`, and manual-only `SaveSkill` proposals under `.agents/skills/learned-<name>/SKILL.md`. |
| [`agent-instructions.ts`](src/prompt/agent-instructions.ts) & [`prepareWorkspaceSources`](src/workspace/sources.ts) | Prompt policy blocks and workspace source capture | Exports reusable policy constants (`WORKING_METHOD_POLICY`, `SKILLS_POLICY`, `MCP_POLICY`, `MEMORY_POLICY`, `buildCodeModePolicy`, `skillDiscovery`, `formatMcpServerMapContext`) and one-shot workspace discovery. |
| [`ActiveToolController`](src/tools/active-tools.ts) & [`checkYamlSyntax`](src/tools/yaml-syntax-check.ts) | Cache-safe tool narrowing and YAML validation | Restricts active tools and MCP phases without invalidating Token-0 prefixes; validates single- and multi-document YAML via `yaml`. |

## Compose with `createSession`

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createSession } from '@mico/coding-agent'
import { createKnowledgePlugin, type McpTool } from '@mico/plugin-knowledge'

export async function runKnowledgeSession(
  provider: ChatProvider,
  cwd: string,
  mcpTools: readonly McpTool[]
) {
  const session = await createSession({
    provider,
    cwd,
    plugins: [
      createKnowledgePlugin({
        cwd,
        skills: true,
        mcp: mcpTools,
        mcpAnnotationGate: { excludeDestructive: true }
      })
    ]
  })
  try {
    return await session.prompt('Search connected docs and summarize the release checklist.')
  } finally {
    await session.dispose()
  }
}
```

`KnowledgePluginOptions` accepts `cwd`, `userHome`, `skills` (`SkillSnapshot | boolean`), `skillPreferences`, `authorizedSkillIds`, `mcp` (`readonly McpTool[] | McpToolSource`), `mcpAnnotationGate`, and `memory` (`MemoryContext`).

## Boundaries and invariants

- **Skill containment and manual-only writes**: [`files.ts`](src/skills/files.ts) enforces root path containment (`assertContained`) and size caps (`MAX_SKILL_DOCUMENT_BYTES`, `MAX_SKILL_RESOURCE_BYTES`), while [`cache.ts`](src/skills/cache.ts), [`lint.ts`](src/skills/lint.ts), and [`trust.ts`](src/skills/trust.ts) gate parse reuse, collisions, and trust grades. [`createSaveSkillTool`](src/tools/save-skill.ts) always writes `disable-model-invocation: true` and refuses to overwrite existing skills.
- **Anti-spoofing memory tools**: [`createMemoryTools`](src/tools/memory-tools.ts) parses model calls through [`MemoryToolRememberInputSchema`](src/memory/schema.ts) so callers cannot spoof `provenance` or `taintLevel`, and computes file plus symbol-snippet SHA-256 evidence with zero subprocesses.
- **Deferred MCP schemas, `ts_stub`, and fail-closed gating**: [`createMcpTools`](src/mcp/mcp-tools.ts) keeps Token-0 declarations fixed to `SearchMcpTools` and `CallMcpTool`, defers bulky schemas above `MCP_DEFERRED_TOOL_COUNT_THRESHOLD` / `MCP_DEFERRED_SCHEMA_BYTES_THRESHOLD`, renders standalone `ts_stub` declarations in [`stub-renderer.ts`](src/mcp/stub-renderer.ts), and caps/redacts outbound results via `presentMcpCallOutput` (`MAX_MCP_INLINE_BYTES`). [`createMcpAnnotationPredicate`](src/mcp/annotation-gate.ts) fails closed when annotations are absent (`readOnlyHint: false`, `destructiveHint: true`).
- **Prefix-preserving active-tool control**: [`ActiveToolController`](src/tools/active-tools.ts) narrows executable tools and MCP phase gates mid-session while keeping Token-0 `tools` and `systemPrompt` byte-identical unless `rebuildPrefix: true`, `cacheRetention === 'none'`, or previously unseen tools are added.
- **Workspace sources and isolated YAML dependency**: [`prepareWorkspaceSources`](src/workspace/sources.ts) captures workspace guidance (tracking the 32 KiB recommended cap) and skill snapshots once; [`checkYamlSyntax`](src/tools/yaml-syntax-check.ts) encapsulates `yaml`'s `parseAllDocuments` so hosts can plug YAML checking into write/edit hooks without adding `yaml` to `@mico/coding-agent`.

## Verification

Run `pnpm --filter @mico/plugin-knowledge test` and `pnpm --filter @mico/plugin-knowledge typecheck`.
