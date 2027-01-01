# @mico/coding-agent

[English](README.md) · [分层架构](../../docs/architecture/layered-harness.zh-CN.md) · [会话运行时](../../docs/architecture/session-runtime.zh-CN.md) · [ADR-011](../../docs/adr/011-unified-coding-agent-and-code-mode.zh-CN.md) · [交互图](../../docs/diagrams/mico-coding-agent.zh-CN.html)

单一内聚的 Node 编程代理框架，基于[模型循环](../agent-core/README.zh-CN.md)协调会话生命周期、工作区工具、治理策略、Ring-1 上下文装配、子代理编排与扩展系统。本包直接持有 `CodingAgent`、`AgentSession`、`createAgentSession`、`ToolRegistry`、`ContextBuilder`、`SubagentCoordinator`、`ExtensionRunner`、`WorktreePool`、`governance/*`、`context/*`、`agents/*`、`skills/*`、`memory/*`、`tools/*`、`runtime/*`、`presets/*` 以及 [`models/`](models/) 下的 12 个 TLA+ 协议模型。本包不直接依赖 `quickjs-emscripten`：独立的 QuickJS-WASM 沙箱、工作线程池、审批重放引擎与 SDK 生成器严格下沉至 [`@mico/code-mode`](../code-mode/README.zh-CN.md)（参见 [ADR-011](../../docs/adr/011-unified-coding-agent-and-code-mode.zh-CN.md)）。渲染与预加载进程通过 [`@mico/protocol`](../protocol/src/index.ts) 获取共享类型和值。

## 入口选型

| 需求 | 公开入口 | 归属与宿主职责 |
| --- | --- | --- |
| 无头会话 | [`@mico/coding-agent`](src/index.ts) 的 [`createAgentSession`](src/presets/create-agent-session.ts) | 传入 `provider` 与 `cwd`（可为 `null`），按需开启发现、自动压缩、子代理与持久化，结束时调用 `dispose()`。 |
| 桌面或多会话宿主 | [`@mico/coding-agent`](src/index.ts) 的 [`CodingAgent`](src/runtime/coding-agent.ts) | 提供 [`SessionStore`](src/ports/index.ts)、模型、审批与生命周期管理。桌面 [`SessionHost`](../../src/main/ai/session/session-host.ts) 在此接入 SQLite 存储与回合策略。根入口同时导出 [`createWorkspaceTools`](src/runtime/tools/workspace-tools.ts)、[`ToolRegistry`](src/tools/core/registry.ts)、[`ExtensionRunner`](src/extensions/runner.ts)、[`WorktreePool`](src/agents/isolation/worktree-pool/index.ts) 以及治理/上下文 API。 |
| 叶子知识契约与工具函数 | [`@mico/coding-agent/knowledge`](src/knowledge.ts) | 低层知识导出：技能（`skills/*`）、记忆写入治理、证据校验和召回（`memory/*`）、MCP 类型（`ports/mcp.ts`）、符号大纲（`workspace/outline/`）、混合 BM25（`search/hybrid-bm25.ts`）与密钥安全（`security/secret-redactor.ts`）。记忆契约和校验规则直接从 `@mico/protocol` 和 `@mico/protocol/schemas` 引入。此入口供 `src/main/ai/{memory,workspace,mcp}` 直接使用，不加载回合运行时或 `@mico/code-mode`。 |
| 叶子操作系统沙箱与工具链发现 | [`@mico/coding-agent/sandbox`](src/sandbox.ts) | 窄叶子导出（`resolveActiveBashSandbox`、`resolveSandboxPosture`、`discoverLocalToolchains`、`SandboxPosture`、`redactSecrets`）。供 [`system-settings.ts`](../../src/main/desktop/system-settings.ts) 与 [`agents.ts`](../../src/main/ipc/handlers/agents.ts) 使用，不加载回合运行时。 |
| 脚本化测试工作区 | `@mico/coding-agent/testing` 的 [`createTestHarness`](src/testing.ts) | 提供可信测试夹具与来自 `@mico/ai-providers/testing` 的脚本化响应。默认 `'auto-approve'`，结束时调用 `cleanup()`。 |

[会话工厂](src/presets/create-agent-session.ts)将 `CodingAgent` 与内存存储装配为 [`AgentSession`](src/runtime/agent-session.ts)。

## 内部有向分层架构

`packages/coding-agent/src/` 内部的导入方向由[架构检查规则](../../scripts/lint/architecture.mjs)强制约束为无环 DAG（并禁止子模块反向导入包入口 barrel）：

