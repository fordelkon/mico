# ADR-010：极简代理内核与物理独立的可组合插件包体系

[English](010-minimal-agent-kernel-and-plugins.md) · [分层架构](../architecture/layered-harness.zh-CN.md)

- 状态：已被 [ADR-011](011-unified-coding-agent-and-code-mode.zh-CN.md) 取代
- 日期：2026-12-30

> **已被取代：** [ADR-011](011-unified-coding-agent-and-code-mode.zh-CN.md) 保留了 ADR-010 对 L0–L1 基础层的净化（`@mico/protocol` 类型归属、在 Electron 之下禁止 `ai`/`@ai-sdk/*`、零第三方运行时依赖的 `@mico/agent-core`），同时将 5 个平级 `@mico/plugin-*` 包、`@mico/agent-runtime` 与未被生产调用的 `KernelAgentSession` 收敛为 7 包架构：独立的 `@mico/code-mode` 严格位于单一内聚的 `@mico/coding-agent` 之下。下文保留原始决策历史。

## 背景

随着功能演进，`@mico/coding-agent` 累积了约 10 万行生产代码和 180+ 根导出，将会话生命周期、工作区工具、污点治理、Code Mode QuickJS 沙箱、子代理编排、技能/MCP/记忆检索以及前沿扩展耦合在同一包中。无头会话被迫拉入 `quickjs-emscripten`、`@microsoft/mxc-sdk` 与 `yaml`，而 Vercel `ai` SDK 类型（`UIMessageChunk`、`ProviderMetadata`）也渗透至 L0–L2 工作区包。同时，若极简内核与旧版 `CodingAgent` 共处同一包，插件包将无法在不产生包级循环依赖的前提下物理持有真实实现。

## 决策

1. **净化 L0–L1 基础层**：在 `@mico/protocol` 中自有定义 `ProviderStreamChunk`、`AgentStreamChunk`、`TurnStreamChunk`、`ProviderMetadata`、`canonicalizeJson`、`PROJECT_SKILL_ROOT_SPECS`、`IfcTaintFlags`、`EgressProxyDecision` 与 `CallMcpToolOutputSchema`；通过 `architecture/process-imports` 在 Electron 宿主之下的所有工作区包中禁止引入 `ai` 与 `@ai-sdk/*`；移除 `@mico/agent-core` 的第三方运行时依赖（`zod`、`ai`），并新增面向开发者的 `runAgent()`、`createToolExecutor()` 与 `generateText()`。
2. **将 `@mico/coding-agent` 收敛为唯一的 6 概念纯净极简内核**（86 个生产文件 / 约 2.36 万行代码）：
   - 物理持有经验证的纯净内核闭包（`packages/coding-agent/src/`）：`createSession` / `KernelAgentSession`、7 方法 `KernelSessionStore`（内存/JSONL + 桌面 SQLite 适配器 `createSqliteKernelSessionStore`，位于历史路径 `src/main/ai/session/kernel-adapter.ts`）、`defineTool` / `KernelToolRegistry`、单调衰减 `PolicyGate`、Ring-1 前缀不可变 `KernelContextPipeline`、`AgentPlugin` / `defineStateKey`、核心工作区工具（`Read`、`Write`、`Edit`、`Glob`、`Grep`、基础 `Bash`）、通过 `@mico/coding-agent/primitives` 导出的共享无重依赖原语（`path-policy`、`secret-redactor`、`hybrid-bm25`、`outline`、`snapshot`、`context-estimator`、`compaction`、`file-content-tracker`、`file-mutation-queue`、`file-activity`、`syntax-check`、`tools/execution/{batch,compose,interceptors}`、`extensions/{runner,step-projection}`、`schema-to-ts`、`pausable-clock`）、`@mico/coding-agent/testing`（`createKernelTestHarness`），以及内核 TLA+ 模型（`DurableJournal`、`FileMutationQueue`、`SessionTree`、`ToolBatchWindow`）。
   - 严格保证**零 `quickjs-emscripten`、零 `@microsoft/mxc-sdk`、零 `yaml`、零 `@mico/plugin-*`、零 `@mico/agent-runtime`** 依赖。
