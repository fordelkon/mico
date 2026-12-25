# @mico/coding-agent

[English](README.md) · [分层架构](../../docs/architecture/layered-harness.zh-CN.md) · [会话运行时](../../docs/architecture/session-runtime.zh-CN.md) · [评测与验证](../../docs/architecture/evaluation-and-verification.zh-CN.md)

基于 [agent-core](../agent-core/README.zh-CN.md) 与 [ai-providers](../ai-providers/README.zh-CN.md) 的 Node 编程代理 Harness。渲染/预加载进程只能导入 `@mico/coding-agent/contracts`。图解：[执行](../../docs/diagrams/mico-coding-agent.zh-CN.html)、[工具恢复](../../docs/diagrams/mico-tool-execution.zh-CN.html)、[上下文与记忆](../../docs/architecture/context-and-memory.zh-CN.md)、[工具、技能与 MCP](../../docs/architecture/tools-skills-mcp.zh-CN.md)。

## 入口选型

| 层级 | 导出 | 宿主获得的能力 |
| --- | --- | --- |
| L2 | `createMinimalHarness` | 内存 `SessionTree`，不自动从磁盘发现项目指导或技能。 |
| L3 | `createWorkspaceHarness` | 发现项目指导与技能，支持分支、影子 Git/内存回退与压缩。传入 `sessionFile` 或 `jsonlStore` 持久化到 JSONL。 |
| L4 | `CodingAgent` | 跨会话协调，由宿主提供 MVCC SQLite 存储、模型、记忆、MCP 与审批。 |
| L5 | `createTestHarness` | 临时工作区、脚本化 `createFauxChatProvider`、事件、工具轨迹与用量。 |

**L2/L3 默认 `toolProfile: 'minimal'`、`promptPreset: 'minimal'`、`approval: 'auto-approve'`**（`Read`、`Write`、`Edit`、`Bash`）。内置技能、记忆与折叠工具需 `full`。

```ts
import { createWorkspaceHarness } from '@mico/coding-agent'

const session = await createWorkspaceHarness({
  provider, cwd, toolProfile: 'read-only', approval: 'deny-all'
})
try {
  await session.prompt('Locate the CI configuration and cite the relevant lines.')
} finally {
  await session.dispose()
}
```

`deny-all` 拒绝审批回调（普通读取仍可执行）。`branch()`、`checkpointWorkspace()` 与 `rewindWorkspace()` 须在空闲时调用。

## Harness、工具与扩展契约

- [控制器](src/harness/controller.ts)将 `AgentHistoryPort` 接入 `createAgentController`。[配置](src/tools/workspace-tools.ts)含 `read-only`、`minimal`、`standard`（+ `Glob`/`Grep`）、`full`。`includeTools` 先筛内置再合并自定义，最后执行 `excludeTools`。[`setActiveTools()`](src/harness/active-tools.ts)禁用执行同时保留缓存声明，除非 `rebuildPrefix: true` 或新增未知工具。
- 文件、快照与技能/MCP 元数据不得写入系统提示词（使用 `buildAttributedContextMessages`）。[注册表](src/tools/registry.ts)校验改写输入、执行[路径策略](src/tools/path-policy.ts)、审批后复检并串行化同路径写入。`onToolCall` 报错/超时失败关闭；`acceptEdits` 对受保护路径仍需审批。`Bash` 过滤环境变量、支持可选 OS 沙箱，超限时通过 512 KiB 溢写前 CAS 采集保留去 ANSI 完整输出。
- [`Read`](src/tools/filesystem/read-tool.ts) 守卫 8 类锁文件（`limit <= 200` 或 `Grep`），并对 **29 种扩展名**（[`symbol-outline.ts`](src/workspace/symbol-outline.ts)）的未限定大文件读取输出 JumpTable 提纲。[`DelegateResearch`](src/tools/delegate-research-tool.ts) 强制 Premise-Guard（`[checked:]`/`[memory:]`/`[hypothesis]`、`Premise Verdicts:`）与 KV-Cache `fork` 模式，执行层只读。
- `defineExtension` 钩子覆盖回合、步骤、上下文、工具与压缩。[`createFrontierHarnessExtensions()`](src/extensions/builtin/frontier.ts) 需显式启用（桌面启动默认不安装）。

## 持久化宿主（`CodingAgent`）不变量与陷阱

[桌面启动](../../src/main/main.ts)将 MVCC SQLite（`sessions.db`、`memory.db`、`catalog.db`）接入 [SessionHost](../../src/main/ai/session/session-host.ts)。L4 默认：`promptPreset: 'standard'`、`toolProfile: 'full'`、`cacheRetention: 'short'`、`collectPerformanceMetrics: true`。关闭：`beginShutdown()` → 保存草稿 → `drain()` → 关闭存储。

