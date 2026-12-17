# @mico/coding-agent

[English](README.md) · [架构与使用示例](../../docs/harness-architecture.zh-CN.md) · [执行指南](../../docs/agent-harness.zh-CN.md) · [评测与实证](../../docs/harness-evaluation.zh-CN.md)

基于 [`@mico/agent-core`](../agent-core/README.zh-CN.md) 与 [`@mico/ai-providers`](../ai-providers/README.zh-CN.md) 构建的渐进式 Node 编程代理 Harness。完整示例与层次边界见 [harness-architecture.zh-CN.md](../../docs/harness-architecture.zh-CN.md)，实测基线与已否决方案见 [harness-evaluation.zh-CN.md](../../docs/harness-evaluation.zh-CN.md)。

## 入口选型

| 导出 | 层级 | 职责 |
| --- | --- | --- |
| `createMinimalHarness` | L2 | 4 工具极简循环（`Read`、`Write`、`Edit`、`Bash`）、精简提示词、内存 `SessionTree`、零磁盘自动发现 |
| `createWorkspaceHarness` | L3 | 持久化 `SessionTree` / `JsonlSessionStore`、`defineExtension`、`branch()`、`label()`、`checkpointWorkspace()` / `rewindWorkspace()`、`AGENTS.md`/技能发现、安全切点 `compact()` 与步间 `autoCompaction` |
| `CodingAgent` | L4 | 面向 `SessionStore`（`InMemorySessionStore` 或桌面 SQLite）的持久化多会话宿主：审批、记忆、steering、研究子代理、MCP、优雅关闭 |
| `createTestHarness` | L5 | 隔离临时工作区 + `createFauxChatProvider`，用于零外网契约单元测试的事件/轨迹/缓存采集 |

## Harness、工具与扩展契约