3. **5 个物理 `@mico/plugin-*` 工作区包完全持有各自领域实现与专属重依赖**（每个插件仅依赖 `@mico/coding-agent`、`@mico/agent-core`、`@mico/ai-providers`、`@mico/protocol`——**零跨插件依赖、零 `@mico/agent-runtime` 依赖**）：
   - `@mico/plugin-governance`（46 个生产文件 / 约 1.84 万行代码，独占 `@microsoft/mxc-sdk`）：`ToolRegistry`、`policy/*`（含 `auto-classifier`）、`shell/*` 语法/意图分析器、`egress-proxy`、`sandbox-posture`、OS 沙箱（`bwrap`、`seatbelt`、`mxc`、工具链发现）与 `createGovernancePlugin`。
   - `@mico/plugin-code-mode`（28 个生产文件 / 约 1.21 万行代码，独占 `quickjs-emscripten`、Electron `code-mode-worker` 入口与 `CodeMode*` TLA+ 模型）：QuickJS 工作池、重放执行器、SDK 生成器、嵌套执行器、`RunCode`、`PlanEdits` / `ApplyEditPlan` 与 `createCodeModePlugin`。
   - `@mico/plugin-context`（43 个生产文件 / 约 1.38 万行代码，纯 TS + `zod`）：`TurnObservations`、上下文压缩管线（`budget-projection`、`ingest-caps`、`sawtooth-eviction`、`snip-and-archive`、`tool-shortener`）、`world-state/*` 投影块/差异/轨迹、`ContextBuilder`、`provider-input`、`optional-input`、`replay-anchors`、`task-progress-tool`（通过结构化 `TaskProgressMemoryChecker` 解耦）、日志/结构化压缩器、`FoldableSpans`、`ReadToolResult`、`FoldContext`、全部 9 个 `verification/*` 模块、全部 10 个前沿扩展与 `createContextPlugin`。
   - `@mico/plugin-knowledge`（25 个生产文件 / 约 6.2 千行代码，独占 `yaml`）：`skills/*`、`memory/*`、`mcp-tools`（含独立 `ts_stub` 渲染器）、MCP 注解门控、`memory-tools`、`skill-tools`、`save-skill`、`agent-instructions`、`workspace/sources`、`active-tools`、`checkYamlSyntax` 与 `createKnowledgePlugin`。
   - `@mico/plugin-subagents`（36 个生产文件 / 约 1.63 万行代码，纯 TS + `zod`，持有 `Subagent*` 与 `WorktreeMergeGate` TLA+ 模型）：递归调用 `createSession()` 的 `createSubagentsPlugin`、完整工作区隔离层（`FileLeaseRegistry`、`WorktreePool`、`PatchTransaction`、`.worktreeinclude`）、`task-graph-tool` 与全部 16 个 `orchestration/*` 编排/邮箱/预算/压缩引擎（通过 `SubagentToolRegistry`、`SubagentObservationStore`、`SubagentShellAnalyzer`、`createChildRunCodeTool` 等结构化 DI 端口解耦）。
4. **仅将非镜像的开箱即用运行时组装层独立为 `@mico/agent-runtime`**（40 个生产文件 / 约 1.37 万行代码，零重依赖，持有 `CompactionTurnAdmission`、`FollowUpQueue`、`HeadlessTurnAdmission`、`SteeringQueue` TLA+ 模型）：
   - 仅保留顶层组合逻辑（`runtime/*`、`presets/*`、`presentation/*`、`models/*`、`prompt/title-instructions.ts`、`session/memory-session-store.ts`、`ports/thread-store.ts`、`bridges/index.ts`）与跨插件集成测试（`tests/`），不再存在任何与内核或插件镜像的 `context/`、`tools/`、`extensions/`、`workspace/`、`governance/`、`agents/`、`kernel/` 生产目录。
   - 面向桌面 `SessionHost`、`@mico/eval` 与 `scripts/eval` 组合 `@mico/coding-agent` 与全部 5 个 `@mico/plugin-*` 包。
5. **以机械化规则锁定三层无环 DAG**：`architecture/process-imports` 保证 `coding-agent` 不可导入 `plugin-*` 或 `agent-runtime`，`plugin-*` 不可导入兄弟 `plugin-*` 或 `agent-runtime`，仅 `agent-runtime` / `main` / `eval` 可跨插件组装。

## 后果

- `@mico/coding-agent` 回归单一权威精简内核定位（消除 `agent-kernel` / `coding-agent` 双包镜像目录），嵌入式与无头使用方可按需挂载 `@mico/plugin-*` 而无需引入 QuickJS、MXC 或 YAML。
- 每个插件包都是可独立类型检查、独立测试（1,100+ 独立插件测试）且零跨插件耦合的真正深度模块。
- 桌面端 `SessionHost` 持久化、按所属包就近放置的 27 个 TLA+ 形式化模型及离线/在线评测保持 100% 通过，并可沿 `kernel-adapter.ts` 平滑演进。

## 未采用的方案

- **内核与旧 `CodingAgent` 同包 + 薄插件包装层**：会导致包级循环依赖死锁，重依赖继续滞留在 `@mico/coding-agent` 中。
- **保留 `@mico/agent-kernel` 与完整 `@mico/coding-agent` 两个并行包且镜像 `tools/`、`context/`、`extensions/`、`workspace/` 目录**：同一抽象层被分裂到两个兄弟包中，约 3.3 万行领域代码滞留在组装层。
- **直接将旧 `CodingAgent` 移入 `src/main/ai/`**：由于 `@mico/eval` 禁止导入 `src/main/`，会破坏 Electron 进程隔离边界。

## 证据路径

[`@mico/coding-agent`](../../packages/coding-agent/src/index.ts) · [`architecture/process-imports`](../../scripts/lint/architecture.mjs)

[ADR-011](011-unified-coding-agent-and-code-mode.zh-CN.md) 中已移除的历史路径：`packages/plugin-governance/src/index.ts`、`packages/plugin-code-mode/src/index.ts`、`packages/plugin-subagents/src/index.ts`、`packages/plugin-knowledge/src/index.ts`、`packages/plugin-context/src/index.ts`、`packages/agent-runtime/src/index.ts`、`packages/agent-runtime/src/bridges/index.ts`、`src/main/ai/session/kernel-adapter.ts`。
