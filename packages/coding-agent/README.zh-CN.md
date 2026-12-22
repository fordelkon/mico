# @mico/coding-agent

[English](README.md) · [架构与使用示例](../../docs/harness-architecture.zh-CN.md) · [执行指南](../../docs/agent-harness.zh-CN.md) · [评测与实证](../../docs/harness-evaluation.zh-CN.md)

基于 [`@mico/agent-core`](../agent-core/README.zh-CN.md) 与 [`@mico/ai-providers`](../ai-providers/README.zh-CN.md) 构建的渐进式 Node 编程代理 Harness。

## 入口选型

| 导出 | 层级 | 职责 |
| --- | --- | --- |
| `createMinimalHarness` | L2 | 4 工具极简循环（`Read`、`Write`、`Edit`、`Bash`）、精简提示词、内存 `SessionTree`、零磁盘自动发现 |
| `createWorkspaceHarness` | L3 | 持久化 `SessionTree` / `JsonlSessionStore`、`defineExtension`、LCA `branch()`/`branchWithSummary()`、`label()`、shadow-git `WorkspaceRewind`（`checkpointWorkspace()`/`rewindWorkspace()`）、`AGENTS.md`/技能发现、安全切点 `compact()` 与步间 `autoCompaction` |
| `CodingAgent` | L4 | 面向 `SessionStore`（`InMemorySessionStore` 或桌面 SQLite）的持久化多会话宿主：审批、记忆、steering、研究子代理、MCP、优雅关闭 |
| `createTestHarness` | L5 | 隔离临时工作区 + `createFauxChatProvider`，用于零外网契约单元测试的事件/轨迹/缓存采集 |

## Harness、工具与扩展契约