- **L2/L3 组合与信任边界**：`createMinimalHarness` 与 `createWorkspaceHarness` 通过 `AgentHistoryPort` 直接复用 L1 `createAgentController`，经 `toolProfile`（`'minimal' | 'read-only' | 'standard' | 'full'`）/`setActiveTools()`/可插拔 `WorkspaceOperations` 配置工具，由 `buildSystemPrompt` 拼装系统规则。**信任门禁**：不可信的仓库 `AGENTS.md`、工作区快照与技能摘要必须经 `buildAttributedContextMessages` 以 `role: 'user'` 注入，绝不进入系统角色。
- **工具与写操作安全**：`withFileMutationQueue` 串行化同规范路径修改；`Edit` 支持原子 `additional_edits`、失配行号片段与写后语法校验（`.json`/`.js`/`.mjs`/`.cjs`）；`Bash` 采用尾部优先（25/75）截断、ANSI 清理、独立 Unix 进程组终止、`classifyBashCommandIntent` 风险提示及可选 macOS Seatbelt 写隔离；`Grep` 施加 `--max-columns 500`。受保护路径（`AGENTS.md`、`.husky`、`.github`、`.cursor`、`.npmrc`、`.envrc`、技能目录，含 NFKC 归一化）在 `acceptEdits` 模式下仍须审批，审批后经 `target.revalidate()` 防护 TOCTOU。
- **扩展系统（`ExtensionRunner`）**：9 个钩子（`onBeforeTurn`、`onAfterTurn`、支持单步 `thinkingEffort` 覆盖的 `onBeforeModelStep`、`onAfterModelStep`、`onTransformContext`、`onToolCall`、`onToolResult`、`onBeforeCompact`、`onAfterCompact`）经 `toToolInterceptors()` 接入 `ToolRegistry`。**Fail-closed 门禁**：`onToolCall` 抛错或超时直接阻断执行；扩展只可收紧（`block`、`ask`、`modify`），绝不能绕过权限模式、`rememberDenials` 或桌面审批。
- **前沿中间件与配对 A/B 评测**：`createFrontierHarnessExtensions()` 组合 `LocalContextSnapshot`（BFS + 导出大纲）、`EditFeedbackAndBreaker`、`VerificationGate`（Edit-Voids-Verdicts + 管道退出码守卫 + 停滞/震荡/只读空转检测 + `verifyCitations` + `TimeBudget`）、可选 `createReasoningSandwichExtension` 与 Diff 优先 L3 `SpecCritic`。`@mico/coding-agent/eval`（`pnpm eval`）提供负对照、`paired-ab`、`long-horizon-cache` 与 5 轮 `compaction-cliff` 评测（含提交卫生、`luckyPass`、故障对扣留、Step-2+ PCHR 与 `pass@k`/`pass^k`，见 [harness-evaluation.zh-CN.md](../../docs/harness-evaluation.zh-CN.md#配对-ab-harness-评测)）。
- **压缩共享**：L3 与 L4 `SessionCompactor` 共用 `generateCompactionSummary`（`src/context/compaction-summarizer.ts`），支持热缓存前缀复用（`toolChoice: 'none'` + 有界 `thinkingEffort`，冷 JSONL 回退）、纯用户 `<pinned-constraints>`、`findSafeCutPoint` 及累积 `<read-files>` / `<modified-files>`。`TurnObservations.latchBudget` 保持收缩预览单调不回涨；`RecordTaskProgress` 为 PlanFence 过期检测记录 SHA-256 `dependencies`。

## 持久化宿主（`CodingAgent`）不变量与陷阱

- **必填依赖**：`runtime`（`SessionStore`）、`models`（`SessionModels`）与 `requestApproval`（按 owner/session/request 隔离并响应取消）。跨回合保持同一 `CodingAgent` 实例，确保 `abortTurn`、`steerTurn` 与 `compact` 命中活动任务。
- **默认策略与关闭顺序**：`turn-context.ts` 默认 `cacheRetention = 'short'`（显式传 `'none'` 关闭）并设置 `collectPerformanceMetrics = true`。**关闭顺序**：`beginShutdown()` → 保存草稿 → `drain()` → 关闭存储。
- **预算与记忆**：`applicationInputBudgetTokens` 默认 `48,000`；设为 `false` 仅停用准入/步骤预算，工具历史配额、去重与 `maxSummaryChars`（`20,000`）仍生效。`memories.openContext({ projectId })` 须严格绑定注册 `projectId` 或用户作用域、校验最新 revision、双权限模式均需审批，且仅在落盘后返回回执。
- **Steering 与交接**：`steerTurn` 重试须复用客户端 `id`；`applied` 仅表示写入准备好的请求输入（不代表送达或遵守）；未应用的 steering/follow-up 不进入重放。**陷阱**：省略 `TurnRunHandle.turnContextEnd` 会把新工作区上下文放在重放步骤之后。较晚的已应用纠偏会使更早的 `checkpointTaskProgress` 退役。

## 在输入压力下核查证据

`SearchSkills` 与 `LoadSkill` 避免将技能正文塞入初始提示词。`ReadToolResult` 按 UTF-16 `offset`/`find` 分页读取历史工具输出，不重新执行工具、也不反映之后磁盘变化（源记录离开重放窗口后句柄失效）。上下文指标上报 `shortenedToolResults` 与 `archivedToolInputs`。

## 接入 MCP 工具

注册项目会话通过 `mcp`（`McpToolSource`）接入 MCP。`snapshot()` 仅读取缓存元数据，回合准备期间绝不启动服务器。`SearchMcpTools` 限制 32 KiB 分页。`CallMcpTool` 限制参数 16 KiB 且在**两种权限模式下均须逐次单独审批**。宿主 `call(args, signal)` 必须复核工具仍启用且匹配已批准服务器身份与 Schema。服务器输出视为不可信数据（32 KiB JSON 封包）；重试前须核查外部部分副作用。

## 契约与验证

`@mico/coding-agent` 面向 Node；renderer 与 preload 严禁导入主入口，仅可使用环境无关的 `@mico/coding-agent/contracts`。验证命令：`pnpm --filter @mico/coding-agent test`、`pnpm --filter @mico/coding-agent typecheck`、`pnpm --filter @mico/coding-agent test:coverage`。
