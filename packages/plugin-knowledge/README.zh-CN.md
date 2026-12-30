# @mico/plugin-knowledge

[English](README.md) · [ADR-010](../../docs/adr/010-minimal-agent-kernel-and-plugins.zh-CN.md) · [工具、技能与 MCP](../../docs/architecture/tools-skills-mcp.zh-CN.md) · [上下文与记忆](../../docs/architecture/context-and-memory.zh-CN.md)

这个插件物理持有 Mico 的渐进式知识与检索能力：技能发现、静态检查与信任分级，双时态记忆 Schema 与工具，带独立 `ts_stub` 渲染器及默认拒绝注解门控的 MCP 发现/调用工具，提示词策略片段，工作区来源采集，缓存安全的活跃工具控制，以及 YAML 语法校验。它在 `zod` 之外独占 `yaml` 运行时依赖（避免将其引入内核），并严格仅依赖 [`@mico/coding-agent`](../coding-agent/README.zh-CN.md)、[`@mico/agent-core`](../agent-core/README.zh-CN.md)、[`@mico/ai-providers`](../ai-providers/README.zh-CN.md) 与 [`@mico/protocol`](../protocol/README.zh-CN.md)，不存在任何跨插件导入或 `@mico/agent-runtime` 导入。

## 入口选型

| [公开导出](src/index.ts) | 用途 | 职责 |
| --- | --- | --- |
| [`createKnowledgePlugin`](src/plugin.ts) | 面向 `createSession` 的可组合知识插件 | 注册技能、MCP 与记忆工具，注入 L0 技能/MCP 提示词地图，并在 `onBeforeToolCall` 中执行可选的默认拒绝 MCP 注解门控。 |
| [`createSkillSnapshot`](src/skills/snapshot.ts)、[`buildL0SkillDomainMap`](src/skills/snapshot.ts)、[`parseSkillDocument`](src/skills/document.ts)、[`lintSkillDocument`](src/skills/lint.ts)、[`gradeSkillTrust`](src/skills/trust.ts)、[`SKILL_ROOTS`](src/skills/snapshot.ts) | 技能发现、缓存、静态检查与信任分级（`skills/*`） | 发现工作区与用户技能目录，执行路径边界与字节上限校验、基于 stat 身份的解析缓存、冲突检查与信任评估。 |
| [`MemoryToolRememberInputSchema`](src/memory/schema.ts)、[`captureMemoryReference`](src/memory/reference.ts)、[`createMemoryTools`](src/tools/memory-tools.ts) | 双时态记忆契约与工具（`memory/*`） | 定义记忆 Zod 契约、回合/尝试级记忆绑定，以及带符号锚定证据哈希的 `SearchMemory`、`RememberMemory`、`ForgetMemory`。 |
| [`createMcpTools`](src/mcp/mcp-tools.ts)、[`renderMcpStubDeclarations`](src/mcp/stub-renderer.ts)、[`createMcpAnnotationPredicate`](src/mcp/annotation-gate.ts)、[`applyJsonFieldProjection`](src/mcp/projection.ts)、[`presentMcpCallOutput`](src/mcp/mcp-tools.ts) | 渐进式 MCP 发现、`ts_stub` 渲染与门控（`mcp/*`） | 提供支持延迟 Schema 展开的 `SearchMcpTools` 与 `CallMcpTool`、独立 TypeScript 桩代码输出、出站脱敏/字段投影防火墙与注解门控。 |
| [`createSearchSkillsTool`](src/tools/skill-tools.ts)、[`createLoadSkillTool`](src/tools/skill-tools.ts)、[`createReadSkillResourceTool`](src/tools/skill-tools.ts)、[`createSaveSkillTool`](src/tools/save-skill.ts) | 技能检索与手动沉淀 | 实现 `SearchSkills`、`LoadSkill`、`ReadSkillResource` 与仅限手动触发的 `SaveSkill`（写入 `.agents/skills/learned-<name>/SKILL.md`）。 |
| [`agent-instructions.ts`](src/prompt/agent-instructions.ts) 与 [`prepareWorkspaceSources`](src/workspace/sources.ts) | 提示词策略区块与工作区来源采集 | 导出可复用策略常量（`WORKING_METHOD_POLICY`、`SKILLS_POLICY`、`MCP_POLICY`、`MEMORY_POLICY`、`buildCodeModePolicy`、`skillDiscovery`、`formatMcpServerMapContext`）与一次性工作区发现。 |
| [`ActiveToolController`](src/tools/active-tools.ts) 与 [`checkYamlSyntax`](src/tools/yaml-syntax-check.ts) | 缓存安全工具收窄与 YAML 校验 | 在不破坏 Token-0 前缀的前提下收窄活跃工具和 MCP 阶段门控；基于 `yaml` 校验单文档与多文档 YAML 语法。 |