- **L2/L3 组合与信任边界**：`createMinimalHarness` 与 `createWorkspaceHarness` 通过 `AgentHistoryPort` 直接复用 L1 `createAgentController`，经 `toolProfile`（`'minimal' | 'read-only' | 'standard' | 'full'`）、缓存安全的 `setActiveTools()`（软门控停用工具而不改动 Token-0 Schema，除非显式传 `rebuildPrefix: true`）与可插拔 `WorkspaceOperations` 配置工具，由 `buildSystemPrompt` 拼装系统规则。**信任门禁**：不可信 `AGENTS.md`、工作区快照与技能摘要必须经 `buildAttributedContextMessages` 以 `role: 'user'` 注入。
- **工具与写操作安全**：`Read` 在未传窄窗口 `limit <= 200` 时硬拒巨型锁文件，并对无 `offset`/`limit` 的大型源码文件（`> 24 KiB` 或 `> 500` 行）自动返回前 40 行依赖头与带行号符号 JumpTable（与工作区快照共用 `workspace/symbol-outline.ts`）。规范化 `withFileMutationQueue`（符号链接/大小写归一）串行化同路径写操作；`Edit`/`Write` 支持原子 `additional_edits`、失配行号片段与写后语法校验（`.json`/`.js`/`.mjs`/`.cjs` 及 Node 22 `.ts`/`.mts`/`.cts`）。`Bash` 使用 `scrubbedParentEnv`、尾部优先（25/75）截断、ANSI 清理、独立进程组终止、退出后管道空闲宽限、跨平台 Seatbelt/`bwrap`/`auto` 沙箱（分离运行器失败与权限拒绝），以及加固版 `classifyBashCommandIntent` 与可选 `autoAllowSafeCommands`/`blockDangerousCommands`/`protectSensitiveReads`；`Grep` 施加 `--max-columns 500`。扩展后的受保护路径（构建/CI/钩子/shell 配置如 `package.json`、`Makefile`、`pyproject.toml`、`Cargo.toml`、`.git`、`.husky`、`.github`、`.cursor`、`.npmrc`、`.env*`、`AGENTS.md`、`DESIGN.md` 与技能目录，含 NFKC/ADS 归一化）在 `acceptEdits` 下仍须审批，审批后经 `target.revalidate()` 防护 TOCTOU。
- **扩展系统（`ExtensionRunner`）**：9 个钩子（`onBeforeTurn`、`onAfterTurn`、支持单步 `thinkingEffort` 覆盖的 `onBeforeModelStep`、`onAfterModelStep`、`onTransformContext`、`onToolCall`、`onToolResult`、`onBeforeCompact`、`onAfterCompact`）经 `toToolInterceptors()` 接入。**Fail-closed**：`onToolCall` 抛错或超时直接阻断执行；扩展只可收紧（`block`、`ask`、`modify`），绝不能绕过权限、`rememberDenials` 或桌面审批。
- **前沿中间件与 23 场景评测**：`createFrontierHarnessExtensions()` 组合 `LocalContextSnapshot`（BFS + 导出大纲）、`EditFeedbackAndBreaker`、`VerificationGate`（Edit-Voids-Verdicts 含直跑 `node *.test.*` 验证 + 统一 `hasMaskedExitCode` + 基于编辑前基线的新增行增量反作弊扫描与 `@shadcn/lint` 自愈 JSON / `maxAntiCheatBlocks = 2` + 停滞/震荡/只读空转检测 + `BriefCheck` 变动行区间 `verifyCitations` + `TimeBudget`）、预算缓存安全的 `createReasoningSandwichExtension` 与 Diff 优先 L3 `SpecCritic`。`@mico/coding-agent/eval`（`pnpm eval`）运行 23 个场景（`paired-ab`、`long-horizon-cache`、`compaction-cliff`、`multi-turn-cache`、`security-injection`、`context-engineering`），覆盖轨迹断言（`maxReadCalls`、`perTurnForbiddenTools`）、提交卫生、`luckyPass`、故障对扣留、Step-2+ PCHR、压缩路标统计与 `pass@k`/`pass^k`（[harness-evaluation.zh-CN.md](../../docs/harness-evaluation.zh-CN.md#配对-ab-harness-评测)）。
- **压缩、上下文塑形与交接**：L3 与 L4 `SessionCompactor` 共用 `generateCompactionSummary`，支持解锁至 128K 默认值或模型窗口减预留的热缓存前缀复用（`toolChoice: 'none'` + 有界 `thinkingEffort`，冷 32K JSONL 回退）、`reclaimedObservationTokens` 水位修正、协议感知缓存重写 ROI 门禁、3 次连续失败熔断器，按优先级保留校验来源的 `<pinned-constraints>`、`<read-files>`/`<modified-files>`、`<verified-dead-ends>` 与 Scroll `<eviction-landmarks>`，以及 `findSafeCutPoint`。会话级 `TurnObservations` 支持 2 轮热窗口观测保护、通过 `crushStructuredJsonObservation` 做保结构合法 JSON 瘦身、按 `${toolCallId}:${contentHash}` 单调锁存收缩预览，并在压缩时通过 `pruneRetaining` 保留最多 16 个关键路标句柄；子目录 `AGENTS.md`/`DESIGN.md` 按触碰路径在尾部去重懒注入，高水位步附加瞬态尾行 `[Runtime meter: ...]`。`DelegateResearch` 支持 `'isolated'` 与热缓存继承 `'fork'` 双模式。`RecordTaskProgress` 记录 SHA-256 `dependencies`，`ReadTaskProgress` 执行异步 PlanFence 时效校验。

## 持久化宿主（`CodingAgent`）不变量与陷阱

- **必填依赖**：`runtime`（`SessionStore`）、`models`（`SessionModels`）与 `requestApproval`（按 owner/session/request 隔离并响应取消）。跨回合保持同一 `CodingAgent` 实例，确保 `abortTurn`、`steerTurn` 与 `compact` 命中活动任务。
- **默认策略、Ring-1 前缀与关闭**：`context.ts` 默认 `cacheRetention = 'short'`（传 `'none'` 关闭）并设置 `collectPerformanceMetrics = true`，跨回合将 Ring-1 静态前缀（`AGENTS.md`、`SkillCatalog`、MCP 提示）固定在 `System` 之后、`User1` 之前并配合会话级 `TurnObservations`。**关闭顺序**：`beginShutdown()` → 保存草稿 → `drain()` → 关闭存储。
- **预算与记忆**：`applicationInputBudgetTokens` 默认 `48,000`（设为 `false` 仅停用准入/步骤预算，工具历史配额、去重与 `maxSummaryChars` `20,000` 仍生效）。`memories.openContext({ projectId })` 绑定注册 `projectId`/用户作用域、拦截投毒写入、校验 revision 与可选 `evidencePaths` 过期状态、双权限模式均需审批，且仅在落盘后返回回执。
- **Steering 与交接**：`steerTurn` 重试须复用客户端 `id`；`applied` 仅表示写入准备好的请求输入；未应用的 steering/follow-up 不进入重放。**陷阱**：省略 `TurnRunHandle.turnContextEnd` 会把单回合动态引用（`MemoryRef`/交接提示）放在重放步骤之后。较晚的已应用纠偏会使更早的 `checkpointTaskProgress` 退役。

## 在输入压力下核查证据

`SearchSkills` 与 `LoadSkill` 避免将技能正文塞入初始提示词。`ReadToolResult` 按 UTF-16 `offset`/`find` 分页读取历史工具输出，不重新执行工具、也不反映之后磁盘变化（源记录离开重放窗口后句柄失效，压缩时经 `<eviction-landmarks>` 保留的至多 16 个关键句柄除外）。上下文指标上报 7 分桶 `breakdown`、可选 `cacheHitRate`、`guidanceDiagnostics`（`AGENTS.md > 32 KiB`）、`shortenedToolResults` 与 `archivedToolInputs`。

## 接入 MCP 工具

注册项目会话通过 `mcp`（`McpToolSource`）接入 MCP。`snapshot()` 仅读取缓存元数据，回合准备期间绝不启动服务器。Token-0 始终固定仅声明 `SearchMcpTools` 与 `CallMcpTool`；当工具总数超 16 个或 Schema 总量超 12 KiB 时，`SearchMcpTools` 宽泛浏览自动延迟展开完整 `inputSchema`（单工具精确命中或 `includeSchema: true` 时按需展开），分页上限 32 KiB。`CallMcpTool` 限制参数 16 KiB 且在**两种权限模式下均须逐次单独审批**，出站文本经 Presenter 防火墙（`presentMcpCallOutput`：剥离 JSON 冗余空字段、脱敏常见密钥/PEM/Bearer、内联上限硬控 `<= 12 KiB` 于 32 KiB JSON 封包内）。宿主 `call(args, signal)` 必须复核工具仍启用且匹配已批准服务器身份与 Schema。服务器输出视为不可信数据；重试前须核查外部部分副作用。

## 契约与验证

`@mico/coding-agent` 面向 Node；renderer 与 preload 严禁导入主入口，仅可使用环境无关的 `@mico/coding-agent/contracts`。验证命令：`pnpm --filter @mico/coding-agent test`、`pnpm --filter @mico/coding-agent typecheck`、`pnpm --filter @mico/coding-agent test:coverage`。
