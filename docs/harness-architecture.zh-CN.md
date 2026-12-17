# 渐进式 Coding Agent Harness 架构设计

[English](harness-architecture.md) · [交互式架构浏览器](diagrams/harness-explorer.html) · [执行指南](agent-harness.zh-CN.md) · [设计原则](design.md) · [评估与验证](harness-evaluation.zh-CN.md)

Mico 将 AI 运行时组织为跨三个工作区包（`@mico/ai-providers`、`@mico/agent-core`、`@mico/coding-agent`）以及 Electron 桌面宿主（`src/main/ai/`）的**渐进式极简到完备 Harness 光谱**。每一层都是自包含、可独立测试、接口紧凑的深度模块，逐层向上叠加能力，而不向底层泄漏宿主细节。

本架构吸收了 [Pi（`@earendil-works/pi-*`）](https://pi.dev) v1.10.0 与前沿 Harness Engineering 的基础实践——极简工具基底、跨 Provider 消息重放规整、Prompt Caching、截断调用防护、可插拔工具操作层、只追加树状会话、切点压缩与文件操作追踪、类型化扩展钩子以及确定性 Faux Provider 测试——同时完整保留 Mico 的零第三方 SDK HTTP 适配器、fail-closed 工具审批策略和 SQLite 桌面持久化保证。

> **交互式视图：** 直接在任意浏览器打开离线[交互式架构浏览器](diagrams/harness-explorer.html)，即可同步浏览全部 5 张 L0–L5 Harness 架构视图，支持中英文即时切换、缩放拖拽、节点源码/符号/不变量卡片查看以及上下游依赖路径追踪。如需查看涵盖 Electron 进程与全工作区包的系统总览及运行时工作流，请打开 Archify 交互图：[系统架构全景](diagrams/mico-architecture.html)（[SVG](diagrams/mico-architecture.svg)）与[运行时执行工作流](diagrams/mico-runtime-workflow.html)（[SVG](diagrams/mico-runtime-workflow.svg)）。

## 分层 Harness 光谱

![L0–L5 渐进式 Harness 光谱与强制包边界](diagrams/harness/01-architecture-spectrum.zh-CN.svg)

*L0–L5 渐进分层栈与正交 L5 验证/边界守护轨（`architecture/process-imports`）静态全景图。打开 [diagrams/harness-explorer.html](diagrams/harness-explorer.html) 可进行交互式源码定位与路径追踪。*

| 层级 | 公开入口 | 所属模块 | 新增能力 | 典型适用场景 |
| --- | --- | --- | --- | --- |
| **L0** | `createChatProvider`、`createFauxChatProvider` | `@mico/ai-providers` | 归一化流式传输、跨 Provider 重放清洗（`transformMessages`）、Prompt Caching、完整 `ProviderUsage`、工具参数 JSON 修复、安全错误分类 | 直接模型传输、协议测试、确定性脚本化后端 |
| **L1** | `runModelLoop`、`createAgentController` | `@mico/agent-core` | 多步模型循环、`maxSteps` / `StepLimitError`、截断工具调用防护、工具完成实时上报、结构化 `ToolExecutionTrace`（`details`/`errorKind`/`durationMs`）、`AgentEvent`、`AgentHistoryPort` 组合、Steering 与 Follow-up 队列 | 无策略聊天循环、轻量子代理、非文件类工具代理 |
| **L2** | `createMinimalHarness` | `@mico/coding-agent` | 精简编程提示词（`buildSystemPrompt` `'minimal'` + 信任分层 `buildAttributedContextMessages`）、`createWorkspaceTools` 配置档（`minimal` = `Read`/`Write`/`Edit`/`Bash`）、统一 `ToolInterceptors`、可插拔 `Operations`、`withFileMutationQueue`、容错 `Edit`、进程组 `Bash` | 无头编程任务、基准测试、聚焦子代理、快速原型验证 |
| **L3** | `createWorkspaceHarness` | `@mico/coding-agent` | 只追加 `SessionTree`（`JsonlSessionStore` / 内存）、类型化 `Extension` 钩子（`toToolInterceptors()`）、`AGENTS.md` 指导、技能、共享 `generateCompactionSummary` 切点 `compact` 与 `autoCompaction` 及文件操作追踪、`branch`/`label`、可选 `ReadToolResult` 索引 | 独立 CLI/SDK 编程会话、自定义工作流、可扩展代理 |
| **L4** | `CodingAgent` + `Conversations` | `@mico/coding-agent` + `src/main/ai` | `SessionStore` 持久化（`InMemorySessionStore` 或事务性 SQLite `SessionRuntimeService` + 索引化 `SessionToolJournal`）、深层 `Models`（单次 JOIN + SHA-256 LRU）、`CodingAgent` 扩展压缩钩子、零 Zod 清单 IPC + `RendererSenderGate`、`PendingApprovalStore`、跟进队列、诊断与关停排空 | Mico 桌面应用与自定义持久宿主 |
| **L5** | `createTestHarness` | `@mico/coding-agent` | 隔离临时目录 + `createFauxChatProvider` + `AgentEvent`/工具轨迹/用量采集、文件辅助方法与 `cleanup()` | 毫秒级 CI 行为测试与 Harness 回归验证 |

### Harness 层级选型决策矩阵

优先选择满足目标保障的最低层级；更高层级的运行时与 Token 开销仅在显式接入时引入。

| 层级 | 运行时体量与 Node/FS 依赖 | 基础提示词 Token 开销 | 持久化模型 | 审批与安全模型 | 扩展与钩子能力 | 典型适用场景 |
| --- | --- | --- | --- | --- | --- | --- |
| **L0** `@mico/ai-providers` | 零第三方大模型 SDK；基于标准 `fetch` 与 SSE/NDJSON（运行时无关） | `0` tokens（由调用方提供系统提示词） | 单次请求无状态；纯函数 `transformMessages` 规整 | 调用方自管；隐私安全 `ProviderError` 不留存上游原始报文；不执行工具 | 端点级 `createRequestNegotiator` 特性试探 | 直接多协议流式传输、协议一致性测试、脚本化 `FauxChatProvider` 后端 |
| **L1** `@mico/agent-core` | 零 Node 内置模块依赖（由 `architecture/process-imports` 强制约束）；纯异步生成器 + `AbortSignal` | `0` tokens（由调用方提供 `systemPrompt`） | `AgentController` 内存 `messages`、外部 `AgentHistoryPort`（供 L2/L3 组合）或调用方自有 `ExecutionJournal` | 无策略循环（通过 `ToolExecutionPort` 接缝解耦）；内置 `maxSteps`、截断调用防护与 `RepeatedToolFailures` | `prepareNextStep`、`onAfterStep`、`onEvent`、`subscribe()`、`steer()`、`followUp()` | 非文件类工具代理、轻量内存聊天控制器、自定义宿主编排循环 |
| **L2** `createMinimalHarness` | Node FS 与 Shell（通过可注入 `WorkspaceOperations` 解耦）；零磁盘自动发现 | `< 600` 估算 tokens（`promptPreset: 'minimal'`，经 `createWorkspaceTools` 装配 4 工具：`Read`/`Write`/`Edit`/`Bash`） | 经 `AgentHistoryPort` 组合的内存 `SessionTree` | `HarnessApprovalPolicy`（`'auto-approve' \| 'deny-all' \| callback`）、`resolveWorkspacePath`、`withFileMutationQueue`、进程组 `Bash` | 可选 `extensions`（`ExtensionRunner.toToolInterceptors()`）、`customTools`、动态 `setActiveTools()` | 无头编程脚本、聚焦子代理、单任务基准评测、极简原型验证 |
| **L3** `createWorkspaceHarness` | Node FS + `AGENTS.md`/技能自动发现（经 `buildAttributedContextMessages` 保持在 `user` 角色）+ 可选 `ReadToolResult` 观测索引 | 按需变化（`minimal` 或 `standard` 预设 + `user` 角色来源归属指导/技能 + 扩展区块） | 只追加 `SessionTree`（内存或回滚安全 `JsonlSessionStore`），支持 `branch()`、`label()`、`context_edit` 与基于共享 `generateCompactionSummary` 的切点 `compact()` | 完整 L2 路径边界、受保护路径与审批后 `target.revalidate()`、fail-closed `onToolCall` + `hookTimeoutMs`、可取消 `beforeCompact` | 完整 9 钩子 `ExtensionRunner` + 自定义 Zod 工具 + 按优先级排序的提示词区块 | 独立 CLI/SDK 编程会话、无损分支探索、长程可扩展工作流 |
| **L4** `CodingAgent` + `src/main/ai` | Electron 主进程/预加载/渲染进程 + SQLite `runtime_events`、深层 `Models`、MCP（`src/main/ai/mcp/index.ts`）、Memory、`DelegateResearch`、`RunToolProgram` | 完整桌面策略 + 作用域记忆召回 + 任务交接 + 按需 MCP/技能目录（默认 48,000 token 预算） | 事务性 SQLite `SessionRuntimeService` + 索引化 `SessionToolJournal` + 共享 `generateCompactionSummary` 的 `SessionCompactor`（或无头 `InMemorySessionStore`） | 窗口级审批（`PendingApprovalStore`）、`RendererSenderGate` 崩溃/导航清理、`rememberDenials`、受保护路径守护、未知工具副作用恢复门禁、优雅关停 `drain()` | `CodingAgentOptions`（含 `onBeforeCompact`/`onAfterCompact` 的 `extensions`、`customTools`、`toolProfile`、`promptPreset`、`operations`、`mcp`、`memories`） | Mico 桌面应用与需要崩溃恢复的多会话耐用宿主 |
| **L5** `createTestHarness` | 隔离临时目录 + `createFauxChatProvider`（零外网访问；默认关闭磁盘自动发现） | 按被测 `minimal`/`standard` 预设决定（默认开启前缀缓存模拟） | 临时目录 `SessionTree` / 可选 `JsonlSessionStore`，结束由 `cleanup()` 回收 | 确定性测试审批策略 + 全量 `AgentEvent`、`ToolExecutionTrace` 与 `errorKind` 录制 | 完整支持在确定性回放中测试 `extensions`、`customTools` 与 `operations` | 毫秒级 CI 回归测试、Harness 行为验收、工具/压缩/缓存断言 |

## 核心原理深度剖析

以下三张原理图逐层拆解贯穿 L0–L4 的核心运行时不变量：执行与安全闸门排序、跨协议重放与缓存数据流，以及只追加会话树与安全切点压缩。

### 执行流水线与安全闸门

![Turn 生命周期、失败关闭安全闸门与工具批处理](diagrams/harness/02-execution-workflow.zh-CN.svg)

每个回合依次穿过四个确定性阶段，严格的操作顺序确保扩展拦截、并发调度、文件系统校验与持久日志之间互不削弱：

1. **阶段 1 — 准入检查、循环熔断与截断调用防护**：`TurnExecutor` 先通过 `previewTurn` 预估预算，超限时最多执行一次有界预压缩 `compactPendingContext`（压缩后仍超限则抛出 `ContextBudgetExceeded` 拒绝入队），通过后经 `beginTurn` 落库固定配置。在 `@mico/agent-core` 内，`runModelLoop` 强制执行 `maxSteps` 上限（超限抛出 `StepLimitError`），在副作用发生前通过 `ModelStepRetry` 对瞬态服务商错误做退避重试，并用 `RepeatedToolFailures` 熔断反复全败的相同调用批次。当响应以 `finishReason === 'length'` 结束时，**截断工具调用防护**会直接阻断所有半成品工具调用并注入可重试的合成错误结果，且最多自动续写 `MAX_OUTPUT_TOKEN_RECOVERIES`（1 次），再次截断则抛出 `OutputTokenLimitError`。
2. **阶段 2 — 严格的失败关闭安全闸门排序**：
   - **失败关闭 `beforeToolCall`（`ExtensionRunner.toToolInterceptors()` + `ToolRegistry`）**：扩展通过 `toToolInterceptors()` 直接对接 `ToolRegistry` 的统一 `ToolInterceptors` 契约（无多余桥接层）。每个扩展收到 `structuredClone(input)` 深拷贝以防篡改共享状态；钩子按注册顺序在 `ToolRegistry` 协作式 deadline `AbortSignal`（`hookTimeoutMs`，默认 10 秒）下求值 `allow | modify | ask | block`，任何抛出异常或超时都会通知 `onError` 并立即返回 `action: 'block'`。
   - **改写后并发安全重分批（`ToolRegistry.executeBatch`）**：`partitionResolvedCalls` 在 `beforeToolCall` 完成入参改写**之后**才重新评估 `isConcurrencySafe`。如果某个扩展把只读调用改写为非安全操作，该调用会立即拆出到串行批次，绝不与相邻只读操作并发执行。
   - **规范路径边界、审批与 TOCTOU 复核（`resolveWorkspacePath` + `authorizeTool` + `target.revalidate()`）**：路径校验逐段比对规范 `realpath`（覆盖悬空符号链接与 `..` 穿越）以阻断工作区逃逸；`authorizeTool` 统一执行权限模式、受保护路径守护（`AGENTS.md`、已注册技能目录）与本轮拒绝记忆 `rememberDenials`，而桌面渲染进程通过 `PendingApprovalStore`（`usePendingApprovals`）直接订阅实时审批队列，避免重扫消息列表；在用户审批等待结束后，工具写入前必须通过 `target.revalidate()` 复核规范目标身份未发生替换。
3. **阶段 3 — 受控写执行与实时日志结算**：`withFileMutationQueue` 对指向同一规范路径的并发写/编辑严格串行排队，同时不阻塞其他文件的并发修改。`createLocalBashOperations` 在 Unix 平台使用独立进程组（`detached: true`），超时或取消时通过 `terminateProcessTree` 终止整棵进程树（Unix 向 `-pid` 先发 `SIGTERM` 再发 `SIGKILL`；Windows 调用 `taskkill /t`）。工具完成后立即执行后置钩子 `ExtensionRunner.runToolResult`（钩子出错时降级为告警而不丢失已产生的真实输出），并**逐个工具实时触发** `onExecutionStarted` / `onExecutionSettled` 落盘到 `ExecutionJournal` / 索引化 `SessionToolJournal`（基于 `SessionEventLog` 的 O(1)/O(K) 查询）——而回放给模型的 `tool-result` 片段仍严格保持助手提交顺序。持久化写入失败直接向上抛出，绝不伪造工具执行错误；若出现已开始但未结算的副作用，桌面端将激活未知结果恢复门禁。
4. **阶段 4 — 转向快照提交、步间准备与追问收尾**：`getSteering()` 采用先快照后 `apply()` 的提交机制，仅在下一步模型请求准入时提交一次，确保瞬态重试不丢失中途用户纠正。`prepareNextStep`、`onAfterStep`、`runBeforeModelStep` 与 `runTransformContext` 支持回合内切点压缩（L3）或提前体面终止循环（`action: 'stop'`），最终由 `followUpQueue`、`runAfterTurn` 与 `TurnDisplayAssembler` 完成回合收尾。在桌面宿主中，`RendererSenderGate` 对每个窗口一次性注册监听，并在 `render-process-gone`、跨文档 `did-start-navigation` 或 `destroyed` 时统一中止在途回合与压缩任务。

### 跨协议重放、预算裁剪与提示词缓存

![重放投影、跨协议归一化、预算裁剪与提示词缓存数据流](diagrams/harness/03-replay-dataflow.zh-CN.svg)

Mico 将磁盘上的**不可变持久事实**与发往模型的**单次请求投影**严格分层，既支持会话中途无缝切换模型与厂商，又能最大化跨步提示词缓存命中率：

1. **重放投影与跨协议消息清洗**：`SessionTree` JSONL 与 SQLite `runtime_events`（`SessionEventLog` + 索引化 O(1)/O(K) `SessionToolJournal`）永久保留完整原始事实，绝不被预算裁剪篡改。`buildReplayBindings` / `getSessionReplay`（依托共享的 `packages/coding-agent/src/context/provider-messages.ts`）从最新压缩节点或检查点向后投影活动历史，并**剥离检查点之前的 OpenAI Responses `responseId` 续传锚点**（防止 `previous_response_id` 隐式带回已被压缩覆盖的历史前缀），同时保留带签名的推理元数据与非破坏性 `context_edit` 覆盖层。随后 `transformMessages` 在所有适配器序列化前执行统一清洗：跨模型/跨厂商剥离异源推理块与续传标识、为孤立 `tool-call` 补齐合成错误 `tool-result`，并按协议上限（40 或 64 字符）确定性哈希收敛 `toolCallId` 且零冲突。
2. **单次请求预算裁剪与句柄按需回读**：`prepareTurnInput`（`packages/coding-agent/src/context/provider-input.ts`）仅在请求副本上应用预算策略。`TurnObservations` 在首次入队时按 32 KiB 定型符合条件的观察，用 SHA-256 24 位十六进制句柄将后续重复大输出前向折叠为 128 字节预览，并在空闲 TTL 清理或约 75% 水位锯齿批驱逐后经 `latchBudget` 单调锁存缩小后的上限，防止后续热步反向膨胀旧预览击穿缓存前缀；预算更紧张时优先将已成功结算的 `Write`/`Edit` 入参归档为不可执行的 `archivedArguments` 引用，把上下文留给最新证据。模型可通过 `ReadToolResult` 按句柄、字面量 `find` 与 UTF-16 代理对安全边界（`splitsPair`）分页取回被省略原文，且严格限定于本轮尝试索引，不重复执行原工具。
3. **无缓存污染的特性试探协商（`request-negotiator`）**：面对 HTTP 400/422 响应（显式排除 `responseHasContextOverflow` 上下文溢出），`createRequestNegotiator` 会试探降级可选协议特性（`toolChoiceNone`、`cacheControl`、`promptCacheKey`、`streamOptions`、`thinkingDisabled` 以及自适应/预算思考切换）。关键不变量在于优先剥离 `toolChoiceNone` 再触及缓存特性，且**所有特性禁用都先以单次试探态运行，仅在 2xx 重试成功后才提交固化**，彻底杜绝因 `tool_choice` 差异或无关思考参数报错而误禁用提示词缓存的污染问题。
4. **四大协议适配器、完结守卫与统一用量统计**：
   - **`anthropic-compatible`**：自动挂载最多 4 断点 `cache_control`（`tools[last]`、`system` 与最近两轮有效用户/工具结果消息），支持可协商的 `tool_choice: { type: 'none' }` 与 `x-session-id` 亲和头，原样回传 `thinking` 签名与 `redacted_thinking` 密文块，并支持 `x-api-key` / Bearer 双鉴权回退。
   - **`openai-responses`**：支持 `output_text`、多段 `encrypted_content`、带 `instructions` 重传的增量 `previous_response_id`、按 Unicode 截断的 `prompt_cache_key`，并将 `cacheRetention: 'long'` 映射为 `prompt_cache_retention: '24h'`。
   - **`openai-compatible`**：同时提取 `reasoning_content` 与标签式思考片段，容忍网关异构流（空 delta、缺省工具索引、字符串错误），并独立协商 `stream_options` 与 `prompt_cache_key`。
   - **`ollama`**：原生 NDJSON 流式解析（`parseNdjson`），保留用户自定义请求头，映射 `think` 思考强度，并基于 `prompt_eval_count` / `eval_count` 上报本地用量与吞吐。
   - 四个适配器统一经由无环 `create-provider.ts` 工厂挂载的 `withProviderFinish`（未收到终止 `ProviderFinish` 即抛出 `incomplete_stream`）与保守工具参数 JSON 修复输出归一化流，生成统一 `ProviderUsage`（清晰区分未命中 `inputTokens`、缓存命中 `cachedInputTokens` 与缓存写入 `cacheWriteTokens`，经 `addProviderUsage` 跨步累加）与隐私安全 `ProviderError`（`safeProviderFetch`，绝不留存上游原始错误体）。

### 只追加会话树与安全切点压缩

![只追加 SessionTree、JsonlSessionStore 与安全切点压缩](diagrams/harness/04-session-tree-compaction.zh-CN.svg)

L3 `createWorkspaceHarness` 将受 Pi 启发的只追加树状会话与不拆散工具配对的安全切点压缩及跨轮文件记忆有机结合：

1. **同步内存树更新 + 级联回滚安全 JSONL 持久化**：每个 JSONL 文件首行均通过 `SessionTreeHeader`（v1：`id`、`cwd`、`title`、`createdAt`）严格校验，后续只追加条目（`message`、`compaction`、`branch_summary`、`context_edit`、`label`、`metadata`）通过 `id` / `parentId` 构树并对消息做 `structuredClone` 隔离。`branch(entryId)` 仅重指 `leafId` 而绝不删除任何旧节点，允许单文件共存多条分支（`getLeaves()`、`getBranch()`）以及非破坏性 `appendContextEdit` 覆盖（`replacement: null` 在重放中隐藏目标条目但完整保留审计历史）。`JsonlSessionStore` **先同步修改内存 `SessionTree`，再将写盘操作排入串行 `writeQueue`**，确保紧邻调用 `appendMessage()` → `branch()` 立刻观测到精确父子血缘，同时实现首条消息前的懒创建与重新打开缺尾换行文件的自动修复。一旦写盘失败，`persistAppendedEntry` 立即执行级联 `tree[ROLLBACK_ENTRY](entryId, previousLeafId)`，连同引用该节点的子节点、标签、编辑与压缩记录一并回滚，杜绝内存树与磁盘文件状态分裂。
2. **双源水位触发器与永不拆散工具配对切点**：`shouldTriggerCompaction` 取 `max(estimatedTokens, lastReportedInputTokens)`，与 `min(contextWindow - reserveTokens, budgetTokens)` 比较（默认预留 `DEFAULT_COMPACTION_RESERVE_TOKENS = 16,384`）。`findSafeCutPoint` 从末尾反向累加 `keepRecentTokens`，而 `isValidCutPoint` **严格跳过所有 `role === 'tool'` 消息**（若尾部全为工具结果则继续向前寻址），确保保留尾部绝不以孤立工具结果开头。当安全切点落在多步回合中间的 `assistant` 消息上时，`findSafeCutPoint` 标记 `isSplitTurn: true` 并将本轮起始目标单独提取为 `turnPrefix`，避免回合内压缩丢失正在执行的原始用户约束。
3. **共享摘要器、约束钉死与跨多轮文件操作延续**：L3 `createWorkspaceHarness` 与 L4 `SessionCompactor` 共用 `generateCompactionSummary`（`packages/coding-agent/src/context/compaction-summarizer.ts`），优先执行单批热缓存前缀复用（保留 `tools` 并附加可协商 `toolChoice: 'none'` 与有界压缩 `thinkingEffort`），必要时无缝回退到 32,000 token 冷 JSONL 分批流程（最多 4 次溢出减半重试与 64 次请求上限），同时 L3 与 L4 `CodingAgent` 均贯通 `onBeforeCompact` 与 `onAfterCompact` 扩展钩子。每次压缩时，`extractPinnedConstraints` 严格从真实用户消息确定性提取硬性禁令存入不可变 `<pinned-constraints>` 区块（忽略不可信 `tool` 输出与归属指导），`extractFileOperations` 将已修改路径从只读集合提升并写入 `<read-files>` / `<modified-files>` 及 `CompactionTreeEntry` 结构化字段。L3 `createWorkspaceHarness` 同时提供会话树与磁盘原子对齐的 `checkpointWorkspace()` / `rewindWorkspace()`。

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

`CodingAgent` 面向任意 `SessionStore` 协调多轮准入、模型配置、标题生成、审批、实时纠正与优雅关停——无头或嵌入式宿主可直接使用 `InMemorySessionStore`，桌面应用则由 [`Conversations`](../src/main/ai/conversation/conversations.ts) 接入 SQLite `SessionRuntimeService`：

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

各层边界通过包导出与 `architecture/process-imports` 静态规则强制执行（同时检查进程边界、`src/main/ai` 单向编排（含 `src/main/ai/mcp`）以及五条内部包无环 DAG 守卫：`harness !-> conversation`、`skills !-> workspace`、`prompt !-> extensions`、`session-tree`/`jsonl-session-store` `!-> conversation`、`ai-providers !-> index`；见 [design.md](design.md#enforce-boundaries-with-mechanisms-not-vigilance)）：

| 接缝 | 提供方 → 消费方 | 深度模块封装的复杂度 |
| --- | --- | --- |
| `ChatProvider` | `@mico/ai-providers` → `@mico/agent-core` | 位于无环 `create-provider.ts` 之后的四套网络协议（`openai-responses`、`openai-compatible`、`anthropic-compatible`、`ollama`）、SSE 分帧、`transformMessages` 跨协议清洗、保守工具参数 JSON 修复、Prompt Caching 协商、规范化 `ProviderUsage` 与隐私安全 `ProviderError` 分类。 |
| `ToolExecutionPort`、`AgentHistoryPort` 与 `ExecutionJournal` | `@mico/coding-agent` / `src/main/ai` → `@mico/agent-core` | 保证 `@mico/agent-core` 不含任何 Node 内置模块、文件 I/O 或存储依赖；`runModelLoop` 专注无策略循环，由宿主负责审批与预写日志；L2/L3 Harness 通过 `AgentHistoryPort` 直接组合复用 `AgentController`，零重复队列/转向/取消循环。 |
| `WorkspaceOperations` | 宿主 / 测试框架 → 内置工具（`Read`、`Write`、`Edit`、`Bash`、`Glob`、`Grep`） | 将具体文件与 Shell 执行从工具契约中剥离，统一复用 `createWorkspaceTools`、`withFileMutationQueue`、`packages/coding-agent/src/tools/edit-diff.ts`（BOM/CRLF、模糊回退、窗口化 diff）、`packages/coding-agent/src/tools/truncate.ts` 首尾截断以及路径约束与审批后复核。 |
| `Extension` / `ExtensionRunner` 与 `ToolInterceptors` | 扩展 → L2/L3/L4 运行时 | 统一管理类型化生命周期钩子（`onBeforeTurn`、`onAfterTurn`、`onBeforeModelStep`、`onAfterModelStep`、`onTransformContext`、`onToolCall`、`onToolResult`、`onBeforeCompact`、`onAfterCompact`）、自定义 Zod 工具与提示词区块，并通过 `toToolInterceptors()` 直接对接 `ToolRegistry`，提供协作式 `hookTimeoutMs` 与 `onToolCall` fail-closed 保护。 |
| `SessionStore` 与 `SessionTree` | 持久化后端 → `createWorkspaceHarness` / `CodingAgent` | 将回合编排与存储引擎解耦：L2/L3 与无头 L4 使用只追加 `SessionTree`（`JsonlSessionStore`、`InMemorySessionStore`），桌面宿主使用事务性 SQLite `SessionRuntimeService`、索引化 `SessionToolJournal` 与 `SessionEventLog`。 |

## 核心地基设计决策

### 1. 零 SDK Provider 基底与跨 Provider 重放规整（`@mico/ai-providers`）

- **统一消息转换管线（`transformMessages`）**：所有适配器在序列化前共享同一纯函数转换管线——为孤儿 `tool-call` 注入合成错误 `tool-result`、跨模型/跨 Provider 剥离不兼容推理签名，并按目标协议约束清洗映射 `toolCallId` 同时保持调用与结果成对一致。
- **Prompt Caching 与完整用量会计**：`ChatProviderStreamInput` 支持 `cacheRetention`（`'none' | 'short' | 'long'`）、`sessionId` 与 `toolChoice`（`'auto' | 'none'`）。Anthropic 挂载最多 4 断点 `cache_control` 并配备仅成功提交的协商降级（优先剥离 `toolChoiceNone` 再触及缓存特性）；OpenAI 协议透传按 Unicode 截断的 `prompt_cache_key` 与 `x-session-id` 亲和头。四个适配器均上报规范化 `ProviderUsage`（`inputTokens`、`cachedInputTokens`、`cacheWriteTokens`、`outputTokens`、`reasoningTokens`、`totalTokens`）。
- **容错解析与隐私安全错误**：工具参数 JSON 解析在判定 `tool-input-error` 前通过 `repairJsonString` 执行保守修复；`ProviderError` 识别 20+ 家上游上下文溢出模式并排除限流误报，始终不保留原始上游错误文本。
- **一等公民 Faux Provider（`createFauxChatProvider`）**：以真实流式契约支持脚本化静态响应与动态工厂回调、模拟前缀缓存命中、逐片取消检查与完整请求记录。

### 2. 无策略核心循环（`@mico/agent-core`）

- **环境无关边界**：`@mico/agent-core` 严格不依赖 Node 内置模块、文件系统与持久化存储（由 `architecture/process-imports` 规则强制）。
- **硬协议不变量**：绝不原地修改调用方传入的 `messages` 数组；命中 `length` 截断的工具调用一律不执行；通过 `maxSteps` 与 `StepLimitError` 限制失控循环；并行工具批次在每个工具结算时实时上报完成事件，历史重放仍严格按模型提交顺序排列 `tool-result`。
- **结构化执行事实与类型化事件**：`ToolExecutionTrace` 携带可选 `details`（`JsonValue`）、`errorKind`（`'validation' | 'denied' | 'blocked' | 'aborted' | 'not_found' | 'execution'`）与单调耗时 `durationMs`；`onEvent` 提供干净的类型化 `AgentEvent` 流，同时兼容 AI SDK `UIMessageChunk`。
- **有状态 L1 控制器（`createAgentController` + `AgentHistoryPort`）**：围绕 `runModelLoop` 提供单飞并发锁、外部 `AgentHistoryPort` 组合（供 L2/L3 Harness 直接复用，零重复队列/转向/取消循环）、`prompt()`、`continue()`、`steer()`、`followUp()`、`abort()`、`subscribe()`、`reset()` 与 `waitForIdle()`。

### 3. 可插拔工具、信任分层提示词与类型化扩展（`@mico/coding-agent`）

- **可插拔 `Operations` 与并发安全**：内置工作区工具（`createWorkspaceTools` 支持 `ToolProfile`：`'minimal' | 'read-only' | 'standard' | 'full'`）通过 `WorkspaceOperations` 注入自定义操作后端（`ReadOperations`、`WriteOperations`、`EditOperations`、`BashOperations`、`SearchOperations`）。`withFileMutationQueue` 对同一规范路径的并发写入/编辑自动串行化。
- **高保真编辑与进程组清理**：`Edit` 保留 UTF-8 BOM 与未触及行的换行符，优先精确匹配并在失败时执行保守模糊回退（`findEditMatches`），同时在结构化 `details` 中产出窗口化统一 diff（`generateWindowedDiff`）。`Bash` 在 Unix 平台启用独立进程组（`detached: true`），超时或取消时终止整棵进程树。
- **信任分层系统提示词与来源归属用户上下文**：`buildSystemPrompt` 仅按当前启用工具动态拼装确定性系统区块——`'minimal'`（`identity`、`tools`、`guidelines`，< 600 个估算 token）与 `'standard'`（`identity`、`evidence`、`working_method`、`recovery`、`tools`，按需叠加 `mcp`、`skills`、`memory` 策略区块及自定义区块）。不可信的仓库 `AGENTS.md` 指导与技能发现摘要绝不进入系统提示词，而是通过 `buildAttributedContextMessages` 严格以来源归属的 `role: 'user'` 消息注入。
- **统一 `ToolInterceptors` 与类型化扩展 API**：通过 `defineExtension` 注册 9 个生命周期钩子（含用于步后验证门禁的 `onAfterModelStep`）、自定义 Zod 工具（`registerTool`）和命名提示词区块（`registerPromptSection`），并通过 `ExtensionRunner.toToolInterceptors()` 直接对接 `ToolRegistry` 的协作式 `hookTimeoutMs` 超时机制。`onToolCall` 默认 fail-closed：钩子抛错或超时直接阻断执行而非静默放行。

### 4. 树状会话与共享切点压缩（`@mico/coding-agent`）

- **只追加 `SessionTree`**：以 `id`/`parentId` 记录 `message`、`compaction`、`branch_summary`、`context_edit`、`label`、`metadata` 节点，支持原地 `branch()`、非破坏性 `appendContextEdit` 与规范化重放投影（`buildReplayMessages`），内置 `InMemorySessionStore` 与回滚安全的 `JsonlSessionStore`。
- **安全切点、共享摘要器与文件操作连续性**：`findSafeCutPoint` 绝不落在 `tool` 结果消息上，保证调用与结果成对完整。L3 `createWorkspaceHarness` 与 L4 `SessionCompactor`（含 `CodingAgent` 接入的 `onBeforeCompact`/`onAfterCompact` 扩展钩子）共用 `generateCompactionSummary`（`packages/coding-agent/src/context/compaction-summarizer.ts`）；累积文件操作（`extractFileOperations` / `formatFileOperationsSection` / `parseFileOperationsSection`）以 `<read-files>` 与 `<modified-files>` 区块在历次检查点之间延续传递。

## Pi v1.10.0 设计理念与 Mico 桌面安全保证对照

| 维度 | 吸收的 Pi v1.10.0 理念 | Mico 的本土化适配与桌面安全保证 |
| --- | --- | --- |
| **Provider 传输** | 跨 Provider 消息转换、Prompt Caching、完整用量会计、Faux Provider | 保持 Mico **零第三方 SDK** 的 HTTP/SSE 适配器（基于 `fetch`），统一通过 `transformMessages` 清洗、仅成功提交的 Anthropic `cache_control` 协商、OpenAI `prompt_cache_key`、不保留原始上游报错正文的 `ProviderError`，以及 `createFauxChatProvider`。 |
| **工具基底与提示词** | 4 工具默认基底（`read`、`write`、`edit`、`bash`）+ 工具驱动精简提示词 | 落地为 L2 `createMinimalHarness`（`toolProfile: 'minimal'`、`promptPreset: 'minimal'`）；L3/L4 同时保留 `read-only`、`standard` 与 `full` 配置档（含 `RunToolProgram`、`DelegateResearch`、`ReadToolResult`、技能、记忆与 MCP）。 |
| **编辑与命令可靠性** | 模糊匹配回退、BOM/CRLF 保留、统一 diff 输出、Unix 进程组终止 | 落地于 `packages/coding-agent/src/tools/edit-diff.ts`、`packages/coding-agent/src/tools/edit-tool.ts` 与 `createLocalBashOperations`，同时叠加 `withFileMutationQueue`、规范路径边界校验、受保护路径检查（`AGENTS.md`、技能目录）与审批后目标复核。 |
| **扩展钩子** | 工具/上下文/压缩生命周期钩子与自定义工具 | 以类型化 `ExtensionRunner` 实现钩子超时与 **`onToolCall` fail-closed**；扩展只可收紧（`block`、`ask`、`modify`），绝不能绕过 Mico 的权限模式、`rememberDenials` 或桌面窗口级审批对话框。 |
| **树状会话与切点压缩** | 只追加 JSONL `SessionTree`、原地分支、切点自动压缩与 `<read-files>` / `<modified-files>` | L3 `createWorkspaceHarness` 完整支持 `SessionTree`、`JsonlSessionStore`、`branch()`、`label()` 及切点手动/回合内自动压缩；L4 桌面端在 `SessionCompactor` 中追加 `<read-files>` / `<modified-files>`，并保持事务性 SQLite `SessionEventLog`、预写式 `ExecutionJournal`、已结算边界压缩以及未知工具结果阻断恢复的安全保证。 |
| **诊断与执行轨迹** | 结构化工具 `details` 与类型化生命周期事件 | `ToolExecutionTrace` 携带 `details`、`errorKind` 与 `durationMs`；`SessionToolJournal` 持久化 `cacheWriteTokens` 与 `StoredToolTrace`，桌面 `getSessionDiagnostics` 优先读取结构化 `errorKind = 'denied'`（兼容历史消息文本回退）且绝不暴露提示词或输出正文。 |

## Mini Harness 演进路线图（阶段 A → 阶段 B → 阶段 C）

![渐进式 Mini Harness 演进路线图（阶段 A → B → C）](diagrams/harness/05-mini-harness-roadmap.zh-CN.svg)

*三阶段演进路线图：串联已落地的 L0–L5 基座（阶段 A）、近期隔离/交互/可观测/子代理升级（阶段 B）以及远期前沿自治探索（阶段 C）。详细验证依据与开放验收项见 [harness-evaluation.zh-CN.md](harness-evaluation.zh-CN.md#待实现能力与验收标准)。*

### 阶段 A（已落地）— 基座

全部六层地基（L0–L5）已落地，持续由 `pnpm lint`、`pnpm typecheck`、`pnpm test:lint`、`pnpm test`、`pnpm test:coverage`、`pnpm build` 与 `node scripts/lint/architecture.mjs` 守卫（当前验证口径见 [harness-evaluation.zh-CN.md](harness-evaluation.zh-CN.md) 与 [testing.md](testing.md#coverage-gate)）：

| 里程碑 | 已交付原语 | 验证覆盖范围 |
| --- | --- | --- |
| **L0 + L1 协议基座与核心循环** | 四大零 SDK 适配器、`transformMessages`、仅成功提交的 `request-negotiator`、`repairJsonString`、`createFauxChatProvider`；零 Node 依赖 `runModelLoop`、`StepLimitError`、截断调用防护、逐工具实时结算、`AgentEvent`、`createAgentController` | `@mico/ai-providers` 与 `@mico/agent-core` 套件 |
| **L2 极简编程 Harness** | `createMinimalHarness`、4 工具 `minimal` 配置档（`Read`/`Write`/`Edit`/`Bash`）、< 600 token `promptPreset: 'minimal'`、可注入 `WorkspaceOperations`、`withFileMutationQueue`、支持容错匹配/原子多段 `additional_edits`/写后语法校验的 `Edit`、尾部优先清理 ANSI 的进程组 `Bash`、改写后 `executeBatch` 重分批 | `@mico/coding-agent` 工具与 Harness 套件 |
| **L3 可扩展工作区 Harness** | `createWorkspaceHarness`、只追加 `SessionTree`、回滚安全 `JsonlSessionStore`、`buildReplayBindings`（自动剥离检查点前 OpenAI Responses 续传 ID）、失败关闭 9 钩子 `ExtensionRunner`、`AGENTS.md`/技能自动发现、`findSafeCutPoint` 与跨多轮 `<read-files>`/`<modified-files>` 自动压缩 | `@mico/coding-agent` 会话、扩展与压缩套件 |
| **L4 桌面端对齐与诊断** | `CodingAgent` 选项对齐（`maxSteps`、含 `onAfterModelStep`/`onBeforeCompact`/`onAfterCompact` 的 `extensions`、`customTools`、`toolProfile`、`promptPreset`、默认 `cacheRetention: 'short'` 与 `collectPerformanceMetrics: true`）、桌面 `SessionCompactor` 文件操作跨轮传承、`StoredToolTrace` 结构化 `details`/`errorKind`/`durationMs`、`SessionToolJournal` `cacheWriteTokens`、SQLite 惰性元数据 `getSessionDiagnostics` | 应用主进程（`src/main/ai`）、`@mico/ui` 与 Electron E2E 套件 |
| **L5 确定性测试 Harness** | `createTestHarness` 集成隔离临时目录、预置文件、`createFauxChatProvider`（前缀缓存模拟）、全量 `AgentEvent`/`ToolExecutionTrace` 录制与确定性 `cleanup()` | 零外网覆盖 L0–L3 契约行为测试 |

### 阶段 B — 近期 Mini Harness 演进

四项聚焦演进直接构建在阶段 A 既有接缝之上，不破坏现有契约：

| 里程碑 | 归属接缝 | 设计目标 | 明确验收门槛 |
| --- | --- | --- | --- |
| **1. 真虚拟化与沙箱 `WorkspaceOperations`** | `packages/coding-agent/src/tools/path-policy.ts`、`packages/coding-agent/src/tools/operations.ts`、`packages/coding-agent/src/tools/file-mutation-queue.ts` | 在已落地的可选 macOS Seatbelt 写隔离（`operations.ts` 中 `sandbox: 'seatbelt'`）基础上，将 `Read`、`Edit`、`Write` 与 `authorizeTool` 中的路径规范化从宿主机 `fs.realpath` 解耦，使自定义 `WorkspaceOperations` 无需宿主机真实文件即可支持内存 VFS 或容器沙箱。 | 完整 `Read`/`Edit`/`Write`/`authorizeTool` 测试矩阵在纯内存 VFS 上零宿主文件系统访问通过，同时在虚拟与系统沙箱中等同保持审批后 `target.revalidate()` TOCTOU 不变量。 |
| **2. 桌面 L4 可选步间压缩与会话树分支 UI** | `packages/coding-agent/src/session/session-tree.ts`、`packages/coding-agent/src/conversation/turn.ts`、`src/main/ai/conversation/runtime.ts` | 将 L3 的安全切点自动压缩与无损 `SessionTree` 分支、书签标签与分支摘要，通过纯契约 `@mico/coding-agent/contracts` IPC 引入 Electron SQLite 与 Looseleaf 桌面 UI。 | 提供显式可选 UI 开关，通过回合内摘要中断与崩溃恢复测试、写操作单次执行验证、保留原始工具回执，且不削弱 SQLite 未知工具结果恢复门禁。 |
| **3. 零 ALS 类型化可观测契约（`TelemetryContext`）** *（已落地）* | `packages/agent-core/src/telemetry.ts`、`packages/agent-core/src/model-loop.ts`、`packages/coding-agent/src/harness/minimal-harness.ts` | 显式回调作用域 Span（`turn`、`model_step`、`tool_execution`）、父子 Span Link、TTFT/步耗/工具耗时与无正文 `NullableUsageSummary`（`complete \| partial \| missing` 严格分离 `null` 与 `0`），零 `AsyncLocalStorage`，贯穿 L0–L5 使用。 | **已落地并通过验证**：`@mico/agent-core` 保持 100% 零 Node 内置依赖（`architecture/process-imports` 全绿），隐私测试断言零提示词/参数/输出正文泄漏，异常与超步时 Span 安全关闭，L1–L3 默认透传 `collectPerformanceMetrics: true` 打通 OpenAI 兼容端点用量上报。 |
| **4. 可编程 Subagent 原语** | `packages/coding-agent/src/tools/delegate-research-tool.ts`、`packages/coding-agent/src/harness/minimal-harness.ts`、`packages/coding-agent/src/tools/registry.ts` | 超越只读 `DelegateResearch`，基于 `createMinimalHarness` + `withActiveTools()` 抽象可配置子 Harness（自定义提示词预设、工具配置档、模型选择、预算上限与流式子事件）。 | 通过 `createTestHarness` 确定性验证步数、工具调用次数、输入 Token、序列化字节与超时硬上限，并验证父子取消传播与结算等待。 |

### 阶段 C — 前沿自治 Harness 地平线

前沿能力均要求先建立量化基线、经轨迹驱动的配对 A/B 验证并通过严格安全门槛后再落地（吸收 [Awesome Harness Engineering](https://github.com/ai-boost/awesome-harness-engineering) 2025–2026 一手实证与反模式教训）：

| 里程碑 | 依赖基础 | 前沿能力 | 明确验收门槛 |
| --- | --- | --- | --- |
| **1. Worktree 隔离可写 Worker** *（下一阶段）* | 虚拟 `WorkspaceOperations`、`authorizeTool`、`packages/coding-agent/src/tools/edit-diff.ts` | 为每个写 Worker 分配锁定基准 SHA 的独立 git worktree（`git worktree add --detach`）、将编排器与凭据严格置于沙箱外（保护 MCP/钩子配置只读）、显式权限与出网边界、窗口化 diff 预览、可审阅 Patch 提案、基于 Git 2.38+ `git merge-tree --write-tree` 的零修改内存三路冲突探测，以及落地前在临时工作树中执行虚拟合并树编译与测试验证。 | 两个并发 Worker 编辑同一文件时各自产出可审阅补丁提案且不触碰用户未提交工作树；`git merge-tree --write-tree` 不改写主索引即可检出文本冲突；Shell 与网络权限边界保持显式约束与审批；须在配对 A/B 评测中相对单代理对照组证明并行收益足以覆盖多代理 1.5–3.3× Token 税（`Carpool` 纪律）。 |
| **2. 配对 A/B Harness 评测套件** *（已落地）* | `createTestHarness`、`TelemetryContext`、`FauxChatProvider`、`createFrontierHarnessExtensions` | 真实双协议（`anthropic-compatible` 与 `openai-compatible`）配对 A/B 基准框架（`packages/coding-agent/src/eval/`、`pnpm eval`），与离线契约单测严格分离，内置 AB/BA 交替编排、单次独立 `sessionId` 防缓存串扰、15 个多文件预植缺陷种子仓库（10 个核心、3 个 `long-horizon-cache`、2 个 5 轮 `compaction-cliff`）、强制负对照门禁、防篡改只读隐藏测试评分器、Change Hygiene 与 `luckyPass` 归因、Step-2+ 边际缓存命中率、Exact McNemar + 配对符号翻转置换检验 + Bootstrap 95% 置信区间 + Hodges–Lehmann 估计，以及 `null` 与 `0` 严格分离的用量口径。 | **已落地并完成真实双协议实测**：15/15 种子仓库负对照全部失败（证明门禁有效）；每次 Harness 优化均须在 `.env` 真实端点上以 AB/BA 配对评测验证净收益（零测试篡改、全量透明计入 Token 与延迟）。实测结果与已否决方案见[评测报告](harness-evaluation.zh-CN.md#配对-ab-harness-评测)。 |
| **3. 语义记忆整合** *（下一阶段）* | `packages/coding-agent/src/memory/schema.ts`、`packages/coding-agent/src/tools/memory-tools.ts`、`SessionTree` | 离线/后台跨会话经验蒸馏与混合词法（BM25/FTS5 + 中英文双字切分）/语义检索，内置双时态有效性墓碑（`valid_from`/`valid_to`）、文件哈希/提交 SHA 过时自动标脏、严格跨项目作用域隔离以及写路径投毒防护（来源溯源 + 显式审批）。绝不以向量 RAG 替代实时源码的确定性 `rg`/`glob` 检索。 | 在配对 A/B 基准上证明同义改写召回超越现有词法 `SearchMemory` / BM25 基线，同时不退化准确率、修改/删除/墓碑标记新鲜度、代码重构后的过时失效识别、跨项目隔离以及持久化写入/遗忘的显式用户授权（防范 `arXiv:2609.13889` 55–82% 跨会话记忆投毒）。 |
| **4. 持久化挂起任务与目标调度器** *（下一阶段）* | `SessionRuntimeService`、`packages/coding-agent/src/tools/task-progress-tool.ts`、`JsonlSessionStore` | 面向长周期目标及 Webhook/审批等待的检查点挂起/信号唤醒/恢复阶段，融合 Pi Durable **Effect Sandwich**（持久化意图 → 执行 → 持久化结果）、确定性幂等键 + 本地 WAL 动作账本 + 崩溃后目标态对账（`arXiv:2611.23353`）、对齐的上下文+工作区快照（`AgentRewind`）、跨重启持久化的单调安全预算，以及跨 `--resume` 禁止静默继承旧会话权限。 | 具备崩溃安全重启身份校验、崩溃+重放故障注入下零重复副作用、跨重启生效的墙钟/步数/Token/恢复次数硬上限、跨进程重启重新校验授权，且遇到未知工具副作用时绝不自动续跑。 |

> **Harness 过期清理纪律（`HARNESS_CHECKLIST` 与 `FreeHand arXiv:2612.02442`）**：每项 Harness 中间件均需明确记录“存在原因与退出条件”。底层结构化 ACI 与安全边界永久保留（`resolveWorkspacePath`、`authorizeTool`、`ExecutionJournal`、`TelemetryContext`），而面向特定模型代际的提示词或过程门禁须随更强模型发布定期重跑配对 A/B 消融，一旦基线在更低延迟与成本下追平即及时下线，防止 Harness 腐化。

### 架构图源码与本地校验

全部 5 组双语 SVG 架构图（`docs/diagrams/harness/*.svg` 与 `*.zh-CN.svg`）以及离线[交互式架构浏览器](diagrams/harness-explorer.html)均由 `docs/diagrams/harness/specs/*.json` 结构化规范确定性生成。在仓库根目录运行以下命令可本地校验或重新生成：

```sh
# 校验全部 10 张中英文 SVG 是否与 specs/*.json 一致（去掉 --check 可重新生成）
node scripts/docs/render-harness-diagrams.mjs --check

# 校验离线交互式架构浏览器是否与 specs/*.json 一致（去掉 --check 可重新生成）
node scripts/docs/build-harness-explorer.mjs --check
```