| 层级 | 模块 | 依赖边界 |
| --- | --- | --- |
| 严格叶子与一级知识切片 | 严格叶子：`ports/`、`governance/ports/`、`search/`、`security/`、`workspace/outline/`；一级切片：`skills/`、`memory/`、`workspace/`、`prompt/` | 纯叶子与低层知识/提示词切片（`memory/` 可导入 `search/`、`security/` 与 `workspace/outline/`，与 `skills/` 依赖 `search/` 平行），严格独立于 `governance/`、`context/`、`tools/`、`extensions/`、`agents/`、`runtime/` 与 `presets/`；通过 [`knowledge.ts`](src/knowledge.ts) 对外暴露。 |
| 治理、上下文与会话存储 | `governance/`、`context/`、`session/`、`models/`、`presentation/` | Shell 解析、沙箱态势、策略/IFC/验证门禁（`governance/`）、[`ContextBuilder`](src/context/assembly/context-builder.ts)、上下文组装、预算、观察、工具历史投影、压缩、回放与诊断（`context/`）与会话存储；独立于 `tools/`、`extensions/`、`agents/` 与 `runtime/`。 |
| 执行与编排 | `tools/`、`extensions/`、`agents/` | 内置工作区工具、[`ToolRegistry`](src/tools/core/registry.ts)、基于 [`@mico/code-mode`](../code-mode/README.zh-CN.md) 的 [`RunCode`](src/tools/code-mode/run-code-tool.ts) 接入、[`ExtensionRunner`](src/extensions/runner.ts)、[`SubagentCoordinator`](src/agents/orchestration/coordinator.ts) 与 [`WorktreePool`](src/agents/isolation/worktree-pool/index.ts)；独立于 `runtime/` 与 `presets/`。 |
| 装配与公开入口 | `runtime/`、`presets/`、`testing.ts`、`index.ts`、`knowledge.ts`、`sandbox.ts` | [`CodingAgent`](src/runtime/coding-agent.ts)、[`AgentSession`](src/runtime/agent-session.ts)、[`createWorkspaceTools`](src/runtime/tools/workspace-tools.ts)、[`createAgentSession`](src/presets/create-agent-session.ts) 及窄叶子导出入口。 |

### 治理

| 问题 | 入口 |
| --- | --- |
| 命令会执行什么操作？ | [Shell 语法解析](src/governance/shell/syntax/)与[语义分析](src/governance/shell/analysis/)生成统一的[命令分析结果](src/governance/shell/analyzed-command.ts)。 |
| 谁能批准操作？ | [授权求值器](src/governance/authorization/evaluator.ts)依次检查策略、[可复用授权](src/governance/authorization/grants/)、[模型审核](src/governance/authorization/classifier/)和宿主审批。[端口](src/governance/ports/)定义存储记录的契约。 |
| 哪些数据能离开工作区？ | 会话与 RunCode 共用[信息流策略](src/governance/information-flow/ifc-sink-policy.ts)。[沙箱状态](src/governance/sandbox/sandbox-posture.ts)描述由[进程后端](src/tools/operations/sandbox/)执行的隔离措施。 |
| 哪些证据支持任务完成？ | [验证扩展](src/extensions/builtin/verification-gate.ts)检查[验证证据](src/governance/verification/)并检测[重复失败](src/extensions/builtin/oscillation-detector.ts)。运行时估算[验证间隔](src/runtime/step/verification-interval.ts)。 |

### 工具职责

[回合装配](src/runtime/tools/tool-wiring.ts)选择工具并绑定会话服务。跟踪一次调用时，可以从[注册](src/tools/core/contract.ts)、[派发](src/tools/core/registry.ts)、[调度与钩子](src/tools/execution/)和[权限检查](src/governance/authorization/)入手。[工作区工具指南](../../docs/architecture/tools-skills-mcp.zh-CN.md)说明审批与沙箱行为。

| 改动范围 | 源码入口 |
| --- | --- |
| 文件读写与命令执行 | [filesystem](src/tools/filesystem/) 和 [shell](src/tools/shell/) 定义模型可调用的操作。[operations](src/tools/operations/) 负责本地读写、子进程、系统沙箱和工具链发现。 |
| 外部工具与程序 | [mcp](src/tools/mcp/) 负责外部调用。[code-mode](src/tools/code-mode/) 将嵌套调用绑定到宿主注册表。 |
| 代理状态与结果 | [knowledge](src/tools/knowledge/) 提供记忆与技能工具。[tasks](src/tools/tasks/) 管理任务交接与任务图。[context](src/tools/context/) 读取观察记录并折叠探索片段。[output](src/tools/output/) 负责文本长度限制与结构化 JSON 处理。 |

