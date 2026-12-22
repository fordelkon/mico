# 渐进式 Coding Agent Harness 架构设计

[English](harness-architecture.md) · [交互式架构浏览器](diagrams/harness-explorer.html) · [执行指南](agent-harness.zh-CN.md) · [设计原则](design.md) · [评估与验证](harness-evaluation.zh-CN.md)

Mico 的无头 Harness 和 Electron 桌面端共用一套模型循环。模型协议由 `@mico/ai-providers` 处理，`@mico/agent-core` 决定何时请求模型、分发工具和结束循环，`@mico/coding-agent` 组合工作区、审批、扩展和会话。桌面宿主通过 `SessionStore` 接入 SQLite。

本架构吸收了 [Pi（`@earendil-works/pi-*`）](https://pi.dev) v1.10.0 与前沿 Harness Engineering 的基础实践——极简工具基底、跨 Provider 消息重放规整、Prompt Caching、截断调用防护、可插拔工具操作层、只追加树状会话、切点压缩与文件操作追踪、类型化扩展钩子以及确定性 Faux Provider 测试——同时完整保留 Mico 的零第三方 SDK HTTP 适配器、fail-closed 工具审批策略和 SQLite 桌面持久化保证。

从[系统总览](diagrams/mico-architecture.html)（[SVG](diagrams/mico-architecture.svg)）进入 [Coding Agent 模块图](diagrams/mico-coding-agent.html)（[SVG](diagrams/mico-coding-agent.svg)），可以对比两条执行路径。沿[回合工作流](diagrams/mico-runtime-workflow.html)（[SVG](diagrams/mico-runtime-workflow.svg)）查看持久化顺序。[双语架构浏览器](diagrams/harness-explorer.html)提供五张专题图，可沿依赖追踪到源码和测试。

## 按行为定位源码

| 要修改的行为 | 从这里开始 | 相关模块的分工 |
| --- | --- | --- |
| 跨模型重放与调用 ID | [Provider 工厂](../packages/ai-providers/src/create-provider.ts)、[重放规则](../packages/ai-providers/src/replay/) | [协议描述表](../packages/ai-providers/src/provider-registry.ts)选择 ID 规则，工厂在序列化前统一规整历史。[传输模块](../packages/ai-providers/src/transport/)处理 HTTP 错误和特性协商。 |
| 模型响应与工具结果 | [模型循环](../packages/agent-core/src/loop/model-loop.ts) | [流处理](../packages/agent-core/src/loop/assistant-stream.ts)汇集一条助手消息。接入日志时，循环先记录这一步，再[分发工具](../packages/agent-core/src/loop/tool-batch.ts)。工具逐个结算，结果按提交顺序重放。 |
| 无头入口与工作区分支 | [最小 Harness](../packages/coding-agent/src/harness/minimal.ts)、[工作区 Harness](../packages/coding-agent/src/harness/workspace.ts)、[测试 Harness](../packages/coding-agent/src/harness/test.ts) | 最小与工作区入口通过[无头控制器](../packages/coding-agent/src/harness/controller.ts)组合 L1。桌面端在 [runtime/turn](../packages/coding-agent/src/runtime/turn/) 独立处理准入和结算。 |
| 无头工具选择与压缩 | [可用工具](../packages/coding-agent/src/harness/active-tools.ts)、[工作区压缩](../packages/coding-agent/src/harness/compaction.ts) | 运行期间可缩小允许执行的工具集合，同时保留缓存前缀中的工具声明。压缩时沿用该前缀估算输入并生成摘要。 |
| 工具并发与审批 | [批次调度](../packages/coding-agent/src/tools/execution/batch.ts)、[拦截器](../packages/coding-agent/src/tools/execution/interceptors.ts) | 审查与执行使用同一份输入快照。钩子改写参数后重新判断并发安全性，只有相邻的安全调用可以并行。 |
| 中断后的结果重放 | [工具重放](../packages/coding-agent/src/session/tool-replay.ts) | [SQLite 工具日志](../src/main/ai/session/journal/tool-journal.ts)与[内存存储](../packages/coding-agent/src/session/memory-session-store.ts)各自查找启动和结算记录，共用同一规则区分未启动和结果未知的调用。 |
| 桌面请求与审批提示 | [聊天会话](../src/renderer/hooks/chat/use-chat-sessions.ts)、[预加载接口](../src/preload/desktop-api.ts)、[IPC 注册](../src/main/ipc/register.ts) | 预加载脚本将[通道清单](../src/shared/IpcChannel.ts)映射到 `window.api`。主进程核实调用方，再[校验请求参数和返回值](../src/main/ipc/define-channel.ts)。[ToolApprovals](../src/main/ai/session/approvals.ts)核对响应窗口，[PendingApprovalStore](../src/renderer/hooks/chat/pending-approvals.ts)跟踪界面上的待审批项。 |
| 模型设置与重试 | [Models](../src/main/ai/models/models.ts) | [服务商库](../src/main/ai/models/provider-library.ts)关联已启用的模型和服务商，查询全局模型时再关联已保存的选择。[实例缓存键](../src/main/ai/models/provider-cache.ts)包含凭据。重试配置摘要排除 `apiKey`，允许在端点不变时使用修正后的密钥。 |
| 项目说明与技能发现 | [工作区来源](../packages/coding-agent/src/workspace/sources.ts) | 显式传入的说明优先，空字符串也有效。技能有独立开关和目录。[工作区快照](../packages/coding-agent/src/workspace/snapshot.ts)负责恢复文件。 |
| 上下文预算 | [压缩切点与摘要](../packages/coding-agent/src/context/compaction/) | [桌面压缩器](../packages/coding-agent/src/runtime/compaction/compactor.ts)在提交前复核来源和模型。[自动压缩](../packages/coding-agent/src/runtime/compaction/automatic.ts)可在新回合开始前执行一次。 |
| 可选的模型行为 | [内置扩展](../packages/coding-agent/src/extensions/builtin/frontier.ts) | [扩展执行器](../packages/coding-agent/src/extensions/runner.ts)运行传入的钩子。验证门禁、规格检查与评测共用[验证命令识别](../packages/coding-agent/src/extensions/builtin/verification-command.ts)。 |
| 文件修改 | [文件工具](../packages/coding-agent/src/tools/filesystem/) | Edit 与 Write 按路径串行写入并共用语法检查。[操作实现](../packages/coding-agent/src/tools/operations/)负责磁盘访问、子进程清理和平台沙箱。 |
| 评测覆盖 | [场景选择](../packages/coding-agent/src/eval/scenarios/index.ts) | [评分器](../packages/coding-agent/src/eval/grader.ts)独立检查工作区中的实际结果。 |

## 分层 Harness 光谱

![L0–L5 渐进式 Harness 光谱与强制包边界](diagrams/harness/01-architecture-spectrum.zh-CN.svg)

*L0–L5 渐进分层栈与正交 L5 验证/边界守护轨（`architecture/process-imports`）静态全景图。打开 [diagrams/harness-explorer.html](diagrams/harness-explorer.html) 可进行交互式源码定位与路径追踪。*

| 层级 | 公开入口 | 所属模块 | 新增能力 | 典型适用场景 |
| --- | --- | --- | --- | --- |
| **L0** | `createChatProvider`、`createFauxChatProvider` | `@mico/ai-providers` | 归一化流式传输、只读 `provider`/`modelId`/`isAdaptiveThinking` 元数据、跨 Provider 重放清洗（`transformMessages` 含孤立 `tool-result` 清理与哈希化 `clampPromptCacheKey`）、单特性隔离协商、Prompt Caching、完整 `ProviderUsage`、工具参数 JSON 修复、安全错误分类（可重试 `overloaded_error`、不可重试 429 配额） | 直接模型传输、协议测试、确定性脚本化后端 |
| **L1** | `runModelLoop`、`createAgentController` | `@mico/agent-core` | 多步模型循环（`maxSteps`/`remainingSteps`/`elapsedMs` 步上下文、`StepLimitError`）、缓存保活 `toolChoice: 'none'`（`cacheRetention !== 'none'`）、助手来源归属、3 告警/5 禁权振荡 `RepeatedToolFailures` + 目标作用域清除、`Retry-After` 上限守卫、`TextGeneration` 遥测/用量与独立 `maxReasoningChars`、`ExecutionJournal.recordContinuationPrompt`、对齐缓存覆盖率遥测与纯无重试 TTFT、Steering 与 Follow-up 队列 | 无策略聊天循环、轻量子代理、非文件类工具代理 |
| **L2** | `createMinimalHarness` | `@mico/coding-agent` | 精简编程提示词（`buildSystemPrompt` `'minimal'` + 信任分层 `buildAttributedContextMessages`）、`createWorkspaceTools` 配置档（`minimal` = `Read`/`Write`/`Edit`/`Bash`）、缓存安全 `setActiveTools()`、统一 `ToolInterceptors`、可插拔 `Operations`、规范化 `withFileMutationQueue`、容错 + 零依赖 Node 22 `.ts/.mts/.cts` 语法检查 `Edit`/`Write`、`scrubbedParentEnv` + 跨平台 `seatbelt`/`bwrap`/`auto` + 100 ms 管道空闲宽限 `Bash` | 无头编程任务、基准测试、聚焦子代理、快速原型验证 |
| **L3** | `createWorkspaceHarness` | `@mico/coding-agent` | 只追加 `SessionTree`（`JsonlSessionStore` / 内存）及 LCA `collectAbandonedBranch`/`branchWithSummary`、隔离影子 Git `WorkspaceSnapshotStore`（+ 内存回退）、类型化 `Extension` 钩子（`toToolInterceptors()`、首个决策短路 `runAfterModelStep`）、加固 `VerificationGate`/`SpecCritic`/`ReasoningSandwich`、`AGENTS.md` 指导、技能、共享 128K/窗口热缓存 `generateCompactionSummary`（`compaction` 遥测 Span 与仅校验来源 `<pinned-constraints>`）、可选 `ReadToolResult` 索引 | 独立 CLI/SDK 编程会话、自定义工作流、可扩展代理 |
| **L4** | `CodingAgent` + `SessionHost` | `@mico/coding-agent` + `src/main/ai` | `CodingAgent` 通过 `SessionStore` 管理活动回合、纠正、压缩与关停。桌面宿主提供 SQLite 持久化、模型选择、窗口级审批、记忆和 MCP。 | Mico 桌面应用与自定义持久宿主 |
| **L5** | `createTestHarness` | `@mico/coding-agent` | 隔离临时目录 + `createFauxChatProvider` + `AgentEvent`/工具轨迹/用量采集、文件辅助方法与 `cleanup()` | 毫秒级 CI 行为测试与 Harness 回归验证 |

### Harness 层级选型决策矩阵

优先选择满足目标保障的最低层级；更高层级的运行时与 Token 开销仅在显式接入时引入。

| 层级 | 运行时体量与 Node/FS 依赖 | 基础提示词 Token 开销 | 持久化模型 | 审批与安全模型 | 扩展与钩子能力 | 典型适用场景 |
| --- | --- | --- | --- | --- | --- | --- |
| **L0** `@mico/ai-providers` | 零第三方大模型 SDK 且零 Node 内置依赖（由 `architecture/process-imports` 强制约束）；基于标准 `fetch` 与 SSE/NDJSON | `0` tokens（由调用方提供系统提示词） | 单次请求无状态；纯函数 `transformMessages` 规整（孤儿调用/结果清理 + 哈希化 `clampPromptCacheKey`） | 调用方自管；隐私安全 `ProviderError` 不留存上游原始报文，并区分可重试 `overloaded_error` 与 429 配额耗尽 | 端点级 `createRequestNegotiator` 先单特性隔离后累积回退 | 直接多协议流式传输、协议一致性测试、脚本化 `FauxChatProvider` 后端 |
| **L1** `@mico/agent-core` | 零 Node 内置模块依赖（由 `architecture/process-imports` 强制约束）；纯异步生成器 + `AbortSignal` | `0` tokens（由调用方提供 `systemPrompt`） | `AgentController` 内存 `messages`、外部 `AgentHistoryPort`（供 L2/L3 组合）或调用方自有 `ExecutionJournal`（含 `recordContinuationPrompt`） | 无策略循环（通过 `ToolExecutionPort` 接缝解耦）；内置 `maxSteps`、截断调用防护、`Retry-After` 上限与振荡 `RepeatedToolFailures` | `prepareNextStep`、`onAfterStep`（含 `maxSteps`/`remainingSteps`/`elapsedMs`）、`onEvent`、`subscribe()`、`steer()`、`followUp()` | 非文件类工具代理、轻量内存聊天控制器、自定义宿主编排循环 |
| **L2** `createMinimalHarness` | Node FS 与 Shell（通过可注入 `WorkspaceOperations` 解耦）；零磁盘自动发现 | `< 600` 估算 tokens（`promptPreset: 'minimal'`，经 `createWorkspaceTools` 装配 4 工具：`Read`/`Write`/`Edit`/`Bash`） | 经 `AgentHistoryPort` 组合的内存 `SessionTree` | `HarnessApprovalPolicy` + 可选 `autoAllowSafeCommands`/`blockDangerousCommands`/`protectSensitiveReads`、`resolveWorkspacePath`、`withFileMutationQueue`、`scrubbedParentEnv` + `seatbelt`/`bwrap`/`auto` + `deniedReadPaths` | 可选 `extensions`（`ExtensionRunner.toToolInterceptors()`）、`customTools`、缓存安全 `setActiveTools()` | 无头编程脚本、聚焦子代理、单任务基准评测、极简原型验证 |
| **L3** `createWorkspaceHarness` | Node FS + `AGENTS.md`/技能自动发现（经 `buildAttributedContextMessages` 保持在 `user` 角色）+ 可选 `ReadToolResult` 观测索引 | 按需变化（`minimal` 或 `standard` 预设 + `user` 角色来源归属指导/技能 + 扩展区块） | 只追加 `SessionTree`（内存或回滚安全 `JsonlSessionStore`），支持 LCA `collectAbandonedBranch`/`branchWithSummary`、`label()`、`context_edit`、影子 Git `WorkspaceSnapshotStore` 与 128K/窗口热缓存 `compact()` | 完整 L2 路径边界、扩展受保护构建/配置路径与审批后 `target.revalidate()`、fail-closed `onToolCall` + `hookTimeoutMs`、可取消 `beforeCompact`、加固 `VerificationGate`/`SpecCritic` | 完整 9 钩子 `ExtensionRunner`（首个决策短路 `runAfterModelStep`）+ 自定义 Zod 工具 + 按优先级排序的提示词区块 | 独立 CLI/SDK 编程会话、无损分支探索、长程可扩展工作流 |
| **L4** `CodingAgent` + `src/main/ai` | Electron 主进程/预加载/渲染进程 + SQLite `runtime_events`、模型选择 `Models`、加固池化 MCP（`src/main/ai/mcp/index.ts`）、防投毒/BM25 记忆（`0o600` JSON）、`DelegateResearch`、`RunToolProgram` | 完整桌面策略 + Ring-1 静态前缀锚定（`context.ts`）+ 作用域 BM25 记忆召回 + 任务交接 + 按需 MCP/技能目录（默认 48,000 token 预算） | 事务性 SQLite `SqliteSessionStore` + 索引化 `SessionToolJournal` + 接入热缓存的 `SessionCompactor`（或无头 `InMemorySessionStore`） | 窗口级审批（`ToolApprovals`）、`RendererSenderGate` 崩溃/导航清理、`rememberDenials`、扩展受保护路径、`assertSafeMemoryWrite`、未知工具副作用恢复门禁、优雅关停 `drain()` + MCP 异步关停排空 | `CodingAgentOptions`（含 `onBeforeCompact`/`onAfterCompact` 的 `extensions`、`customTools`、`toolProfile`、`promptPreset`、`operations`、`mcp`、`memories`）+ `getSessionCacheDiagnostics` | Mico 桌面应用与需要崩溃恢复的多会话耐用宿主 |
| **L5** `createTestHarness` | 隔离临时目录 + `createFauxChatProvider`（零外网访问；默认关闭磁盘自动发现） | 按被测 `minimal`/`standard` 预设决定（默认开启前缀缓存模拟） | 临时目录 `SessionTree` / 可选 `JsonlSessionStore`，结束由 `cleanup()` 回收 | 确定性测试审批策略 + 全量 `AgentEvent`、`ToolExecutionTrace` 与 `errorKind` 录制 | 完整支持在确定性回放中测试 `extensions`、`customTools` 与 `operations` | 毫秒级 CI 回归测试、Harness 行为验收、工具/压缩/缓存断言 |

## 核心原理深度剖析

以下三张原理图逐层拆解贯穿 L0–L4 的核心运行时不变量：执行与安全闸门排序、跨协议重放与缓存数据流，以及只追加会话树与安全切点压缩。

### 执行流水线与安全闸门

![Turn 生命周期、失败关闭安全闸门与工具批处理](diagrams/harness/02-execution-workflow.zh-CN.svg)

每个回合依次穿过四个确定性阶段，严格的操作顺序确保扩展拦截、并发调度、文件系统校验与持久日志之间互不削弱：

1. **阶段 1 — 准入检查、循环熔断与截断调用防护**：`TurnExecutor` 委托[回合准入](../packages/coding-agent/src/runtime/turn/admission.ts)处理准备工作。准入流程先通过 `previewTurn` 预估预算，超限时最多执行一次有界预压缩 `compactPendingContext`（压缩后仍超限则抛出 `ContextBudgetExceeded` 拒绝入队），通过后经 `beginTurn` 落库固定配置。在 `@mico/agent-core` 内，`runModelLoop` 强制执行 `maxSteps` 上限（超限抛出 `StepLimitError`，并在步上下文暴露 `maxSteps`/`remainingSteps`/`elapsedMs`），在副作用发生前通过 `ModelStepRetry`（内置 `Retry-After` 上限守卫 `maxRetryAfterMs`，区分可重试的流内 `overloaded_error` 与不可重试的 HTTP 429 配额耗尽）对瞬态服务商错误做退避重试，并为助手消息标注 `provider`/`modelId` 来源归属。`RepeatedToolFailures` 同时追踪连续相同失败与 20 条滑窗内的交替振荡失败（3 告警 / 5 禁权升级，且在单个文件路径或命令成功后按目标作用域清除失败记录）；只要 `cacheRetention !== 'none'`，`AgentController` 与 `runModelLoop` 会保留 `tools` 声明并附加可协商 `toolChoice: 'none'`，维持 Token 0 热度。当响应以 `finishReason === 'length'` 结束时，**截断工具调用防护**会直接阻断所有半成品工具调用并注入可重试的合成错误结果，且最多自动续写 `MAX_OUTPUT_TOKEN_RECOVERIES`（1 次），再次截断则抛出 `OutputTokenLimitError`。有界辅助文本生成（`TextGeneration`）额外设置独立的 `maxReasoningChars` 上限，并在观测遥测 Span 或 `onUsage` 时自动开启 `collectPerformanceMetrics: true`。
2. **阶段 2 — 严格的失败关闭安全闸门排序**：
   - **缓存安全工具门禁与失败关闭 `beforeToolCall`（`setActiveTools` + `ExtensionRunner.toToolInterceptors()` + `ToolRegistry`）**：`setActiveTools()` 默认冻结 Token-0 提示词与工具声明前缀、改为在运行时执行激活态拦截（仅在显式传入 `{ rebuildPrefix: true }` 时重建前缀）。扩展通过 `toToolInterceptors()` 直接对接 `ToolRegistry` 的统一 `ToolInterceptors` 契约（无多余桥接层）。每个扩展收到 `structuredClone(input)` 深拷贝以防篡改共享状态；钩子按注册顺序在 `ToolRegistry` 协作式 deadline `AbortSignal`（`hookTimeoutMs`，默认 10 秒）下求值 `allow | modify | ask | block`，任何抛出异常或超时都会通知 `onError` 并立即返回 `action: 'block'`。
   - **改写后的并发检查**。实际调度由 [`executeToolBatch`](../packages/coding-agent/src/tools/execution/batch.ts) 负责。它按输入快照分组，依次运行当前并行批次的审查钩子。若钩子把只读调用改成需要串行执行的操作，调度器会重新分组，后续调用必须等它完成。
   - **规范路径边界、审批与 TOCTOU 复核（`resolveWorkspacePath` + `authorizeTool` + `target.revalidate()`）**：路径校验逐段比对规范 `realpath`（执行 NFKC、尾点与 Windows NTFS ADS 后缀归一化，覆盖悬空符号链接与 `..` 穿越）以阻断工作区逃逸；`authorizeTool` 统一执行权限模式、扩展后的受保护构建/配置路径守护（`AGENTS.md`、`package.json`、`Makefile`、`pyproject.toml`、`Cargo.toml`、`.cargo/config.toml`、`pnpm-workspace.yaml`、`.git`/`.husky`/`.github`/`.devcontainer`/`.idea`/`.direnv`、Shell 启动脚本与已注册技能目录）、加固版 `classifyBashCommandIntent` 与可选 `autoAllowSafeCommands`/`blockDangerousCommands`/`protectSensitiveReads` 路由以及本轮拒绝记忆 `rememberDenials`，而桌面渲染进程通过 `PendingApprovalStore`（`usePendingApprovals`）直接订阅实时审批队列，避免重扫消息列表；在用户审批等待结束后，工具写入前必须通过 `target.revalidate()` 复核规范目标身份未发生替换。
3. **阶段 3 — 受控写执行与实时日志结算**：规范化 `withFileMutationQueue` 对指向同一规范路径的并发写/编辑严格串行排队，同时不阻塞其他文件的并发修改；`Edit` 与 `Write` 均会对 `.js`/`.mjs`/`.cjs` 与 `.ts`/`.mts`/`.cts` 执行零依赖 Node 22 语法检查（`stripTypeScriptTypes` + `node --check`）。`createLocalBashOperations` 使用经 `scrubbedParentEnv` 净化的非登录 `-c` Shell（剥离令牌、密钥、云/CI 环境变量与 `ELECTRON_RUN_AS_NODE`），支持跨平台系统级写隔离（`sandbox: 'seatbelt' | 'bwrap' | 'auto'`，带 `failClosed`、`deniedReadPaths` 以及沙箱运行器故障与权限拒绝分离分类），在 Unix 平台启用独立进程组（`detached: true`）并由 `terminateProcessTree`（Unix `-pid` `SIGTERM` → `SIGKILL`；Windows `taskkill /t`）终止整棵进程树，同时通过受 Pi 启发的 `waitForChildProcess` 100 ms 动态退出后管道空闲宽限（`postExitPipeIdleMs`）避免后台残留子进程占用管道导致已完成命令卡死。[工具注册表](../packages/coding-agent/src/tools/registry.ts)在执行前调用 `onExecutionStarted`，在结果钩子完成后通过 `onExecutionSettled` 逐项记录结果，再通知界面。[工具日志](../src/main/ai/session/journal/tool-journal.ts)按运行、步骤和调用 ID 核对记录。重放时按序读取该次运行的事件，按提交顺序返回结果。持久化失败会向调用方报告，已启动但结果未知的操作会阻止重试。
4. **阶段 4 — 转向快照提交、步间准备与追问收尾**：`getSteering()` 采用先快照后 `apply()` 的提交机制，仅在下一步模型请求准入时提交一次，确保瞬态重试不丢失中途用户纠正。`prepareNextStep`、`onAfterStep`、`runBeforeModelStep`、`runAfterModelStep`（首个返回 `continue` 或 `stop` 的扩展即刻短路，避免后续中间件覆盖既有裁决）与 `runTransformContext` 支持回合内切点压缩（L3）、加固中间件门禁（`VerificationGate` 具备引号感知 `splitShellSegments`、直接 `node *.test.*` 支持、`hasMaskedExitCode`/空操作守卫、改前基线快照与基于 Myers Diff 的新增行增量反作弊扫描（输出 `@shadcn/lint` 风格自愈 JSON 且 `maxAntiCheatBlocks = 2` 防死循环）以及 `BriefCheck` 变动行区间 `findBrokenFileLineCitations`；`SpecCritic` 具备 `resolveWorkspacePath` 基线路径策略校验与回合中止联动；`ReasoningSandwich` 具备 `isAdaptiveThinking() === false` 预算模式守卫与验证失败升级）或提前体面终止循环（`action: 'stop'`），并通过 `ExecutionJournal.recordContinuationPrompt` 持久化非终止续接提示，最终由 `followUpQueue`、`runAfterTurn` 与 `TurnDisplayAssembler` 完成回合收尾。在桌面宿主中，`RendererSenderGate` 对每个窗口一次性注册监听，并在 `render-process-gone`、跨文档 `did-start-navigation` 或 `destroyed` 时统一中止在途回合与压缩任务。

### 跨协议重放、预算裁剪与提示词缓存

![重放投影、跨协议归一化、预算裁剪与提示词缓存数据流](diagrams/harness/03-replay-dataflow.zh-CN.svg)

Mico 将磁盘上的**不可变持久事实**与发往模型的**单次请求投影**严格分层，既支持会话中途无缝切换模型与厂商，又能最大化跨步提示词缓存命中率：

1. **重放历史与续传**。无头 [`SessionTree`](../packages/coding-agent/src/session/session-tree.ts) 根据当前分支和压缩节点构建重放消息。桌面 [`getSessionReplay`](../src/main/ai/session/journal/replay.ts) 结合本轮固定的检查点与事件日志恢复历史。两条路径都保留适合重放的推理元数据。检查点之前的 OpenAI Responses 续传 ID 会被移除，避免 `previous_response_id` 带回已压缩的内容。桌面[回合上下文](../packages/coding-agent/src/runtime/turn/context.ts)将静态项目说明和技能目录放在系统消息与首条用户消息之间，便于后续回合复用前缀。发送前由 L0 工厂按目标协议和模型清理异源推理与续传标识，修复工具调用和结果的配对。
2. **单次请求预算裁剪、观测塑形与热缓存子代理**：`prepareTurnInput`（`packages/coding-agent/src/context/provider-input.ts`）仅在请求副本上应用预算策略，依托跨回合存活的会话级 `SessionTurnState`（`TurnObservations` 与 `lastStepAtMs` 支持跨回合空闲 TTL 缓存清理）并输出无正文可加性 7 分桶 `ContextTokenBreakdown`（`context-estimator.ts`），连同 `cacheHitRate` 与根 `AGENTS.md > 32 KiB` 膨胀诊断一并推送至渲染端瀑布条。`Read` 在未指定 `limit <= 200` 时硬拒巨型锁文件，并对无界大型源码读取（`> 24 KiB` 或 `> 500` 行）自动降级为前 40 行依赖头 + 带行号 JumpTable（复用 `workspace/symbol-outline.ts`）。`TurnObservations` 在首次入队时按 32 KiB 定型符合条件的观察（保留 OpenAI Responses `previous_response_id`），跟踪 2 轮热窗口（`10–32 KiB`）并在驱逐时优先淘汰陈旧条目，通过 `crushStructuredJsonObservation`（`context/smart-crusher.ts`）将超限结构化 JSON 无模型压缩为保键/保高熵 ID/保数组边界的合法 JSON，用 SHA-256 24 位句柄将重复大输出前向折叠为 128 字节预览，并在空闲 TTL 清理（优先 `ageSteps >= 2`）或 75% 锯齿批驱逐（上报 `reclaimedObservationTokens`）后经 `latchBudget` 单调锁存缩小后的上限；预算更紧张时优先将已成功结算的 `Write`/`Edit` 入参归档为不可执行的 `archivedArguments` 引用。子目录 `AGENTS.md` 与前端 `DESIGN.md` 按触碰路径在锁存尾部每会话去重懒注入（`workspace/project-guidance.ts`），高水位步（步数 `>= 60%` 或输入 `>= 70%`）于请求末尾瞬态附加单行 `[Runtime meter: ...]` 而不写入持久历史。`DelegateResearch` 支持 `'isolated'` 净室模式（共享批次缓存键 `research-<toolCallId>`）与 `'fork'` 热缓存继承模式（克隆父已结算前缀与原样 Token-0 `tools`，执行期拦截写工具），并贯彻 `premise-guard` 前提校验与 `cacheRetention` 继承。模型可通过 `ReadToolResult` 按句柄、字面量 `find` 与 UTF-16 代理对安全边界（`splitsPair`）分页取回被省略原文（含压缩后保留的最多 16 个路标句柄），不重复执行原工具。
3. **单特性隔离试探协商（`request-negotiator`）**：可选协议特性细粒度拆分为 `toolChoiceNone`、`cacheControl`、`cacheControlTtl`（`1h`）、`promptCacheKey`、`promptCacheRetention`（`24h`）、`reasoningEncryptedContent` 与 `streamOptions`，面对 HTTP 400/422 响应（显式排除 `responseHasContextOverflow` 上下文溢出）执行试探降级。关键不变量在于：**先执行单特性隔离禁用试探、不足时才回退到多特性累积剥离**；思考模式先试探自适应 `'xhigh' → 'high'`（及 `'max' → 'high'`）降档再退回预算模式；优先剥离 `toolChoiceNone` 再触及缓存特性；且**所有特性禁用都先以单次试探态运行，仅在 2xx 重试成功后才提交固化**，彻底杜绝因单一不受支持项（如 `cacheControlTtl` 或 `promptCacheKey`）而误伤整场会话的提示词缓存。
4. **四大协议适配器、完结守卫与统一用量统计**：
   - **`anthropic-compatible`**：自动合并相邻 `user` 消息以保证滚动 `cache_control` 断点（`tools[last]`、`system` 与最近两轮有效用户/工具结果消息）合法，将 `cacheControlTtl`（`1h`）与基础 `cacheControl` 独立协商，先执行自适应 `'xhigh' → 'high'` 降档再退回预算思考（并暴露只读 `isAdaptiveThinking()`），支持可协商的 `tool_choice: { type: 'none' }` 与 `x-session-id` 亲和头，原样回传 `thinking` 签名与 `redacted_thinking` 密文块，并支持 `x-api-key` / Bearer 双鉴权回退。
   - **`openai-responses`**：支持 `output_text`、通过可协商的 `include: ['reasoning.encrypted_content']`（`reasoningEncryptedContent`）采集多段 `encrypted_content`、对含放弃工具调用的 `response.incomplete` 自动剥离续传标识、带 `instructions` 重传的增量 `previous_response_id`、哈希化 `clampPromptCacheKey`，并将 `promptCacheRetention`（`cacheRetention: 'long'` 对应的 `24h`）独立协商。
   - **`openai-compatible`**：同时提取 `reasoning_content` 与标签式思考片段，容忍网关异构流（空 delta、缺省工具索引、字符串错误），并独立协商 `stream_options` 与哈希化 `prompt_cache_key`。
   - **`ollama`**：原生 NDJSON 流式解析（`parseNdjson`），在 `toolChoice: 'none'` 时省略 `tools` 定义，保留用户自定义请求头，映射 `think` 思考强度，并基于 `prompt_eval_count` / `eval_count` 上报本地用量与吞吐。
   - [Provider 工厂](../packages/ai-providers/src/create-provider.ts)提供只读 `provider` 和 `modelId`，并用 `withProviderFinish` 检查流的完成信号。流提前结束时抛出 `incomplete_stream`。各协议分别报告未命中、缓存命中和缓存写入的 Token 数，L1 用 `addProviderUsage` 跨步累加。[`ProviderError`](../packages/ai-providers/src/transport/provider-error.ts) 隐去原始错误体，将流内 `overloaded_error` 归为可重试的 `rate_limit`，将 HTTP 429 中的配额耗尽归为不可重试的 `quota`。

### 只追加会话树与安全切点压缩

![只追加 SessionTree、JsonlSessionStore 与安全切点压缩](diagrams/harness/04-session-tree-compaction.zh-CN.svg)

L3 `createWorkspaceHarness` 将受 Pi 启发的只追加树状会话与不拆散工具配对的安全切点压缩及跨轮文件记忆有机结合：

1. **同步内存树更新、LCA 分支教训注入与级联回滚安全 JSONL 持久化**：每个 JSONL 文件首行均通过 `SessionTreeHeader`（v1：`id`、`cwd`、`title`、`createdAt`）严格校验，后续只追加条目（`message`、`compaction`、`branch_summary`、`context_edit`、`label`、`metadata`）通过 `id` / `parentId` 构树并对消息做 `structuredClone` 隔离。`branch(entryId)` 仅重指 `leafId` 而绝不删除任何旧节点，而基于最近公共祖先（LCA）的 `collectAbandonedBranch` / `branchWithSummary` 会在回退或分叉探索时自动注入结构化 `branch_summary` 留存死胡同教训——使单文件可共存多条分支（`getLeaves()`、`getBranch()`）以及非破坏性 `appendContextEdit` 覆盖（`replacement: null` 在重放中隐藏目标条目但完整保留审计历史）。`JsonlSessionStore` **先同步修改内存 `SessionTree`，再将写盘操作排入串行 `writeQueue`**，确保紧邻调用 `appendMessage()` → `branch()` 立刻观测到精确父子血缘，同时实现首条消息前的懒创建与重新打开缺尾换行文件的自动修复。一旦写盘失败，`persistAppendedEntry` 立即执行级联 `tree[ROLLBACK_ENTRY](entryId, previousLeafId)`，连同引用该节点的子节点、标签、编辑与压缩记录一并回滚，杜绝内存树与磁盘文件状态分裂。
2. **水位修正触发器、缓存经济门禁与永不拆散工具配对切点**：`shouldTriggerCompaction` 对 `lastReportedInputTokens` 扣除 `reclaimedObservationTokens` 后再与 `estimatedTokens` 取大值，避免锯齿批驱逐后虚高误触发压缩。针对未触及硬窗口上限的软预算自动压缩，`evaluateCompactionEconomics` 按 `resolveCacheWriteReadRatio(provider, cacheRetention)` 比较缓存重建成本与剩余步节约收益，跳过负 ROI 尾部压缩（`remainingSteps <= 2`）；L3 与 L4 均内置 3 次连续失败熔断器（`MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES = 3`），熔断后平滑退回观测裁剪。`findSafeCutPoint` 从末尾反向累加 `keepRecentTokens`，而 `isValidCutPoint` **严格跳过所有 `role === 'tool'` 消息**，确保保留尾部绝不以孤立工具结果开头。当安全切点落在多步回合中间的 `assistant` 消息上时，`findSafeCutPoint` 标记 `isSplitTurn: true` 并将本轮起始目标单独提取为 `turnPrefix`，避免回合内压缩丢失正在执行的原始用户约束。
3. **共享热缓存摘要器、校验型元数据留存与影子 Git 回溯**：L3 `createWorkspaceHarness` 与 L4 `SessionCompactor` 共用 `generateCompactionSummary`（`packages/coding-agent/src/context/compaction/summarizer.ts`），将单批热缓存前缀复用预算解锁至 128,000 token（`DEFAULT_HOT_CACHE_MAX_INPUT_TOKENS = 128_000`）或模型窗口上限——对齐实时 `LocalContextSnapshot` / Ring-1 归属前缀，保留 `tools` 并附加可协商 `toolChoice: 'none'`，同时产出 `compaction` 遥测 Span——必要时无缝回退到 32,000 token 冷 JSONL 分批流程（最多 4 次溢出减半重试与 64 次请求上限），同时 L3 与 L4 `CodingAgent` 均贯通 `onBeforeCompact` 与 `onAfterCompact` 扩展钩子。每次压缩时，`extractPinnedConstraints` 仅采信已校验检查点重放消息与真实用户禁止/过程约束（剥离围栏代码块与原始标签防注入）；`extractFileOperations` 生成 `<read-files>` / `<modified-files>`；`extractVerifiedDeadEnds` 固化已证实工具/测试失败为 `<verified-dead-ends>`；`extractEvictionLandmarks` 生成 Scroll `<eviction-landmarks>` 并通过 `TurnObservations.pruneRetaining` 跨压缩保留最多 16 个关键 `ReadToolResult` 句柄（`assembleBoundedCompactionSummary` 按严格优先级预留字符预算后再截断正文）。L3 `createWorkspaceHarness` 将树回退、`branchWithSummary` 与 `checkpointWorkspace()` / `rewindWorkspace()` 组合，由隔离影子 Git `WorkspaceSnapshotStore` 实现磁盘与会话状态原子恢复并同步清理陈旧观测与局部指导状态。

## 渐进式代码导览

以下所有示例均严格基于各工作区包的公开导出（`@mico/ai-providers`、`@mico/agent-core`、`@mico/coding-agent` 及 `@mico/coding-agent/contracts`）。

### Level 0：Provider 基底（`@mico/ai-providers`）

使用 `transformMessages` 规整跨 Provider 历史，并通过 `createFauxChatProvider` 确定性驱动流式响应与 Prompt Caching：

```ts
import {
  createFauxChatProvider,
  fauxResponse,
  isProviderFinish,
  transformMessages,
  type ChatProviderMessage
} from '@mico/ai-providers'

const normalized = transformMessages(
  [
    { role: 'user', parts: [{ type: 'text', text: 'Inspect README.md' }] },
    {
      role: 'assistant',
      provider: 'anthropic-compatible',
      modelId: 'claude-sonnet-4-5',
      parts: [
        { type: 'reasoning', text: 'Internal trace', signature: 'sig-1' },
        { type: 'tool-call', toolCallId: 'call:1', toolName: 'Read', argumentsJson: '{"file_path":"README.md"}' }
      ]
    }
  ] satisfies ChatProviderMessage[],
  { targetProvider: 'openai-responses', targetModelId: 'gpt-5' }
)
// 异构推理签名会被剥离，未配对的孤儿工具调用会自动补齐错误 tool-result。

const provider = createFauxChatProvider({
  responses: [fauxResponse('History normalized and cached.')],
  simulatePromptCache: true
})

const stream = await provider.stream({
  messages: normalized,
  thinkingEffort: 'none',
  cacheRetention: 'short',
  sessionId: 'session-l0',
  signal: new AbortController().signal
})

for await (const part of stream) {
  if (isProviderFinish(part)) console.log(part.reason, part.usage)
}
```

### Level 1：无策略核心循环（`@mico/agent-core`）

`createAgentController` 在 `ChatProvider` 之上提供会话状态、`maxSteps`、单飞锁、`AgentEvent` 事件订阅以及 Steering / Follow-up 队列，完全不依赖文件系统或 Node 内置模块：

```ts
import { createAgentController } from '@mico/agent-core'
import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers'

const provider = createFauxChatProvider({
  responses: [
    fauxResponse('Initial summary ready.'),
    fauxResponse('Follow-up check complete.')
  ],
  simulatePromptCache: true
})

const controller = createAgentController({
  provider,
  systemPrompt: 'Answer concisely.',
  maxSteps: 6,
  cacheRetention: 'short',
  sessionId: 'session-l1'
})

const unsubscribe = controller.subscribe((event) => {
  if (event.type === 'text_delta') process.stdout.write(event.delta)
})

controller.followUp('Now verify the edge cases.')
const result = await controller.prompt('Summarize the plan.')
unsubscribe()
console.log(result.text, result.usage.totalTokens)
```

### Level 2：极简编程 Harness（`@mico/coding-agent`）

`createMinimalHarness` 提供 4 工具编程基底（`Read`、`Write`、`Edit`、`Bash`）、精简系统提示词（`promptPreset: 'minimal'`，< 600 个估算 token）与内存 `SessionTree`，且默认不扫描磁盘上的指导文件或技能：

```ts
import { createChatProvider } from '@mico/ai-providers'
import { createMinimalHarness } from '@mico/coding-agent'

const provider = createChatProvider({
  provider: 'openai-compatible',
  baseUrl: 'http://localhost:1234/v1',
  modelId: 'qwen3-coder'
})

const harness = createMinimalHarness({
  provider,
  cwd: '/path/to/repo',
  toolProfile: 'minimal',
  promptPreset: 'minimal',
  approval: 'auto-approve',
  maxSteps: 12,
  cacheRetention: 'short'
})

const result = await harness.prompt('Fix the failing assertion in src/parser.ts and run tests.')
console.log(result.text, result.toolTraces.length, result.usage.totalTokens)
```

### Level 3：可扩展工作区 Harness（`@mico/coding-agent`）

`createWorkspaceHarness` 叠加 JSONL 持久化树状会话（`JsonlSessionStore`）、`AGENTS.md` / 技能自动发现、类型化 `Extension` 钩子、原地 `branch()` / `label()`，以及支持切点保护与可选回合内触发的 `compact()` / `autoCompaction`：

```ts
import { createChatProvider } from '@mico/ai-providers'
import {
  createWorkspaceHarness,
  defineExtension,
  JsonlSessionStore
} from '@mico/coding-agent'

const guardExtension = defineExtension({
  name: 'no-force-push',
  setup(api) {
    api.registerPromptSection({
      id: 'safety',
      heading: 'Repository Safety',
      content: 'Never run destructive git history rewrites.'
    })
    api.onToolCall((event) => {
      if (event.toolName === 'Bash' && String(event.input.command ?? '').includes('--force')) {
        return { action: 'block', reason: 'Force push is disallowed by workspace policy.' }
      }
      return { action: 'allow' }
    })
  }
})

const jsonlStore = await JsonlSessionStore.open('/tmp/mico-session.jsonl', {
  cwd: '/path/to/repo'
})

const harness = await createWorkspaceHarness({
  provider: createChatProvider({
    provider: 'anthropic-compatible',
    baseUrl: 'https://api.anthropic.com/v1',
    modelId: 'claude-sonnet-4-5',
    apiKey: process.env.ANTHROPIC_API_KEY
  }),
  cwd: '/path/to/repo',
  jsonlStore,
  toolProfile: 'standard',
  extensions: [guardExtension],
  autoCompaction: { enabled: true, budgetTokens: 48_000, midTurn: true }
})

const turn1 = await harness.prompt('Audit the auth middleware.')
const branchPoint = harness.getTree().leafId

await harness.prompt('Try refactor option A.')
harness.branch(branchPoint) // 回到分叉点探索替代方案，同时保留分支 A。
await harness.prompt('Try refactor option B.')

const compaction = await harness.compact({ keepRecentTokens: 4_000 })
console.log(turn1.text, compaction.readFiles, compaction.modifiedFiles)
await harness.dispose()
```

### Level 4：耐用宿主（`CodingAgent` + `InMemorySessionStore` / SQLite `SessionStore`）

[SessionHost](../src/main/ai/session/session-host.ts) 组装 `CodingAgent`、[SqliteSessionStore](../src/main/ai/session/sqlite-session-store.ts) 和窗口级审批。[桌面入口](../src/main/main.ts)打开[会话数据库](../src/main/data/sessions/database.ts)，在注册 IPC 处理器前处理被中断的运行。退出时，主进程停止接收新请求，开始关闭 MCP，等待有时限的[草稿保存](../src/main/desktop/provider-draft-flush.ts)和在途任务收尾，再关闭存储。

下面的示例使用 `InMemorySessionStore` 在 Electron 之外运行 `CodingAgent`。

```ts
import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers'
import {
  CodingAgent,
  InMemorySessionStore,
  type CodingAgentOptions
} from '@mico/coding-agent'
import type { ExecutionProfileSnapshot, TurnStreamEvent } from '@mico/coding-agent/contracts'

const runtime = new InMemorySessionStore()
const session = runtime.createSession({ cwd: '/path/to/repo', title: 'Audit' })

const provider = createFauxChatProvider({
  responses: [fauxResponse('Done.'), fauxResponse('Audit session')]
})
const configuration = {
  provider: 'ollama' as const,
  baseUrl: 'http://localhost:11434',
  modelId: 'qwen3'
}
const profile: ExecutionProfileSnapshot = {
  modelEntryId: 'local-qwen3',
  providerId: 'ollama',
  modelId: 'qwen3',
  thinkingEffort: 'none',
  configurationDigest: 'local-qwen3-v1'
}

const models: CodingAgentOptions['models'] = {
  resolveForSession: () => ({ provider, configuration, modelEntryId: profile.modelEntryId }),
  resolveForProfile: () => ({ provider, configuration, modelEntryId: profile.modelEntryId }),
  getCapabilities: provider.getModelCapabilities,
  getChatConfigurationForModelEntry: () => configuration,
  toProfile: (_config, _entryId, thinkingEffort) => ({ ...profile, thinkingEffort })
}

const agent = new CodingAgent({
  runtime,
  models,
  requestApproval: async () => true,
  maxSteps: 16,
  cacheRetention: 'short'
})

const done = Promise.withResolvers<void>()
agent.startTurn(
  {
    ownerId: 'host',
    request: {
      sessionId: session.id,
      requestId: 'req-1',
      userMessage: { role: 'user', parts: [{ type: 'text', text: 'Check status.' }] }
    }
  },
  (event: TurnStreamEvent) => {
    if (event.type === 'finish' || event.type === 'error' || event.type === 'cancelled') {
      done.resolve()
    }
  }
)

await done.promise
agent.beginShutdown()
await agent.drain()
```

### Level 5：确定性评估与测试 Harness（`@mico/coding-agent`）

`createTestHarness` 将隔离临时工作区、`createFauxChatProvider`（默认开启前缀缓存模拟）、`createWorkspaceHarness`（默认关闭磁盘自动发现）以及 `AgentEvent` / `ToolExecutionTrace` 录制整合为一个零网络测试入口：

```ts
import { fauxResponse, fauxToolCall } from '@mico/ai-providers'
import { createTestHarness } from '@mico/coding-agent'

const testHarness = await createTestHarness({
  files: { 'src/greeting.ts': 'export const greeting = "hello"\n' },
  responses: [
    fauxResponse([
      fauxToolCall(
        'Edit',
        { file_path: 'src/greeting.ts', old_string: '"hello"', new_string: '"world"' },
        'call-edit-1'
      )
    ]),
    fauxResponse('Updated greeting to world.')
  ]
})

try {
  const result = await testHarness.prompt('Change greeting to world.')
  console.log(result.text, await testHarness.readFile('src/greeting.ts'))
  console.log(testHarness.eventsOfType('tool_execution_end').length, testHarness.getTotalUsage())
} finally {
  await testHarness.cleanup()
}
```

## 接缝划分与深度模块归属

包导出与 [`architecture/process-imports`](../scripts/lint/architecture.mjs) 共同约束依赖方向。L0 的重放、分帧和传输模块不导入具体协议适配器。L1 的 `loop/` 不导入控制器或有界文本生成模块。L0 与 L1 的运行时代码均不依赖 Node 内置模块。编程代理的 `harness/` 和 `runtime/` 各自组合共享模块，二者互不导入。完整规则见[设计与归属](design.md#enforce-boundaries-with-mechanisms-not-vigilance)。

| 接缝 | 提供方 → 消费方 | 深度模块封装的复杂度 |
| --- | --- | --- |
| `ChatProvider` | `@mico/ai-providers` → `@mico/agent-core` | 位于无环 `create-provider.ts` 之后的四套网络协议（`openai-responses`、`openai-compatible`、`anthropic-compatible`、`ollama`）及只读 `provider`/`modelId`/`isAdaptiveThinking` 元数据、SSE/NDJSON 分帧、`transformMessages` 跨协议清洗（孤儿调用/结果清理 + 哈希化 `clampPromptCacheKey`）、保守工具参数 JSON 修复、单特性隔离协商、规范化 `ProviderUsage` 与隐私安全 `ProviderError` 分类。 |
| `ToolExecutionPort`、`AgentHistoryPort` 与 `ExecutionJournal` | `@mico/coding-agent` / `src/main/ai` → `@mico/agent-core` | 保证 `@mico/agent-core` 不含任何 Node 内置模块、文件 I/O 或存储依赖；`runModelLoop` 专注无策略循环，由宿主负责审批与预写日志（含 `recordContinuationPrompt`）；L2/L3 Harness 通过 `AgentHistoryPort` 直接组合复用 `AgentController`，零重复队列/转向/取消循环。 |
| `WorkspaceOperations` | 宿主 / 测试框架 → 内置工具（`Read`、`Write`、`Edit`、`Bash`、`Glob`、`Grep`） | 将具体文件与 Shell 执行从工具契约中剥离，统一复用 `createWorkspaceTools`、规范化 `withFileMutationQueue`、`packages/coding-agent/src/tools/filesystem/edit-diff.ts`（BOM/CRLF、模糊回退、窗口化 diff）、零依赖 Node 22 `.ts/.mts/.cts` 语法检查、`scrubbedParentEnv` + `seatbelt`/`bwrap`/`auto` + 100 ms 管道空闲宽限 `Bash`、`packages/coding-agent/src/tools/truncate.ts` 首尾截断以及路径约束与审批后复核。 |
| `Extension` / `ExtensionRunner` 与 `ToolInterceptors` | 扩展 → L2/L3/L4 运行时 | 统一管理类型化生命周期钩子（`onBeforeTurn`、`onAfterTurn`、`onBeforeModelStep`、首个决策短路 `onAfterModelStep`、`onTransformContext`、`onToolCall`、`onToolResult`、`onBeforeCompact`、`onAfterCompact`）、自定义 Zod 工具与提示词区块，并通过 `toToolInterceptors()` 直接对接 `ToolRegistry`，提供协作式 `hookTimeoutMs` 与 `onToolCall` fail-closed 保护。 |
| `SessionStore`、`SessionTree` 与 `WorkspaceSnapshotStore` | 持久化与快照后端 → `createWorkspaceHarness` / `CodingAgent` | 无头 Harness 通过 `SessionTree` 管理分支，可用 `JsonlSessionStore` 保存到磁盘。工作区文件由 `WorkspaceSnapshotStore` 恢复。L4 的 `SessionStore` 可由内存存储或桌面 SQLite 宿主实现。 |

### 回合状态与中断恢复

无头与桌面两条路径都调用 `runModelLoop`，写入历史的时机不同。无头入口由 [`AgentController`](../packages/agent-core/src/agent-controller.ts) 通过 `AgentHistoryPort` 追加已完成的步骤。桌面[回合执行器](../packages/coding-agent/src/runtime/turn/executor.ts)直接传入 `ExecutionJournal`，在分发前记录模型提交的调用，在工具实际执行前记录启动，结算写入后才通知界面。

例如，模型依次请求读取 A 和 B，B 先返回。宿主立刻记录 B 的结果。若进程此时退出，恢复时 [`SessionEventLog`](../src/main/ai/session/journal/event-log.ts) 提供事件，[工具日志](../src/main/ai/session/journal/tool-journal.ts)按运行、步骤和调用 ID 查找记录。[`replayToolResults`](../packages/coding-agent/src/session/tool-replay.ts) 仍按 A、B 的顺序重建结果。A 没有启动记录时标记为未执行。A 已经启动却没有结算记录时标记为结果未知，需先检查工作区，避免重复执行。

| 状态 | 负责模块 | 生命周期 |
| --- | --- | --- |
| 会话与检查点 | [存储接口](../packages/coding-agent/src/session/session-store.ts)、[桌面实现](../src/main/ai/session/sqlite-session-store.ts) | 宿主预览并接受回合，记录执行结果并提交检查点。[SessionRuns](../src/main/ai/session/runs.ts)为新回合固定检查点，重试时沿用原检查点。[SessionCheckpoints](../src/main/ai/session/journal/checkpoints.ts)校验覆盖范围和来源摘要值。 |
| 请求与缓存 | [输入投影](../packages/coding-agent/src/context/provider-input.ts)、[续传锚点](../packages/coding-agent/src/context/replay-anchors.ts)、[会话运行状态](../packages/coding-agent/src/runtime/session-runtime.ts) | 每次请求从历史构建预算内的消息。压缩后原地重置观察和续传状态，保留正在执行的回合引用。 |
| 项目记忆与上下文 | [记忆引用](../packages/coding-agent/src/memory/reference.ts)、[回合上下文](../packages/coding-agent/src/runtime/turn/context.ts) | 每次被接受的尝试固定首次记忆投影，包含空结果。重新准备请求时，把动态引用放回原请求所在的位置。 |
| 回合与步骤 | [准入](../packages/coding-agent/src/runtime/turn/admission.ts)、[步骤投影](../packages/coding-agent/src/extensions/step-projection.ts)、[结算](../packages/coding-agent/src/runtime/turn/settlement.ts) | 准入前检查输入预算。每一步只消费一次扩展快照，同时保留新追加的转向消息。回合完成事件在持久化成功后发出。 |

## 核心地基设计决策

### 1. 零 SDK Provider 基底与跨 Provider 重放规整（`@mico/ai-providers`）

- **统一消息重放**。[`createChatProvider`](../packages/ai-providers/src/create-provider.ts) 在每次调用原生适配器前执行一次 [`transformMessages`](../packages/ai-providers/src/replay/transform-messages.ts)，补齐缺失的工具结果、移除无对应调用的结果及异源推理签名，并同步映射调用和结果的 ID。需要缓存键的适配器再单独调用 [`clampPromptCacheKey`](../packages/ai-providers/src/replay/identifiers.ts)。
- **Prompt Caching、单特性隔离协商与元数据**：`ChatProvider` 暴露只读 `provider`、`modelId` 与 `isAdaptiveThinking` 元数据；`ChatProviderStreamInput` 支持 `cacheRetention`（`'none' | 'short' | 'long'`）、`sessionId` 与 `toolChoice`（`'auto' | 'none'`）。`createRequestNegotiator` 针对细粒度拆分特性（`toolChoiceNone`、`cacheControl`、`cacheControlTtl`、`promptCacheKey`、`promptCacheRetention`、`reasoningEncryptedContent`、`streamOptions`）先执行单特性隔离试探再回退至累积剥离。Anthropic 合并相邻 `user` 消息以稳固滚动 `cache_control` 断点，并在退回预算模式前先试探自适应 `'xhigh' → 'high'` 降档；OpenAI Responses 协商 `include: ['reasoning.encrypted_content']` 并对含放弃工具调用的 `response.incomplete` 剥离续传标识；Ollama 在 `toolChoice: 'none'` 时省略 `tools`。四个适配器均上报规范化 `ProviderUsage`（`inputTokens`、`cachedInputTokens`、`cacheWriteTokens`、`outputTokens`、`reasoningTokens`、`totalTokens`）。
- **容错解析与隐私安全错误**：工具参数 JSON 解析在判定 `tool-input-error` 前通过 `repairJsonString` 执行保守修复；`ProviderError` 识别 20+ 家上游上下文溢出模式（排除限流误报），将流内 `overloaded_error` 归类为可重试 `rate_limit` 而将 HTTP 429 计费/配额耗尽归类为不可重试 `quota`，且始终不保留原始上游错误文本。
- **一等公民 Faux Provider（`createFauxChatProvider`）**：以真实流式契约支持脚本化静态响应与动态工厂回调、模拟前缀缓存命中、逐片取消检查与完整请求记录。

### 2. 无策略核心循环（`@mico/agent-core`）

- **环境无关边界**：`@mico/ai-providers` 与 `@mico/agent-core` 均严格不依赖 Node 内置模块、文件系统与持久化存储（由 `architecture/process-imports` RCEM 规则强制）。
- **硬协议不变量与缓存保活**：绝不原地修改调用方传入的 `messages` 数组；命中 `length` 截断的工具调用一律不执行；通过 `maxSteps` 与 `StepLimitError` 限制失控循环并在步上下文中暴露 `maxSteps`/`remainingSteps`/`elapsedMs`；助手消息携带 `provider`/`modelId` 来源归属；只要 `cacheRetention !== 'none'`，`AgentController` 与 `runModelLoop` 均保留 `tools` 声明并附加可协商 `toolChoice: 'none'`；`ModelStepRetry` 守卫 `Retry-After` 上限；`RepeatedToolFailures` 在 20 条滑窗内执行 3 告警/5 禁权振荡升级并支持目标作用域清除；并行工具批次在每个工具结算时实时上报完成事件，历史重放仍严格按模型提交顺序排列 `tool-result`。
- **结构化执行事实、有界文本与类型化遥测**：`ToolExecutionTrace` 携带可选 `details`（`JsonValue`）、`errorKind`（`'validation' | 'denied' | 'blocked' | 'aborted' | 'not_found' | 'execution'`）与单调耗时 `durationMs`；`ExecutionJournal.recordContinuationPrompt` 持久化非终止续接提示；`TextGeneration` 提供独立 `maxReasoningChars` 与可选 `telemetry`/`onUsage`（观测时自动开启 `collectPerformanceMetrics: true`）；`TelemetryContext` 记录对齐的缓存覆盖率计数与纯无重试 TTFT，同时兼容 AI SDK `UIMessageChunk`。
- **有状态 L1 控制器（`createAgentController` + `AgentHistoryPort`）**：围绕 `runModelLoop` 提供单飞并发锁、外部 `AgentHistoryPort` 组合（供 L2/L3 Harness 直接复用，零重复队列/转向/取消循环）、`prompt()`、`continue()`、`steer()`、`followUp()`、`abort()`、`subscribe()`、`reset()` 与 `waitForIdle()`。

### 3. 可插拔工具、信任分层提示词与类型化扩展（`@mico/coding-agent`）

- **可插拔 `Operations`、缓存安全工具门禁与并发安全**：内置工作区工具（`createWorkspaceTools` 支持 `ToolProfile`：`'minimal' | 'read-only' | 'standard' | 'full'`）通过 `WorkspaceOperations` 注入自定义操作后端（`ReadOperations`、`WriteOperations`、`EditOperations`、`BashOperations`、`SearchOperations`）。`setActiveTools()` 默认冻结 Token-0 提示词与工具声明前缀并改由运行时拦截激活态，规范化 `withFileMutationQueue` 对同一规范路径的并发写入/编辑自动串行化。
- **高保真编辑、TS 语法检查与沙箱 Shell**：`Edit` 保留 UTF-8 BOM 与未触及行的换行符，优先精确匹配并在失败时执行保守模糊回退（`findEditMatches`），在结构化 `details` 中产出窗口化统一 diff（`generateWindowedDiff`），且 `Edit` 与 `Write` 均对 `.ts/.mts/.cts`（`stripTypeScriptTypes`）与 `.js/.mjs/.cjs` 执行零依赖 Node 22 语法检查。`Bash` 使用经 `scrubbedParentEnv` 净化的非登录 `-c` Shell、跨平台系统沙箱（`sandbox: 'seatbelt' | 'bwrap' | 'auto'` + `deniedReadPaths` + 运行器故障与权限拒绝分离）、Unix 独立进程组以及受 Pi 启发的 `waitForChildProcess` 100 ms 动态退出后管道空闲宽限。
- **信任分层系统提示词、Ring-1 前缀锚定与来源归属用户上下文**：`buildSystemPrompt` 仅按当前启用工具动态拼装确定性系统区块——`'minimal'`（`identity`、`tools`、`guidelines`，< 600 个估算 token）与 `'standard'`（`identity`、`evidence`、`working_method`、`recovery`、`tools`，按需叠加 `mcp`、`skills`、`memory` 策略区块及自定义区块）。不可信的仓库 `AGENTS.md` 指导与技能发现摘要绝不进入系统提示词，而是通过 `buildAttributedContextMessages` 严格以来源归属的 `role: 'user'` 消息注入，并在 L4 `context.ts` 中将静态 Ring-1 工作区上下文（`AGENTS.md`、`SkillCatalog`、MCP 提示）跨回合锚定在 `System` 之后、`User1` 之前。
- **统一 `ToolInterceptors`、类型化扩展 API 与加固中间件**：通过 `defineExtension` 注册 9 个生命周期钩子（含首个决策短路的 `onAfterModelStep`）、自定义 Zod 工具（`registerTool`）和命名提示词区块（`registerPromptSection`），并通过 `ExtensionRunner.toToolInterceptors()` 直接对接 `ToolRegistry` 的协作式 `hookTimeoutMs` 超时与 fail-closed `onToolCall`。内置中间件进一步加固了 `VerificationGate`（引号感知 `splitShellSegments`、直接 `node *.test.*`、`hasMaskedExitCode`/空操作守卫与围栏代码感知的引用检查）、`SpecCritic`（路径策略基线检查 + 中止联动）与 `ReasoningSandwich`（预算模式守卫 + 验证失败升级）。

### 4. 树状会话、影子 Git 回溯与共享热缓存压缩（`@mico/coding-agent`）

- **只追加 `SessionTree`、LCA 教训与影子 Git `WorkspaceSnapshotStore`**：以 `id`/`parentId` 记录 `message`、`compaction`、`branch_summary`、`context_edit`、`label`、`metadata` 节点，支持原地 `branch()`、LCA `collectAbandonedBranch` / `branchWithSummary` 死胡同教训注入、非破坏性 `appendContextEdit` 与规范化重放投影（`buildReplayMessages`）。内置 `InMemorySessionStore`、回滚安全 `JsonlSessionStore` 以及隔离影子 Git `WorkspaceSnapshotStore`（`GIT_INDEX_FILE` + 裸仓库 + 禁用 hooks/filters，支持 >1 MiB/权限位/符号链接并带内存回退），支撑原子 `checkpointWorkspace()` / `rewindWorkspace()`。
- **安全切点、128K 热缓存摘要器、校验型钉死与文件操作连续性**：`findSafeCutPoint` 绝不落在 `tool` 结果消息上，保证调用与结果成对完整。L3 `createWorkspaceHarness` 与 L4 `SessionCompactor`（含 `CodingAgent` 接入的 `onBeforeCompact`/`onAfterCompact` 扩展钩子）共用 `generateCompactionSummary`（`packages/coding-agent/src/context/compaction/summarizer.ts`），将热缓存压缩解锁至 128K token / 模型窗口上限并对齐实时 `LocalContextSnapshot` 前缀与 `compaction` 遥测 Span。`extractPinnedConstraints` 仅接受已校验检查点重放消息中的 `<pinned-constraints>` XML（阻断 Compaction-Eviction 注入），累积文件操作延续传递 `<read-files>` 与 `<modified-files>`，且正文截断始终保全两类元数据区块。

## Pi v1.10.0 设计理念与 Mico 桌面安全保证对照

| 维度 | 吸收的 Pi v1.10.0 理念 | Mico 的本土化适配与桌面安全保证 |
| --- | --- | --- |
| **Provider 传输** | 跨 Provider 消息转换、Prompt Caching、完整用量会计、Faux Provider | 保持 Mico **零第三方 SDK、零 Node 依赖**的 HTTP/SSE 适配器（基于 `fetch`），统一通过 `transformMessages`（孤儿调用/结果清理 + 哈希化 `clampPromptCacheKey`）、单特性隔离协商（`cacheControlTtl`、`promptCacheRetention`、`reasoningEncryptedContent`）、Anthropic 相邻 `user` 合并与自适应 `'xhigh' → 'high'` 降档、不保留原始上游报错正文的 `ProviderError`（可重试 `overloaded_error`、不可重试 429 配额），以及 `createFauxChatProvider`。 |
| **工具基底与提示词** | 4 工具默认基底（`read`、`write`、`edit`、`bash`）+ 工具驱动精简提示词 | 落地为 L2 `createMinimalHarness`（`toolProfile: 'minimal'`、`promptPreset: 'minimal'`、缓存安全 `setActiveTools()`）；L3/L4 同时保留 `read-only`、`standard` 与 `full` 配置档（含 `RunToolProgram`、`DelegateResearch` 共享缓存前缀/持久提醒/`TurnObservations`、`ReadToolResult`、技能、记忆与 MCP）。 |
| **编辑与命令可靠性** | 模糊匹配回退、BOM/CRLF 保留、统一 diff 输出、Unix 进程组终止与退出后管道宽限 | 落地于 `packages/coding-agent/src/tools/filesystem/edit-diff.ts`、`edit-tool.ts`、`syntax-check.ts`（零依赖 Node 22 `.ts/.mts/.cts` 语法检查）与 `createLocalBashOperations`（`scrubbedParentEnv`、跨平台 `seatbelt`/`bwrap`/`auto` + `deniedReadPaths`、受 Pi 启发的 `waitForChildProcess` 100 ms 空闲宽限），同时叠加规范化 `withFileMutationQueue`、扩展受保护构建/配置路径、可选 `autoAllowSafeCommands`/`blockDangerousCommands`/`protectSensitiveReads` 与审批后目标复核。 |
| **扩展钩子** | 工具/上下文/压缩生命周期钩子与自定义工具 | 以类型化 `ExtensionRunner` 实现钩子超时、首个决策短路 `runAfterModelStep` 与 **`onToolCall` fail-closed**；扩展只可收紧（`block`、`ask`、`modify`），绝不能绕过 Mico 的权限模式、`rememberDenials` 或桌面窗口级审批对话框。 |
| **树状会话与切点压缩** | 只追加 JSONL `SessionTree`、原地分支、切点自动压缩与 `<read-files>` / `<modified-files>` | L3 `createWorkspaceHarness` 完整支持 `SessionTree`、`JsonlSessionStore`、LCA `collectAbandonedBranch`/`branchWithSummary`、影子 Git `WorkspaceSnapshotStore` 回溯与 128K/窗口热缓存手动/回合内自动压缩（含仅校验来源 `<pinned-constraints>`）；L4 桌面端共用 `generateCompactionSummary` 并接入热缓存与 `<read-files>` / `<modified-files>`，同时保持事务性 SQLite `SessionEventLog`、预写式 `ExecutionJournal`、已结算边界压缩以及未知工具结果阻断恢复的安全保证。 |
| **诊断与执行轨迹** | 结构化工具 `details` 与类型化生命周期事件 | `ToolExecutionTrace` 携带 `details`、`errorKind` 与 `durationMs`；`TelemetryContext` 上报对齐缓存覆盖率计数、纯无重试 TTFT 与 `compaction` Span；`SessionToolJournal` 持久化 `cacheWriteTokens` 与 `StoredToolTrace`，`getSessionDiagnostics` 与 `getSessionCacheDiagnostics` 提供无正文的运行与缓存诊断且绝不暴露提示词或输出正文。 |

## Mini Harness 演进路线图（阶段 A → 阶段 B → 阶段 C）

![渐进式 Mini Harness 演进路线图（阶段 A → B → C）](diagrams/harness/05-mini-harness-roadmap.zh-CN.svg)

*三阶段演进路线图：串联已落地的 L0–L5 基座（阶段 A）、近期隔离/交互/可观测/子代理升级（阶段 B）以及远期前沿自治探索（阶段 C）。详细验证依据与开放验收项见 [harness-evaluation.zh-CN.md](harness-evaluation.zh-CN.md#待实现能力与验收标准)。*

### 阶段 A（已落地）— 基座

全部六层地基（L0–L5）已落地，持续由 `pnpm lint`、`pnpm typecheck`、`pnpm test:lint`、`pnpm test`、`pnpm test:coverage`、`pnpm build` 与 `node scripts/lint/architecture.mjs` 守卫（当前验证口径见 [harness-evaluation.zh-CN.md](harness-evaluation.zh-CN.md) 与 [testing.md](testing.md#coverage-gate)）：

| 里程碑 | 已交付原语 | 验证覆盖范围 |
| --- | --- | --- |
| **L0 + L1 协议基座与核心循环** | 零 Node 依赖四大适配器（只读 `provider`/`modelId`/`isAdaptiveThinking`）、`transformMessages`（孤立 `tool-result` 清理与哈希化 `clampPromptCacheKey`）、单特性隔离 `request-negotiator`（`cacheControlTtl`/`promptCacheRetention`/`reasoningEncryptedContent`）、Anthropic 相邻 `user` 合并与 `'xhigh' → 'high'` 降档、Ollama `toolChoice: 'none'` 省略工具、Responses `reasoning.encrypted_content` 与不完整工具续传剥离、可重试 `overloaded_error` 与不可重试 429 配额、`createFauxChatProvider`；零 Node 依赖 `runModelLoop`/`createAgentController`（缓存保活 `toolChoice: 'none'`、助手来源归属、3 告警/5 禁权振荡 `RepeatedToolFailures` + 目标作用域清除、`Retry-After` 上限守卫、`TextGeneration` 遥测/`maxReasoningChars`、`maxSteps`/`remainingSteps`/`elapsedMs` 步上下文、`ExecutionJournal.recordContinuationPrompt` 与纯无重试 TTFT） | `@mico/ai-providers` 与 `@mico/agent-core` 套件 |
| **L2 极简编程 Harness** | `createMinimalHarness`、4 工具 `minimal` 配置档（`Read`/`Write`/`Edit`/`Bash`）、缓存安全 `setActiveTools()`、< 600 token `promptPreset: 'minimal'`、可注入 `WorkspaceOperations`、规范化 `withFileMutationQueue`、支持容错匹配/原子多段 `additional_edits`/零依赖 Node 22 `.ts/.mts/.cts` 语法检查的 `Edit`/`Write`、`scrubbedParentEnv` + 跨平台 `seatbelt`/`bwrap`/`auto` + `deniedReadPaths` + 100 ms `waitForChildProcess` 管道空闲宽限 `Bash`、扩展受保护构建/配置路径、加固 `classifyBashCommandIntent` + 可选权限路由、改写后 `executeBatch` 重分批 | `@mico/coding-agent` 工具与 Harness 套件 |
| **L3 可扩展工作区 Harness** | `createWorkspaceHarness`、支持 LCA `collectAbandonedBranch`/`branchWithSummary` 的只追加 `SessionTree`、隔离影子 Git `WorkspaceSnapshotStore`（+ 内存回退）、回滚安全 `JsonlSessionStore`、`buildReplayBindings`（自动剥离检查点前 OpenAI Responses 续传 ID）、失败关闭 9 钩子 `ExtensionRunner`（首个决策短路 `runAfterModelStep`）、加固 `VerificationGate`/`SpecCritic`/`ReasoningSandwich`、`AGENTS.md`/技能自动发现、`findSafeCutPoint` 与 128K/窗口热缓存压缩（对齐 `LocalContextSnapshot`、`compaction` 遥测 Span、仅校验来源 `<pinned-constraints>` 及跨多轮 `<read-files>`/`<modified-files>` 延续） | `@mico/coding-agent` 会话、扩展与压缩套件 |
| **L4 桌面端对齐与诊断** | `CodingAgent` 选项对齐、Ring-1 静态前缀锚定（`context.ts`）+ 会话级 `TurnObservations`/`lastStepAtMs` + 确定性 `${toolCallId}:${contentHash}` 锁存、桌面 `SessionCompactor` 热缓存接线、异步 `ReadTaskProgress` PlanFence 时效、`DelegateResearch` 共享缓存前缀与持久提醒、加固池化 MCP（请求头清理、有界 `terminateSession()` + 异步关停排空、`list_changed`、可取消队列、调用前重连 1 次、缓存化 Ajv + `isMcpInputSchemaDeclarable()`）、记忆防投毒（`assertSafeMemoryWrite`）、`evidencePaths` SHA-256 过时检测、统一缩写/CJK BM25 召回 + `<` 转义、POSIX `0o600` JSON 权限、`getSessionDiagnostics` + `getSessionCacheDiagnostics`，以及 RCEM `architecture/process-imports` + L0 零 `node:*` + 内部包 DAG 守卫 | 应用主进程（`src/main/ai`）、`@mico/ui`、架构规则与 Electron E2E 套件 |
| **L5 确定性测试 Harness** | `createTestHarness` 集成隔离临时目录、预置文件、`createFauxChatProvider`（前缀缓存模拟）、全量 `AgentEvent`/`ToolExecutionTrace` 录制与确定性 `cleanup()` | 零外网覆盖 L0–L3 契约行为测试 |

### 阶段 B — 近期 Mini Harness 演进

四项聚焦演进直接构建在阶段 A 既有接缝之上，不破坏现有契约：

| 里程碑 | 归属接缝 | 设计目标 | 明确验收门槛 |
| --- | --- | --- | --- |
| **1. 真虚拟化与沙箱 `WorkspaceOperations`** | `packages/coding-agent/src/tools/path-policy.ts`、`packages/coding-agent/src/tools/operations/index.ts`、`packages/coding-agent/src/tools/filesystem/file-mutation-queue.ts` | 在已落地的跨平台系统沙箱（`tools/operations/` 中 `sandbox: 'seatbelt' \| 'bwrap' \| 'auto'`，含 `failClosed`、`deniedReadPaths` 与 `scrubbedParentEnv`）基础上，将 `Read`、`Edit`、`Write` 与 `authorizeTool` 中的路径规范化从宿主机 `fs.realpath` 解耦，使自定义 `WorkspaceOperations` 无需宿主机真实文件即可支持内存 VFS 或容器沙箱。 | 完整 `Read`/`Edit`/`Write`/`authorizeTool` 测试矩阵在纯内存 VFS 上零宿主文件系统访问通过，同时在虚拟与系统沙箱中等同保持审批后 `target.revalidate()` TOCTOU 不变量。 |
| **2. 桌面 L4 可选步间压缩与会话树分支 UI** | `packages/coding-agent/src/session/session-tree.ts`、`packages/coding-agent/src/runtime/turn/executor.ts`、`src/main/ai/session/sqlite-session-store.ts` | 将 L3 的安全切点自动压缩与无损 `SessionTree` 分支、书签标签与分支摘要，通过纯契约 `@mico/coding-agent/contracts` IPC 引入 Electron SQLite 与 Looseleaf 桌面 UI。 | 提供显式可选 UI 开关，通过回合内摘要中断与崩溃恢复测试、写操作单次执行验证、保留原始工具回执，且不削弱 SQLite 未知工具结果恢复门禁。 |
| **3. 零 ALS 类型化可观测契约（`TelemetryContext`）** *（已落地）* | `packages/agent-core/src/telemetry.ts`、`packages/agent-core/src/loop/model-loop.ts`、`packages/agent-core/src/text-generation.ts`、`packages/coding-agent/src/harness/controller.ts` | 显式回调作用域 Span（`turn`、`model_step`、`tool_execution`、`compaction`/`text_generation`）、父子 Span Link、纯无重试 TTFT 与步耗/工具耗时，以及无正文 `NullableUsageSummary`（`complete \| partial \| missing`，含对齐缓存覆盖率计数并严格分离 `null` 与 `0`），零 `AsyncLocalStorage`，贯穿 L0–L5 使用。 | **已落地并通过验证**：`@mico/ai-providers` 与 `@mico/agent-core` 保持 100% 零 Node 内置依赖（`architecture/process-imports` 全绿），隐私测试断言零提示词/参数/输出正文泄漏，异常与超步时 Span 安全关闭，且 `ModelLoop`/`TextGeneration` 在挂载遥测或用量回调时自动开启 `collectPerformanceMetrics: true`。 |
| **4. 可编程 Subagent 原语** | `packages/coding-agent/src/tools/delegate-research-tool.ts`、`packages/coding-agent/src/harness/minimal.ts`、`packages/coding-agent/src/tools/registry.ts` | 超越只读 `DelegateResearch`，基于 `createMinimalHarness` + `withActiveTools()` 抽象可配置子 Harness（自定义提示词预设、工具配置档、模型选择、预算上限与流式子事件）。 | 通过 `createTestHarness` 确定性验证步数、工具调用次数、输入 Token、序列化字节与超时硬上限，并验证父子取消传播与结算等待。 |

### 阶段 C — 前沿自治 Harness 地平线

前沿能力均要求先建立量化基线、经轨迹驱动的配对 A/B 验证并通过严格安全门槛后再落地（吸收 [Awesome Harness Engineering](https://github.com/ai-boost/awesome-harness-engineering) 2025–2026 一手实证与反模式教训）：

| 里程碑 | 依赖基础 | 前沿能力 | 明确验收门槛 |
| --- | --- | --- | --- |
| **1. Worktree 隔离可写 Worker** *（下一阶段）* | 虚拟 `WorkspaceOperations`、`authorizeTool`、`packages/coding-agent/src/tools/filesystem/edit-diff.ts` | 为每个写 Worker 分配锁定基准 SHA 的独立 git worktree（`git worktree add --detach`）、将编排器与凭据严格置于沙箱外（保护 MCP/钩子配置只读）、显式权限与出网边界、窗口化 diff 预览、可审阅 Patch 提案、基于 Git 2.38+ `git merge-tree --write-tree` 的零修改内存三路冲突探测，以及落地前在临时工作树中执行虚拟合并树编译与测试验证。 | 两个并发 Worker 编辑同一文件时各自产出可审阅补丁提案且不触碰用户未提交工作树；`git merge-tree --write-tree` 不改写主索引即可检出文本冲突；Shell 与网络权限边界保持显式约束与审批；须在配对 A/B 评测中相对单代理对照组证明并行收益足以覆盖多代理 1.5–3.3× Token 税（`Carpool` 纪律）。 |
| **2. 配对 A/B Harness 评测套件** *（已落地）* | `createTestHarness`、`TelemetryContext`、`FauxChatProvider`、`createFrontierHarnessExtensions` | 真实双协议（`anthropic-compatible` 与 `openai-compatible`）配对 A/B 基准框架（`packages/coding-agent/src/eval/`、`pnpm eval`），与离线契约单测严格分离，内置 AB/BA 交替编排、单次独立 `sessionId` 防缓存串扰、19 个多文件预植缺陷种子仓库（10 个核心、3 个 `long-horizon-cache`、2 个 5 轮 `compaction-cliff`、2 个 `multi-turn-cache`、2 个 `security-injection`）、强制负对照门禁、防篡改只读隐藏测试评分器、Change Hygiene（`readonlyPaths`、符号链接、扩展残留模式）、`trajectoryAssertions` 与 `luckyPass` 归因、压缩遥测及 Step-2+ / Cross-Turn Step-1 PCHR、场景聚类多重复统计、`context_overflow` 分离、协议感知 `--pricing`、Exact McNemar + 配对符号翻转置换检验 + Bootstrap 95% 置信区间 + Hodges–Lehmann 估计，以及 `null` 与 `0` 严格分离的用量口径。 | **已落地并完成真实双协议实测**：19/19 种子仓库负对照全部失败（证明门禁有效）；每次 Harness 优化均须在 `.env` 真实端点上以 AB/BA 配对评测验证净收益（零测试篡改、全量透明计入 Token 与延迟）。实测结果与已否决方案见[评测报告](harness-evaluation.zh-CN.md#配对-ab-harness-评测)。 |
| **3. 语义记忆整合** *（下一阶段）* | `packages/coding-agent/src/memory/schema.ts`、`src/main/ai/memory/safety.ts`、`src/main/ai/memory/evidence.ts`、`src/main/ai/memory/recall.ts`、`SessionTree` | 在已落地的写路径防投毒（`assertSafeMemoryWrite`）、`evidencePaths` SHA-256 过时检测、统一缩写/CJK BM25 召回与 `<` 转义及 POSIX `0o600` 原子 JSON 存储基础上，引入离线/后台跨会话经验蒸馏与混合语义检索、双时态有效性墓碑（`valid_from`/`valid_to`）和严格跨项目作用域隔离。绝不以向量 RAG 替代实时源码的确定性 `rg`/`glob` 检索。 | 在配对 A/B 基准上证明同义改写召回超越现有统一缩写/CJK BM25 基线，同时不退化准确率、修改/删除/墓碑标记新鲜度、代码重构后的 `evidencePaths` 过时失效识别、跨项目隔离、写路径防投毒（`arXiv:2609.13889`）以及持久化写入/遗忘的显式用户授权。 |
| **4. 持久化挂起任务与目标调度器** *（下一阶段）* | `SqliteSessionStore`、`packages/coding-agent/src/tools/task-progress-tool.ts`、`JsonlSessionStore` | 面向长周期目标及 Webhook/审批等待的检查点挂起/信号唤醒/恢复阶段，融合 Pi Durable **Effect Sandwich**（持久化意图 → 执行 → 持久化结果）、确定性幂等键 + 本地 WAL 动作账本 + 崩溃后目标态对账（`arXiv:2611.23353`）、对齐的上下文+工作区快照（`AgentRewind`）、跨重启持久化的单调安全预算，以及跨 `--resume` 禁止静默继承旧会话权限。 | 具备崩溃安全重启身份校验、崩溃+重放故障注入下零重复副作用、跨重启生效的墙钟/步数/Token/恢复次数硬上限、跨进程重启重新校验授权，且遇到未知工具副作用时绝不自动续跑。 |

> **Harness 过期清理纪律（`HARNESS_CHECKLIST` 与 `FreeHand arXiv:2612.02442`）**：每项 Harness 中间件均需明确记录“存在原因与退出条件”。底层结构化 ACI 与安全边界永久保留（`resolveWorkspacePath`、`authorizeTool`、`ExecutionJournal`、`TelemetryContext`），而面向特定模型代际的提示词或过程门禁须随更强模型发布定期重跑配对 A/B 消融，一旦基线在更低延迟与成本下追平即及时下线，防止 Harness 腐化。

### 架构视图评估

当前 Archify 图集已经覆盖从系统上下文到协议细节的主要执行架构。桌面总图作为容器与组件导航视图。系统上下文图明确用户、工作区、配置中的 Provider、已审核 MCP 服务和 Electron 运行环境。持久化回合图明确准入、压缩、检查点固定、分发前写入意图日志、发布前完成结算、重启恢复和关停排空。

最重要的设计取舍记录在 [ADR 索引](adr/README.md) 中，涵盖类型化 IPC 边界、持久化日志与重放、分层宿主、Provider 归一化、前缀不可变上下文以及宿主拥有的副作用治理。图集聚焦行为和归属，ADR 保存动机、拒绝方案与后果。

当前视图集对执行和恢复已经足够完整。部署图和 SQLite ERD 可以等打包边界与数据库演进稳定后再增加，避免产生新的长期维护入口。

### Archify 系统图与工作流

[System context](diagrams/mico-system-context.html) · [Durable turn and recovery](diagrams/mico-durability-recovery.html) · [AI Providers](diagrams/mico-ai-providers.html) · [Chat Completions stream](diagrams/mico-provider-stream.html) · [Tool execution and recovery](diagrams/mico-tool-execution.html) · [All diagram sources](diagrams/archify/)

[系统上下文](diagrams/archify/mico-system-context.json)、[系统总览](diagrams/archify/mico-architecture.json)、[Coding Agent 模块图](diagrams/archify/mico-coding-agent.json)、[持久化回合与恢复](diagrams/archify/mico-durability-recovery.json)与[回合工作流](diagrams/archify/mico-runtime-workflow.json)分别维护可编辑的 Archify 图源。每张图导出 HTML 和 SVG，HTML 文件放在同一目录，离线打开时即可在总览与下级视图之间跳转。生成命令与版本见[英文版 Archify 说明](harness-architecture.md#archify-diagrams)。

### 架构图源码与本地校验

全部 5 组双语 SVG 架构图（`docs/diagrams/harness/*.svg` 与 `*.zh-CN.svg`）以及离线[交互式架构浏览器](diagrams/harness-explorer.html)均由 `docs/diagrams/harness/specs/*.json` 结构化规范确定性生成。在仓库根目录运行以下命令可本地校验或重新生成：

```sh
# 校验全部 10 张中英文 SVG 是否与 specs/*.json 一致（去掉 --check 可重新生成）
node scripts/docs/render-harness-diagrams.mjs --check

# 校验离线交互式架构浏览器是否与 specs/*.json 一致（去掉 --check 可重新生成）
node scripts/docs/build-harness-explorer.mjs --check
```