- 派发前记意图，副作用前记启动，发布前记结算。中断的 `started` 记录转入 `unknown_pending_reconcile`，在 `reconcileToolExecution` 对账前阻止重试与压缩。重试 `steerTurn` 时复用客户端 ID；`applied` 仅确认进入已准备输入。
- [回合上下文](src/runtime/turn/context.ts)在历史前锚定 Ring-1 静态前缀（根目录指导 + 32 KiB 诊断、L0 `mcpServerMap`、L0 `SkillCatalog`），隔离 `<session-constraints>`，在安全槽位锁存子目录 `AGENTS.md`/`DESIGN.md`，并将瞬态故障留在 Ring-1 之外。将 `turnContextEnd` 设在重放工具与纠正之前。
- 技能采用 stat-gate 缓存、[`skills/lint`](src/skills/lint.ts)（6 规则 + 0.45 冲突）、[`skills/trust`](src/skills/trust.ts)（`SAFE`/`CAUTION`/`UNSAFE`/`REJECT`；`REJECT` 自动禁用模型调用）及 [`hybrid-bm25`](src/search/hybrid-bm25.ts)（`SearchSkills` 分面、`LoadSkill` 适用性闸门）。[`SaveSkill`](src/tools/save-skill.ts) 执行 4 闸门，独占创建仅手动调用的 `.agents/skills/learned-<name>/SKILL.md`。
- 记忆使用双时态 MVCC `memory.db`（每作用域 10,000 条）、4 槽位 TypeRetrieve + `taskPhase` + `hybrid-bm25`、6 状态证据核验、`Read`/`Edit` 时的 `forFilePath` 提示、污点加固及 PlanFence v2（`#symbol` + `memoryDependencies`）。记忆修改与 `SaveSkill` 始终需要审批。

## 在输入压力下核查证据

L4 按[模型设置](../../README.zh-CN.md#模型设置)窗口（48k 回退）+ EMA 校准（`[0.6, 1.8]`）算预算；`applicationInputBudgetTokens: false` 关闭输入限制但保留工具/摘要上限。回合期间 [`provider-input.ts`](src/context/provider-input.ts) 运行 4 阶段：（1）入队上限 + [`smart-crusher`](src/context/smart-crusher.ts) 与 [`log-crusher`](src/context/log-crusher.ts) + 去重/空闲清扫，（2）锯齿降压（75%/85%），（3）零 LLM `snipSupersededExplorations` + `archiveWrites`，（4）[`FoldContext`](src/tools/fold-context-tool.ts)。

压缩（[`summarizer.ts`](src/context/compaction/summarizer.ts)）运行 5 类 TypeCompact 分诊、缓存重建 ROI 闸门、3 次失败熔断、`validateCompactionSummary` 虚假通过清洗、`session_constraints` 合并及 `<eviction-landmarks>`（<= 16 句柄）。桌面端以持久化 SQLite CAS + FTS5（`ObservationBackingStore`）支撑 `TurnObservations`；[`ReadToolResult`](src/tools/read-tool-result.ts) 支持 4 模式（`query`、`regex`、`lineStart`/`lineEnd`、UTF-16 分页），覆盖本地工具、512 KiB `Bash` 溢写前采集、归档编辑与溢写 MCP 输出。

## 接入 MCP 工具

`McpToolSource.snapshot()` 离线读取缓存元数据（64 服务器 / 2,048 工具 / 16 MiB + `catalog.db` FTS5）。[`SearchMcpTools`](../../docs/architecture/session-runtime.zh-CN.md#mcp) 结合 Hybrid BM25 与分面，超过 16 工具或 12 KiB 延迟 schema。`CallMcpTool`（16 KiB 参数）须逐次审批（+ Lethal Trifecta 守卫），非破坏性工具走 60 秒热 TTL 快路径，破坏性/冷/脏/过期调用强制实时复验，并经 Presenter 防火墙（脱敏 → `extract` → 12 KiB 内联 → CAS 溢写）过滤。

## 契约与验证

无界面运行时可通过 `validateResponse(text)` 配置受信任的同步格式校验。最终答复未通过时，执行器最多使用一个剩余步骤请求纯文本纠正。即使模型忽略工具限制，调用也不会派发。耗尽预算或纠正后仍不合格时，提示请求失败。两次尝试都计入用量，并保留在事件和历史中。调用方应确认未取消后再使用返回的文本。默认不启用校验。隐藏评分规则应独立于该回调。

运行 `pnpm --filter @mico/coding-agent` 配合 `test`、`typecheck` 或 `test:coverage`。零成本确定性评测可通过 `pnpm eval --suite subsystem-offline`、`harness-lint` 与 `negative-control`（26 个场景）执行；`context-live` 与无参 `pnpm eval` 会访问计费模型服务。五层评测体系与 `scripts/eval/meta-gate.mjs` 详见[评测与验证](../../docs/architecture/evaluation-and-verification.zh-CN.md)。