### 运行时职责

宿主操作从 [`CodingAgent`](src/runtime/coding-agent.ts) 进入，单个无头会话从 [`AgentSession`](src/runtime/agent-session.ts) 进入。两者共用同一个回合执行器。

| 目录 | 职责 |
| --- | --- |
| [session](src/runtime/session/runtime.ts) | 管理跨回合的运行状态。压缩重置上下文窗口，同时保留会话权限、子代理和 Code Mode 存储。 |
| [turn](src/runtime/turn/executor.ts) | 注册请求，处理每次执行的准入，驱动模型循环并结算日志。 |
| [context](src/runtime/context/turn-capture.ts) | 捕获工作区信息，安排提示词布局，选择本次执行的可选参考内容。 |
| [step](src/runtime/step/preparer.ts) | 准备每次模型请求，暂存子代理报告，检查最终预算并生成诊断信息。仅在对应日志写入后确认消费报告。 |
| [tools](src/runtime/tools/tool-wiring.ts) | 为本次执行选中的工具绑定会话服务和拦截器。 |
| [guards](src/runtime/guards/plan-fence-gate.ts) | 检查计划依赖，跨工具调用跟踪敏感数据和不可信数据。 |
| [compaction](src/runtime/compaction/compactor.ts) | 协调手动、回合前和回合内压缩。各路径分别验证允许提交的历史范围。 |

## 运行无头会话

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createAgentSession } from '@mico/coding-agent'