## 与 `createSession` 组合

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

`KnowledgePluginOptions` 接受 `cwd`、`userHome`、`skills`（`SkillSnapshot | boolean`）、`skillPreferences`、`authorizedSkillIds`、`mcp`（`readonly McpTool[] | McpToolSource`）、`mcpAnnotationGate` 与 `memory`（`MemoryContext`）。

## 边界与不变量

- **技能路径边界与仅手动写入**：[`files.ts`](src/skills/files.ts) 强制校验根目录包含关系（`assertContained`）与体积上限（`MAX_SKILL_DOCUMENT_BYTES`、`MAX_SKILL_RESOURCE_BYTES`），[`cache.ts`](src/skills/cache.ts)、[`lint.ts`](src/skills/lint.ts) 与 [`trust.ts`](src/skills/trust.ts) 负责缓存复用、冲突检测与信任分级。[`createSaveSkillTool`](src/tools/save-skill.ts) 始终写入 `disable-model-invocation: true` 且拒绝覆盖已有技能。
- **防伪造记忆工具边界**：[`createMemoryTools`](src/tools/memory-tools.ts) 通过 [`MemoryToolRememberInputSchema`](src/memory/schema.ts) 校验模型入参，阻止伪造 `provenance` 或 `taintLevel`，并在零子进程开销下计算整文件与符号片段 SHA-256 证据。
- **延迟 MCP Schema、`ts_stub` 与默认拒绝门控**：[`createMcpTools`](src/mcp/mcp-tools.ts) 将 Token-0 工具声明固定为 `SearchMcpTools` 与 `CallMcpTool`，在超出 `MCP_DEFERRED_TOOL_COUNT_THRESHOLD` / `MCP_DEFERRED_SCHEMA_BYTES_THRESHOLD` 时延迟展开庞大 Schema，通过 [`stub-renderer.ts`](src/mcp/stub-renderer.ts) 渲染独立 `ts_stub` 声明，并用 `presentMcpCallOutput` 限制与脱敏出站内容（`MAX_MCP_INLINE_BYTES`）。[`createMcpAnnotationPredicate`](src/mcp/annotation-gate.ts) 在缺失注解时默认保守拦截（`readOnlyHint: false`、`destructiveHint: true`）。
- **保持前缀稳定的活跃工具控制**：[`ActiveToolController`](src/tools/active-tools.ts) 在会话中途收窄可执行工具并施加 MCP 阶段门控，同时保持 Token-0 的 `tools` 与 `systemPrompt` 字节不变，除非显式设置 `rebuildPrefix: true`、`cacheRetention === 'none'` 或引入先前未声明的新工具。
- **工作区来源与 YAML 依赖隔离**：[`prepareWorkspaceSources`](src/workspace/sources.ts) 一次性捕获根指导文档（跟踪 32 KiB 推荐阈值）与技能快照；[`checkYamlSyntax`](src/tools/yaml-syntax-check.ts) 封装 `yaml` 的 `parseAllDocuments`，供宿主接入写/改语法检查而不将 `yaml` 泄漏到 `@mico/coding-agent`。

## 验证

运行 `pnpm --filter @mico/plugin-knowledge test` 与 `pnpm --filter @mico/plugin-knowledge typecheck`。
