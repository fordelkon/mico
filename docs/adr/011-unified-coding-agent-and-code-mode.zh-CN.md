# ADR-011：统一的 coding-agent 套件与独立 Code Mode 沙箱基底

[English](011-unified-coding-agent-and-code-mode.md) · [分层架构](../architecture/layered-harness.zh-CN.md)

- 状态：已采纳（取代 [ADR-010](010-minimal-agent-kernel-and-plugins.zh-CN.md)）
- 日期：2026-12-31

## 背景

[ADR-010](010-minimal-agent-kernel-and-plugins.zh-CN.md) 成功完成了 L0–L1 基础层净化（由 `@mico/protocol` 自有定义流、污点与出口策略类型，在 Electron 之下禁止引入 `ai`/`@ai-sdk/*`，并让 `@mico/agent-core` 零第三方运行时依赖），同时验证了 QuickJS Code Mode 可以完全独立隔离。但将套件拆分为独立的 `KernelAgentSession` 内核、5 个平级 `@mico/plugin-*` 包（`governance`、`code-mode`、`context`、`knowledge`、`subagents`）与 `@mico/agent-runtime` 组装层后，带来了明显的结构摩擦而非真正的模块化：

- **第二套内核零生产调用方。** 桌面端 `SessionHost`、`@mico/eval` 与 `scripts/eval` 全部继续运行在 `CodingAgent` 与 `createAgentSession` 之上，`KernelAgentSession` 及 `kernel-adapter.ts` 没有任何生产调用方。
- **名义插件包裹紧密耦合的核心领域。** 5 个 `@mico/plugin-*` 包中仅有 0.95% 的代码位于 `plugin.ts` 适配入口，其余约 99% 都是在运行时紧密协作的一方核心套件领域代码。
- **倒置的 DAG 与人为胶水层。** 将 5 个平级 `plugin-*` 包放在 `@mico/coding-agent` *之上*且禁止跨插件引用，迫使 `@mico/agent-runtime` 引入 `bridges/` 胶水层，`@mico/coding-agent` 维护导出 496 个内部符号的超大 `primitives.ts` 桶文件，审批类型在内核/治理/运行时三处重复定义，Shell 与验证回执解析器出现双份实现，且 30 个跨领域测试套件被迫迁离归属模块、集中流放至 `packages/agent-runtime/tests/`。
- **术语混淆。** 将内置核心子系统命名为 `@mico/plugin-*`，混淆了内部架构分层与未来面向用户的可安装扩展包。

## 决策

1. **保留 L0–L1 净化成果。** 保持 `@mico/protocol`（零 Zod 根入口 `.` + `./schemas`）、`@mico/ai-providers`（L0）和 `@mico/agent-core`（L1 零第三方依赖模型循环与执行契约）不变，且彻底不含 Electron 与 `ai`/`@ai-sdk/*`。
2. **反转 DAG 以对齐 `pi` 与 `codex`——仅将 `@mico/code-mode` 抽离至 `@mico/coding-agent` 之下。**
   - 将工作区收敛为 **7 个清晰包**：`@mico/protocol`、`@mico/ai-providers`、`@mico/agent-core`、`@mico/code-mode`、`@mico/coding-agent`、`@mico/eval` 与 `@mico/ui`。
   - 将 [`@mico/code-mode`](../../packages/code-mode/src/index.ts)（L2）严格置于 `@mico/coding-agent` *之下*，作为唯一持有重依赖与线程隔离的 QuickJS-WASM 运行时基底：包含工作线程池、按纪元无状态审批重放引擎、SDK 生成器、`schema-to-ts`、`pausable-clock`、供 Electron 打包 `code-mode-worker` 使用的 [`@mico/code-mode/worker`](../../packages/code-mode/src/sandbox/worker-entry.ts) 入口，以及就近放置的 `CodeModeApprovalReplay.tla` 与 `CodeModeReplyOrder.tla` 形式化模型。该包仅依赖 `@mico/protocol`、`@mico/ai-providers`、`quickjs-emscripten` 与 `zod`，**零 `@mico/coding-agent`、零 `@mico/agent-core` 依赖**。
3. **将智能体套件收敛为单一内聚的 `@mico/coding-agent`（L3），并以机械化静态规则约束包内分层。**
   - 在 `@mico/coding-agent` 内统一收口 `CodingAgent`、`createAgentSession`、`AgentSession`、工作区工具、治理（策略、Shell AST、沙箱态势、OS 沙箱）、上下文/观察/验证、技能/记忆/MCP 契约、扩展、子代理隔离与编排、会话存储及全部 12 个就近放置的套件 TLA+ 模型——**零 `quickjs-emscripten` 依赖**，彻底移除重复的 `KernelAgentSession`、`bridges/` 与 `primitives.ts` 超大桶文件。
   - 将此前流放的 30 个跨领域测试套件全部迁回 `packages/coding-agent/src/` 对应归属模块旁。
   - 通过 [`scripts/lint/architecture.mjs`](../../scripts/lint/architecture.mjs) 机械化强制包内严格单向分层：叶子目录（`ports/`、`governance/ports/`、`search/`、`security/`、`memory/`、`workspace/outline/`）保持独立于上层；`skills/`、`workspace/`、`prompt/`、`governance/`、`models/`、`presentation/`、`context/`、`session/`、`tools/`、`extensions/`、`agents/`、`runtime/` 与 `presets/` 严格单向组合；所有包内源码禁止自导入包入口桶文件。
