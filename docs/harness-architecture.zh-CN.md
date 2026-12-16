# 渐进式 Coding Agent Harness 架构设计

[English](harness-architecture.md) · [执行指南](agent-harness.zh-CN.md) · [设计原则](design.md) · [评估与验证](harness-evaluation.zh-CN.md)

Mico 将 AI 运行时组织为跨三个工作区包（`@mico/ai-providers`、`@mico/agent-core`、`@mico/coding-agent`）以及 Electron 桌面宿主（`src/main/ai/`）的**渐进式极简到完备 Harness 光谱**。每一层都是自包含、可独立测试、接口紧凑的深度模块，逐层向上叠加能力，而不向底层泄漏宿主细节。

本架构吸收了 [Pi（`@earendil-works/pi-*`）](https://pi.dev) 与前沿 Harness Engineering 的基础实践——极简工具基底、跨 Provider 消息重放规整、Prompt Caching、截断调用防护、可插拔工具操作层、只追加树状会话、切点压缩与文件操作追踪、类型化扩展钩子以及确定性 Faux Provider 测试——同时完整保留 Mico 的零第三方 SDK HTTP 适配器、fail-closed 工具审批策略和 SQLite 桌面持久化保证。

## 分层 Harness 光谱

```mermaid
flowchart TB
  L0["Level 0: Provider 基底 (@mico/ai-providers)<br/>零 SDK HTTP/SSE 适配器、跨 Provider 重放、<br/>Prompt Caching、完整 Usage 会计、Faux Provider"]
  L1["Level 1: 核心循环 Mini Harness (@mico/agent-core)<br/>runModelLoop、AgentController、类型化 AgentEvent、<br/>步数上限、重试、循环熔断、Steering 与 Follow-up"]
  L2["Level 2: 极简 Coding Harness (@mico/coding-agent)<br/>createMinimalHarness：4 工具基底、精简提示词、<br/>内存会话、可插拔 Operations、零磁盘自动发现"]
  L3["Level 3: 可扩展工作区 Harness (@mico/coding-agent)<br/>createWorkspaceHarness：SessionTree (内存/JSONL)、<br/>Extensions 钩子、Skills、项目指导、切点压缩与观测索引"]
  L4["Level 4: 耐用桌面宿主 (CodingAgent + src/main/ai)<br/>SQLite 事件日志、窗口级审批、IPC 传输、<br/>崩溃恢复与优雅关停排空"]
  L5["Level 5: 确定性评估 Harness (@mico/coding-agent)<br/>createTestHarness：隔离临时工作区 + Faux Provider、<br/>事件/用量采集、零网络验证"]

  L0 --> L1
  L1 --> L2
  L2 --> L3
  L3 --> L4
  L0 -.-> L5
  L3 -.-> L5
```

| 层级 | 公开入口 | 所属模块 | 新增能力 | 典型适用场景 |
| --- | --- | --- | --- | --- |
| **L0** | `createChatProvider`、`createFauxChatProvider` | `@mico/ai-providers` | 归一化流式传输、跨 Provider 重放清洗、Prompt Caching、完整 `ProviderUsage`、工具参数 JSON 修复、安全错误分类 | 直接模型传输、协议测试、确定性脚本化后端 |
| **L1** | `runModelLoop`、`createAgentController` | `@mico/agent-core` | 多步模型循环、`maxSteps`、截断工具调用防护、工具完成实时上报、结构化 `ToolExecution`（`details`/`errorKind`）、`AgentEvent`、Steering 与 Follow-up 队列 | 无策略聊天循环、轻量子代理、非文件类工具代理 |
| **L2** | `createMinimalHarness` | `@mico/coding-agent` | 精简编程提示词、工具配置档（`minimal` = `Read`/`Write`/`Edit`/`Bash`）、可插拔工具操作、文件写入串行队列、容错 `Edit`、进程组 `Bash` | 无头编程任务、基准测试、聚焦子代理、快速原型验证 |
| **L3** | `createWorkspaceHarness` | `@mico/coding-agent` | 只追加 `SessionTree`（`InMemorySessionStore` / `JsonlSessionStore`）、类型化 `Extension` 钩子、`AGENTS.md` 指导、技能、带文件操作追踪的切点压缩、`ReadToolResult` 索引 | 独立 CLI/SDK 编程会话、自定义工作流、可扩展代理 |
| **L4** | `CodingAgent` + `Conversations` | `@mico/coding-agent` + `src/main/ai` | 事务性 SQLite 日志、多窗口审批、队列调度、诊断视图、Electron IPC 与关停排空 | Mico 桌面应用 |
| **L5** | `createTestHarness` | `@mico/coding-agent` | 隔离临时目录 + `createFauxChatProvider` + 事件/工具轨迹/用量采集与自动清理 | 毫秒级 CI 行为测试与 Harness 回归验证 |

## 核心地基设计决策

### 1. 零 SDK Provider 基底与跨 Provider 重放规整（`@mico/ai-providers`）

- **统一消息转换管线（`transformMessages`）**：所有适配器在序列化前共享同一纯函数转换管线：为崩溃或中断遗留的孤儿 `tool-call` 注入合成错误 `tool-result`，跨模型/跨 Provider 剥离不兼容推理签名，并按目标协议约束清洗映射 `toolCallId` 同时保持调用与结果成对一致。
- **Prompt Caching 与完整用量会计**：`ChatProviderStreamInput` 支持 `cacheRetention`（`'none' | 'short' | 'long'`）与 `sessionId`。Anthropic 在系统块、末尾工具定义与会话尾部挂载 `cache_control` 断点（遇不支持网关自动协商降级）；OpenAI 协议透传按 Unicode 截断的 `prompt_cache_key`。四个适配器均上报规范化 `ProviderUsage`（`inputTokens`、`cachedInputTokens`、`cacheWriteTokens`、`outputTokens`、`reasoningTokens`、`totalTokens`）。
- **容错解析与隐私安全错误**：工具参数 JSON 解析在判定 `tool-input-error` 前执行保守修复（修复未转义控制字符等）；`ProviderError` 识别 20+ 家上游上下文溢出模式并排除限流误报，始终不保留原始上游错误文本。
- **一等公民 Faux Provider（`createFauxChatProvider`）**：以真实流式契约支持脚本化静态响应与动态工厂回调、模拟前缀缓存命中、逐片取消检查与完整请求记录。

### 2. 无策略核心循环（`@mico/agent-core`）

- **环境无关边界**：`@mico/agent-core` 严格不依赖 Node 内置模块、文件系统与持久化存储（由 `architecture/process-imports` 规则强制）。
- **硬协议不变量**：
  - 绝不原地修改调用方传入的 `messages` 数组。
  - 命中 `length` 截断的模型响应中携带的工具调用一律不执行，直接返回可重试的截断错误结果。
  - 通过 `maxSteps` 与 `StepLimitError` 限制失控循环。
  - 并行工具批次在每个工具结算时实时上报完成事件，但历史重放仍严格按模型提交顺序排列 `tool-result`。
- **结构化执行事实与类型化事件**：`ToolExecutionTrace` 携带可选 `details`（`JsonValue`）、`errorKind`（`'validation' | 'denied' | 'blocked' | 'aborted' | 'not_found' | 'execution'`）与单调耗时 `durationMs`；`onEvent` 提供干净的类型化 `AgentEvent` 流，同时兼容 AI SDK `UIMessageChunk`。
- **有状态 L1 控制器（`createAgentController`）**：围绕 `runModelLoop` 提供单飞并发锁、`prompt()`、`steer()`、`followUp()`、`abort()`、`subscribe()` 与 `waitForIdle()`。

### 3. 可插拔工具、精简提示词与类型化扩展（`@mico/coding-agent`）

- **可插拔 `Operations` 与并发安全**：内置工作区工具（`Read`、`Write`、`Edit`、`Bash`、`Glob`、`Grep`）支持注入自定义操作后端（`ReadOperations`、`WriteOperations`、`EditOperations`、`BashOperations`、`SearchOperations`），便于虚拟化或沙箱化执行。`withFileMutationQueue` 对同一规范路径的并发写入/编辑自动串行化。
- **高保真编辑与进程组清理**：`Edit` 保留 UTF-8 BOM 与未触及行的换行符，优先精确匹配并在失败时执行保守模糊回退，同时在结构化 `details` 中产出窗口化统一 diff。`Bash` 在 Unix 平台启用独立进程组（`detached: true`），超时或取消时终止整棵进程树。
- **分段式动态系统提示词**：`buildSystemPrompt` 按当前启用工具动态拼装确定性区块（`identity`、`tools`、`guidelines`、`project_context`、`skills`、`memory`、`mcp` 及自定义区块），提供 `'minimal'`（L2 极简版）与 `'standard'`（完整桌面策略版）两套预设。
- **类型化扩展 API**：扩展可注册生命周期钩子（`beforeTurn`、`afterTurn`、`beforeModelStep`、`transformContext`、`tool_call`、`tool_result`、`beforeCompact`、`afterCompact`）、自定义 Zod 工具和命名提示词区块。`tool_call` 默认 fail-closed：钩子抛错直接阻断执行而非静默放行。

### 4. 树状会话与切点压缩（`@mico/coding-agent`）

- **只追加 `SessionTree`**：以 `id`/`parentId` 记录 `message`、`compaction`、`branch_summary`、`context_edit`、`label` 节点，支持原地分支、非破坏性上下文隐藏与规范化重放投影，内置 `InMemorySessionStore` 与文件持久化的 `JsonlSessionStore`。
- **安全切点与文件操作连续性**：压缩切点绝不落在 `tool` 结果消息上，保证调用与结果成对完整；跨轮提取累积文件操作清单（`read`、`written`、`edited`）并在历次检查点之间延续传递。

## 渐进实施进度

> [!NOTE]
> 本文档随分支 `refactor/harness-foundation` 的各阶段开发渐进更新；具体 API 示例与实测验证指标将在每个阶段验收完成后同步补充。

- **阶段 1（架构设计文档）**：渐进架构蓝图已初始化。
- **阶段 2（`@mico/ai-providers` 地基重构）**：已完成 —— 落地 `transformMessages`、四个协议适配器回放/用量/缓存修复与增强、`repairJsonString`、上下文溢出分类扩展、`discoverModels` 取消与传输加固及一等公民 `createFauxChatProvider`（17 个测试文件、231 个用例、98.59% 行覆盖率）。
- **阶段 3（`@mico/agent-core` 循环与 L1 Harness）**：已完成 —— 落地 `StepLimitError` / `maxSteps`、不可变历史复制、截断工具调用防护、并行工具逐个实时结算发射、结构化 `ToolExecutionTrace`（`details`/`errorKind`/`durationMs`）、类型化 `AgentEvent` 与 `AggregatedUsage`、`prepareNextStep` / `onAfterStep` 钩子及 L1 `createAgentController`（4 个测试文件、60 个用例、97.32% 行覆盖率）。
- **阶段 4（`@mico/coding-agent` 工具、扩展与会话基底）**：已完成 —— 落地可插拔工具 `Operations`、`withFileMutationQueue`、`truncate`、`edit-diff`（BOM/CRLF 保留 + 模糊回退 + 窗口化 diff）、进程组 `Bash`、结构化 `details`/`errorKind`/`durationMs`、`ToolProfile` / `createToolSet`、类型化 `ExtensionRunner`、分段式 `buildSystemPrompt`（`minimal` < 600 tokens 与 `standard`）、只追加 `SessionTree`（`InMemorySessionStore` / `JsonlSessionStore`）及安全切点与文件操作追踪模块 `cut-point.ts`。
- **阶段 5（L2/L3/L5 Mini Harness 与 L4 桌面集成）**：待启动。
- **阶段 6（文档终稿与全仓验收）**：待启动。