export async function locateCI(provider: ChatProvider, cwd: string) {
  const session = await createAgentSession({
    provider,
    cwd,
    tools: { profile: 'read-only' },
    policy: { approval: 'deny-all' },
    limits: { maxSteps: 6 }
  })
  try {
    const result = await session.prompt('Locate the CI configuration and cite its checks.')
    if (result.aborted) return null
    return result.text
  } finally {
    await session.dispose()
  }
}
```

[`SessionOptions`](src/presets/session-options.ts) 只要求传入 `provider` 与 `cwd`。按需设置 `tools`、`policy`、`limits`、`context`、`storage` 和 `subagents`。`limits.maxDurationMs` 只计算活动时间，重叠的审批等待只扣除一次。

`createAgentSession` 默认使用 `policy.approval` = `'deny-all'`，会拒绝进入审批回调的请求。普通读取仍可执行。可以通过[工具配置](src/runtime/tools/workspace-tools.ts)进一步限制可用的内置工具。

- 有工作区时，默认的 `minimal` 提供 Read、Write、Edit 和 Bash，`read-only` 提供 Read、Glob 和 Grep，`standard` 合并两组工具，`full` 在所需服务可用时添加更多工具。
- `context.promptPreset` 默认为 `minimal`。`context.discoverGuidance` 与 `context.discoverSkills` 均默认为 `false`，独立于工具配置。`full` 默认启用观察结果句柄。自动摘要需要显式配置 `context.autoCompaction`。
- `tools.includeTools` 在按名称合并自定义工具之前筛选内置工具，`tools.excludeTools` 也会筛选合并后的工具。[`tools.setActive()`](src/tools/core/active-tools.ts) 可以在保留缓存声明的同时限制执行。限制权限时还要检查扩展与自定义工具。

## 代码执行与子代理

有工作区的 `full` 会话默认使用 `tools.codeMode` = `'hybrid'`，同时提供 [`RunCode`](src/tools/code-mode/run-code-tool.ts) 和常规工具。`off` 关闭 `RunCode`。`code-only` 在启用 `RunCode` 时将外层工具限制为它和可用的 `ReadToolResult`、`FoldContext`。[`RunCode`](src/tools/code-mode/run-code-tool.ts) 与 [`binding.ts`](src/tools/code-mode/binding.ts) 将 QuickJS-WASM 执行、工作线程池、重放与 SDK 生成委托给 [`@mico/code-mode`](../code-mode/README.zh-CN.md)，而内部调用仍通过[嵌套执行器](src/tools/execution/nested-runner.ts)检查权限。仅改变工具展示无法授予额外权限。

[子代理协调器](src/agents/orchestration/coordinator.ts)提供 `SpawnAgent`、`SendAgent`、`WaitAgents` 和 `StopAgent`。完整无头会话默认使用内存运行记录。用 `subagents: { enabled: false }` 关闭委派。在可直接使用这些工具时，设置 `subagents: { managedDelegation: true, coordination: true }` 可启用[子代理协作](../../docs/architecture/tools-skills-mcp.zh-CN.md#子代理编排)，支持交互式问答与共享发现。

可写子代理可以直接编辑共享工作区。隔离执行需要工作树池与受支持的沙箱。桌面端在[回合策略](../../src/main/ai/session/agent-policy.ts)中分别设置 `sandboxMode` 和 `approvalMode`。无头会话的 `policy.approval` 配置决定宿主如何回应审批请求。

追踪一次委派时，先看[启动规划](src/agents/orchestration/planning/)如何选择上下文和工作区，再沿[执行流程](src/agents/orchestration/execution/)查看子代理的运行循环。[策略](src/agents/orchestration/policies/)管理预算、上下文压缩和证据要求。[通信](src/agents/orchestration/communication/)负责投递实时消息。[状态管理](src/agents/orchestration/state/)跟踪运行记录、任务图更新和工作树决策。[隔离](src/agents/isolation/)负责文件租约、工作树和补丁事务。

## 会话生命周期

每条用户输入开启一个回合。重试保留回合 ID，并为新的执行分配独立 ID。每一步记录一次模型响应和按原始顺序排列的工具调用。通过 `session.history.messages()` 读取重放消息，或用 `storage: { messages }` 将可信历史复制到新会话。`session.history.tree` 提供只读导航，`session.workspace` 管理文件检查点。

- 同一时间只运行一次 `prompt()`。`steer()` 在步骤边界追加纠正，`followUp()` 排队发起新回合。`PromptResult` 汇总所有已处理回合的步骤、轨迹、用量与事件，文本来自最后一个回合。使用文本前先检查 `aborted`。通过 `subscribe()` 可在请求失败时保留此前的事件。
- `tools.list()` 在首次注册前提供预览，之后使用同步后的实际工具列表。模型缓存的声明可能仍包含已停用工具。执行时会再次检查权限。
- `abort()` 和外部取消信号在首次存储刷新期间也有效。`steer()` 会同步拒绝空白、过长或超限的纠正。拒绝的纠正不会自动交给下一轮。再次发送前等待 `session.abort()` 完成。
- 可信的同步校验器 `validateResponse(text)` 成功时返回 `null`，失败时返回格式问题。预算允许时可以再用一步纯文本回复修正，第二次失败会使请求失败。不要在回调中放入隐藏评分规则。
- [会话历史](src/session/memory-session-store.ts)默认保存在内存中，设置 `storage.sessionFile` 可以保存 [JSONL 树](src/session/jsonl-session-store.ts)。空闲时，`history.branch()` 切换重放路径，`history.compact()` 摘要历史，`workspace.checkpoint()` 将当前叶子与可选的[工作区快照](src/workspace/snapshot.ts)配对。`workspace.rewind()` 可能覆盖文件。工作区检查点仅在当前会话实例中有效。`history.tree` 返回只读导航视图。修改返回的条目不会改变历史。
- 工作区检查点优先使用独立的 Git 仓库。Git 捕获失败时，内存备份要求所有纳入快照的普通文件均可读取且每个不超过 4 MiB。目录扫描或内存备份不完整时，创建检查点会失败，避免回退时误删文件。
- 桌面的 [SQLite 存储](../../src/main/ai/session/sqlite-session-store.ts)在派发前记录意图、副作用前记录开始、发布前记录结算。已开始但结果未知的调用会阻塞重试与压缩，直到[核对结果](../../src/main/ai/session/journal/tool-journal-reconcile.ts)。

## 接入 MCP 工具

为使用 `full` 的工作区会话提供 `mcp`。[工具装配](src/runtime/tools/tool-wiring.ts)使用已保存的目录发现工具。外部调用仍需通过策略检查与审批。参见[桌面设置与限制](../../docs/architecture/session-runtime.zh-CN.md#mcp)、[工具、技能与 MCP](../../docs/architecture/tools-skills-mcp.zh-CN.md) 和[上下文与记忆](../../docs/architecture/context-and-memory.zh-CN.md)。

## 验证

运行 `pnpm --filter @mico/coding-agent test`、`pnpm --filter @mico/coding-agent typecheck` 与 `pnpm run verify:tla`（检查 [`models/`](models/) 下的 12 个 TLA+ 协议模型）。涉及测试宿主时，另见[评测与验证](../../docs/architecture/evaluation-and-verification.zh-CN.md)。