4. **通过窄叶子子导出保持桌面非会话适配器的解耦。**
   - `@mico/coding-agent` 仅公开 `.`、`./knowledge`、`./sandbox` 与 `./testing` 四个入口。
   - 由 `architecture/process-imports` 强制桌面非会话适配器（`src/main/ai/{workspace,memory,mcp}`、`src/main/desktop`、`src/main/ipc/handlers`）只消费 [`@mico/coding-agent/knowledge`](../../packages/coding-agent/src/knowledge.ts)、[`@mico/coding-agent/sandbox`](../../packages/coding-agent/src/sandbox.ts) 或 `@mico/protocol`（禁止导入 `@mico/code-mode` 或根入口 `@mico/coding-agent` 运行时），完整运行时仅在 `src/main/ai/session/` 中组合。
5. **将“Plugin”术语保留给未来的用户可安装扩展包。** 内部套件能力通过类型化目录与单一 `Extension` 钩子运行器（`defineExtension` / [`ExtensionRunner`](../../packages/coding-agent/src/extensions/runner.ts)）组织，不再伪装为平级工作区插件包。

## 后果

- 保留唯一的权威智能体运行时（`CodingAgent` / `createAgentSession`）、统一的审批与污点契约、单份 Shell 与验证回执解析器，以及严格自顶向下无环的 7 包工作区拓扑。
- QuickJS-WASM 与仅剥离类型（strip-only）`worker_threads` 约束物理隔离在 `@mico/code-mode` 中；`@mico/coding-agent` 保持零 `quickjs-emscripten` 导入，并在静态检查阶段以低成本机械化锁定内部层级边界，消除跨包桥接样板。
- 全部 27 个 TLA+ 形式化模型（`agent-core` 3 个、`ai-providers` 1 个、`code-mode` 2 个、`coding-agent` 12 个、`src/` 9 个）及所有单元测试均就近归属于其实现模块旁。
- 权衡：`@mico/coding-agent` 直接为 Node 宿主声明 `@microsoft/mxc-sdk`、`@vscode/ripgrep` 与 `yaml` 依赖；桌面非会话适配器依托静态检查守护的 `./knowledge` 与 `./sandbox` 叶子入口与完整运行时解耦，而非为此拆分独立工作区包。

## 未采用的方案

- **保留 ADR-010 的 5 个平级 `@mico/plugin-*` 包 + `@mico/agent-runtime`**：在没有真实独立外部调用方的情况下，持续背负未使用的第二套内核、496 符号 `primitives.ts` 泄漏、`bridges/` 胶水层、重复契约以及 30 个被迁离归属模块的测试套件。
- **将 QuickJS Code Mode 合回 `@mico/coding-agent`（6 包方案）**：会把 `quickjs-emscripten` 与 strip-only `worker_threads` 约束直接引入 `@mico/coding-agent`，破坏沙箱的独立复用与 Electron 工作线程打包边界。
- **将 `governance`、`context`、`subagents`、`knowledge` 全部拆成 `coding-agent` 之下的底层库包**：会为高频协同演进的内部套件领域重新制造跨包契约摩擦，而这些约束完全可以由 `@mico/coding-agent` 内的单向静态规则更低成本地守护。

## 证据路径

[`@mico/code-mode`](../../packages/code-mode/src/index.ts) · [`code-mode/worker`](../../packages/code-mode/src/sandbox/worker-entry.ts) · [`@mico/coding-agent`](../../packages/coding-agent/src/index.ts) · [`@mico/coding-agent/knowledge`](../../packages/coding-agent/src/knowledge.ts) · [`@mico/coding-agent/sandbox`](../../packages/coding-agent/src/sandbox.ts) · [`@mico/coding-agent/testing`](../../packages/coding-agent/src/testing.ts) · [`CodingAgent`](../../packages/coding-agent/src/runtime/coding-agent.ts) · [`createAgentSession`](../../packages/coding-agent/src/presets/create-agent-session.ts) · [`ExtensionRunner`](../../packages/coding-agent/src/extensions/runner.ts) · [`CodeModeApprovalReplay.tla`](../../packages/code-mode/models/CodeModeApprovalReplay.tla) · [`electron.vite.config.ts`](../../electron.vite.config.ts) · [`architecture/process-imports`](../../scripts/lint/architecture.mjs)
