# 编程代理分层与宿主集成

[English](layered-harness.md) · [架构总览](README.zh-CN.md) · [会话执行](session-runtime.zh-CN.md) · [交互式架构浏览器](../diagrams/harness-explorer.html) · [ADR-003](../adr/003-layered-agent-host.zh-CN.md) · [ADR-011](../adr/011-unified-coding-agent-and-code-mode.zh-CN.md)

桌面端的 [SessionHost](../../src/main/ai/session/session-host.ts) 使用 SQLite 持久化并按窗口审批。无头工厂 [createAgentSession](../../packages/coding-agent/src/create-agent-session.ts) 使用内存存储，可选 JSONL 历史。两者都创建 `@mico/coding-agent` 的 [CodingAgent](../../packages/coding-agent/src/runtime/coding-agent.ts)，共用[回合执行器](../../packages/coding-agent/src/runtime/turn/executor.ts)。

![桌面和无头调用方共用 CodingAgent 与模型循环](../diagrams/mico-coding-agent.zh-CN.svg)

按照 [ADR-011](../adr/011-unified-coding-agent-and-code-mode.zh-CN.md)，`@mico/coding-agent` 将工作区工具、治理、上下文组装、知识、子代理编排、扩展与回合运行时统一收敛在同一包内，并由[导入检查](../../scripts/lint/architecture.mjs)强制包内单向分层。它构建于独立的 [`@mico/code-mode`](../../packages/code-mode/README.zh-CN.md) QuickJS-WASM 沙箱底座之上，并对外暴露纯叶子子入口——[`@mico/coding-agent/knowledge`](../../packages/coding-agent/src/knowledge.ts) 与 [`@mico/coding-agent/sandbox`](../../packages/coding-agent/src/sandbox.ts)——使非会话桌面适配器（`memory`、`workspace`、`mcp`、设置与 IPC 处理器）复用契约和工具链发现，而无需引入运行时编排。

## 按行为定位源码

| 变更 | 从这里开始 | 重点检查 |
| --- | --- | --- |
| Provider 请求、模型发现或流格式 | [协议注册表](../../packages/ai-providers/src/provider-registry.ts)与[适配器](../../packages/ai-providers/src/adapters/) | [重放规整](../../packages/ai-providers/src/replay/transform-messages.ts)在切换模型时保持调用 ID 成对。 |
| 重试、续写或工具结算顺序 | [模型循环](../../packages/agent-core/src/loop/model-loop.ts)与[工具批次](../../packages/agent-core/src/loop/tool-batch.ts) | 相关事实先写入 [ExecutionJournal](../../packages/agent-core/src/execution/contracts.ts) 再发布。 |
| 非会话桌面叶子契约 | [`@mico/coding-agent/knowledge`](../../packages/coding-agent/src/knowledge.ts) 与 [`@mico/coding-agent/sandbox`](../../packages/coding-agent/src/sandbox.ts) | 按[导入检查](../../scripts/lint/architecture.mjs)保持两处叶子入口独立于 `runtime/`、`session/`、`agents/` 与 `context/`。 |
| 无头默认配置、发起请求或取消 | [工厂](../../packages/coding-agent/src/create-agent-session.ts)与[会话适配器](../../packages/coding-agent/src/runtime/agent-session.ts) | [宿主测试](../../packages/coding-agent/src/runtime/agent-session.test.ts)覆盖审批、排队和清理。 |
| 模型选择、重试或待发送输入 | [准入](../../packages/coding-agent/src/runtime/turn/admission.ts)与[模型配置](../../packages/coding-agent/src/runtime/session/model-profile.ts) | [ThreadStore](../../packages/coding-agent/src/ports/thread-store.ts) 将预览与 `beginTurn` 分开。 |
| 指令、观察结果压力或检查点 | [上下文采集](../../packages/coding-agent/src/runtime/context/turn-capture.ts)、[步骤准备](../../packages/coding-agent/src/runtime/step/preparer.ts)与[压缩器](../../packages/coding-agent/src/runtime/compaction/compactor.ts) | 移动重放边界附近的内容前，检查[上下文与记忆](context-and-memory.zh-CN.md)。 |
| 工具可用性、审批或路径安全 | [工具组合](../../packages/coding-agent/src/runtime/tools/workspace-tools.ts)、[注册表](../../packages/coding-agent/src/tools/core/registry.ts)、[授权策略](../../packages/coding-agent/src/governance/authorization/evaluator.ts)与[路径检查](../../packages/coding-agent/src/workspace/fs/path-policy.ts) | [工具执行图](../diagrams/mico-tool-execution.zh-CN.html)区分已声明、已授权和已开始的调用。 |
| 代码执行与嵌套调用 | [RunCode](../../packages/coding-agent/src/tools/code-mode/run-code-tool.ts)、[工作线程](../../packages/code-mode/src/sandbox/worker-host.ts)与[嵌套执行器](../../packages/coding-agent/src/tools/execution/nested-runner.ts) | 检查工具筛选、暂停审批和[重放](../../packages/code-mode/src/sandbox/replay-runner.ts)。 |
| 子代理范围与委托修改 | [协调器](../../packages/coding-agent/src/agents/orchestration/coordinator.ts)、[执行器](../../packages/coding-agent/src/agents/orchestration/execution/runner.ts)与[工作树隔离](../../packages/coding-agent/src/agents/isolation/) | 根据[宿主策略](../../src/main/ai/session/agent-policy.ts)、角色与租约判断是否可写。 |
| 授权与计划时效 | [权限双轴](../../packages/protocol/src/types/permissions.ts)、[授权存储](../../src/main/ai/session/stores/approval-grants-repo.ts)与 [PlanFence v3](../../packages/coding-agent/src/runtime/guards/plan-fence-gate.ts) | 检查授权范围，核对依赖漂移是否要求重新规划。 |
| 重放、分支、恢复或持久化 | [会话端口](../../packages/coding-agent/src/ports/session-store.ts)、[内存存储](../../packages/coding-agent/src/session/memory-session-store.ts)与 [SQLite 存储](../../src/main/ai/session/sqlite-session-store.ts) | 从[日志](../../src/main/ai/session/journal/)和[恢复流程图](../diagrams/mico-durability-recovery.zh-CN.html)追踪中断的调用。 |
| 桌面请求或事件 | [协议类型](../../packages/protocol/src/types/)、[运行时校验](../../packages/protocol/src/schemas/)与 [IPC 契约](../../src/shared/ipc/contracts.ts) | [桌面宿主](desktop-host.zh-CN.md)负责校验、发送方身份与窗口投递。 |
| 评测场景、评分或脚本化会话 | [试验执行](../../packages/eval/src/trial-execution.ts)、[评分](../../packages/eval/src/grader.ts)与[测试工具](../../packages/coding-agent/src/testing.ts) | 生产执行路径不能依赖评测包。详见[评测与验证](evaluation-and-verification.zh-CN.md)。 |

## 选择层级

L0–L5 表示调用方需要的能力。L2 与 L3 使用同一个工厂的不同配置。L4 直接向共享运行时提供桌面服务。L5 在可控工作区中运行它。实际包边界由[导入规则](../design.zh-CN.md)独立约束。

![使用或验证代理运行时的六个层级](../diagrams/harness/01-architecture-spectrum.zh-CN.svg)

| 层级 | 公开入口 | 调用方负责 |
| --- | --- | --- |
| L0 · 协议 | `@mico/ai-providers` 的 `createChatProvider` | 消息、流消费、工具校验和执行。 |
| L1 · 循环 | `@mico/agent-core` 的 `runModelLoop` 或 `TextGeneration` | 请求输入、取消以及可选的工具与日志端口。 |
| L2 · 极简会话 | `@mico/coding-agent` 的 `createAgentSession` | Provider、`cwd`、审批策略和清理。 |
| L3 · 工作区会话 | 同一工厂加显式配置 | 项目发现、扩展、可用工具、预算与持久化。 |
| L4 · 桌面 | `@mico/coding-agent` 的 `CodingAgent` | 存储、模型、每回合策略、审批、恢复与关停。 |
| L5 · 测试与评测 | `@mico/coding-agent/testing` 的 `createTestHarness` 或 `@mico/eval` 的 `runPairedEvalSuite` | 测试文件、脚本化响应或 provider、审批配置和独立断言。 |

## 两类宿主共用的回合

![回合准入、授权、执行与结算](../diagrams/harness/02-execution-workflow.zh-CN.svg)

1. **准入。** [CodingAgent](../../packages/coding-agent/src/runtime/coding-agent.ts) 跟踪活跃会话。准入阶段选取模型和策略，预览新输入或解析重试配置，然后准备上下文。存储通过 `beginTurn` 接受本次执行。[TurnRunHandle](../../packages/coding-agent/src/ports/thread-store.ts) 将后续日志写入和结束状态绑定到这次尝试。
2. **组装。** [步骤准备器](../../packages/coding-agent/src/runtime/step/preparer.ts)生成符合预算的历史视图。[工具装配](../../packages/coding-agent/src/runtime/tools/tool-wiring.ts)组合工具配置、扩展工具和可用服务。某项工具禁用执行后，稳定的声明仍可保留在缓存前缀里。
3. **执行。** 模型循环先记录已接受的模型步骤再派发。注册表根据实际工具参数执行策略，并在产生副作用之前记录开始。独立读取可乱序完成，模型历史保留原始请求顺序。详见[工具与审批](tools-skills-mcp.zh-CN.md)。
4. **继续或结算。** 在步骤边界，等待中的纠正可以进入下一次请求。[结算代码](../../packages/coding-agent/src/runtime/turn/active-turn.ts)区分完成、取消与失败。桌面进程在结算之前退出时，按[存储与持久化](storage-and-durability.zh-CN.md)中的规则恢复。

Provider 传输重试在首个分片之前复用准备好的请求。桌面中断后的新尝试重放已持久化的证据。已开始但结果未知的工具调用必须先核对结果。

## 代码导览

### Level 0 · 协议适配器

仅需一次流式请求时，参见 [provider 快速开始](../../packages/ai-providers/README.zh-CN.md#快速开始)。[工厂](../../packages/ai-providers/src/create-provider.ts)按目标协议规整历史。流中可包含文本、推理、工具输入与终止标记 `provider-finish`。调用方处理不完整的流并在执行前校验完整的工具输入。

![上下文投影与跨协议重放](../diagrams/harness/03-replay-dataflow.zh-CN.svg)

### Level 1 · 模型循环

这个示例传入一条用户消息，逐块消费文本。[`runModelLoop`](../../packages/agent-core/README.zh-CN.md) 完成时返回包含 `text`、`messages`、`steps`、`toolTraces`、`usage` 与 `stopReason`（`'completed' | 'stopped_by_hook' | 'wrapped_up'`）的 `AgentRunResult`；通过 `onEvent` 订阅增量流式与生命周期事件。有输出上限且无需工具的文本任务可以使用 `TextGeneration`。

```ts
import { runModelLoop } from '@mico/agent-core'
import type { ChatProvider } from '@mico/ai-providers'

export async function runOneStep(provider: ChatProvider, signal: AbortSignal) {
  await runModelLoop({
    provider,
    signal,
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'Summarize the failure.' }] }],
    thinkingEffort: 'none',
    maxSteps: 1,
    onEvent(event) {
      if (event.type === 'text_delta') console.log(event.delta)
    }
  })
}
```

本示例没有提供工具注册表，模型请求执行工具时会失败。若文本超限需要续写，一步额度已用尽，默认抛出 `StepLimitError`（`limit: 'steps'`，或在 `maxDurationMs` 到期时为 `'time'`）。响应格式修复或子代理等调用方可在 `onAfterStep` 中返回 `{ action: 'wrap_up', continuationPrompt, allowStepOverrun? }` 请求一次禁用工具的收尾步骤（`allowStepOverrun` 默认为 `false`，`true` 可申请超出 `maxSteps` 的一次宽限步骤，但 `maxDurationMs` 仍生效）；重复工具失败禁用工具时也会在 `maxSteps` 内进入同一单步收尾流程。随后循环以 `stopReason: 'wrapped_up'` 结束（若模型擅自请求工具，则抛出 `ToolLoopError`）。等待审批时可暂停循环的活跃计时。

### Level 2 和 3 · 会话配置

下面使用 [createAgentSession](../../packages/coding-agent/README.zh-CN.md)。默认使用极简工具与提示词，关闭项目指导和技能自动发现，`policy.approval` 默认为 `'deny-all'`。该策略拒绝待审批请求，普通读取仍可执行。长时间调查可以开启工作区发现，持久化会话并使用扩展在压缩期间保留检查项名称。

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createAgentSession, defineExtension } from '@mico/coding-agent'

const keepChecks = defineExtension({
  name: 'keep-checks',
  setup(api) {
    api.onBeforeCompact(() => ({ customInstructions: 'Keep failing check names.' }))
  }
})

export async function openInvestigation(provider: ChatProvider, cwd: string, sessionFile: string) {
  return createAgentSession({
    provider,
    cwd,
    storage: { sessionFile },
    tools: {
      profile: 'full',
      codeMode: 'off',
      includeTools: ['Read', 'Glob', 'Grep', 'SearchSkills', 'LoadSkill', 'ReadToolResult']
    },
    subagents: { enabled: false },
    context: { promptPreset: 'standard', discoverGuidance: true, discoverSkills: true },
    policy: { approval: 'deny-all' },
    extensions: [keepChecks],
    limits: { maxSteps: 8 }
  })
}
```

调用方管理返回的会话。等待 `prompt()` 完成，检查 `result.aborted`，并在 `finally` 中调用 `dispose()`。扩展可以在内置工具筛选之后注册自定义工具，因此需确保扩展可信。[`defineExtension`](../../packages/coding-agent/src/extensions/types.ts) 定义钩子契约，[执行器](../../packages/coding-agent/src/extensions/runner.ts)处理超时和错误。

![分支、重放与检查点覆盖范围](../diagrams/harness/04-session-tree-compaction.zh-CN.svg)

三个操作影响不同状态。[`history.branch()`](../../packages/coding-agent/src/session/session-tree.ts) 切换重放路径。`history.compact()` 将已完成的历史摘要用于后续请求。`workspace.rewind()` 可以通过[快照](../../packages/coding-agent/src/workspace/snapshot.ts)恢复文件并把树移回已保存的叶子。会话在内存中最多保留 16 个这样的检查点。单独的 JSONL 树无法恢复这些文件。

### Level 4 · 桌面组合

[SessionHost](../../src/main/ai/session/session-host.ts) 为 `CodingAgent` 装配 `SqliteSessionStore`、`ToolApprovals`、回合策略与遥测。[存储契约](../../packages/coding-agent/src/ports/session-store.ts)组合对话、观察结果与任务进度操作，并支持按需持久化治理、子代理、Code Mode 与上下文折叠状态。桌面实现提供租约与日志，无头实现使用内存会话树。存储实现细节留在各自的端口后面。

[桌面策略](../../src/main/ai/session/agent-policy.ts)分别解析文件系统范围 `sandboxMode` 和审批方式 `approvalMode`。审批请求返回发起窗口，子代理只能收窄继承的权限。定时任务和只读研究目标固定使用 `read-only` 和 `dont-ask`，关闭自动分类与代码模式。定时任务和 Run once 禁用委派。Auto run 在设置允许且剩余预算充足时，最多可使用两个前台只读助手。详见[桌面宿主](desktop-host.zh-CN.md)和[会话执行](session-runtime.zh-CN.md)。

### Level 5 · 确定性测试

[测试工具](../../packages/coding-agent/src/testing.ts)创建临时工作区，使用预设响应并默认自动批准。测试拒绝路径时应显式设置策略。脚本化文本无法证明是否发生写入，应同时检查轨迹与文件。

```ts
import { fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { createTestHarness } from '@mico/coding-agent/testing'

const harness = await createTestHarness({
  files: { 'status.txt': 'pending' },
  policy: { approval: 'deny-all' },
  responses: [
    fauxResponse([fauxToolCall('Write', { file_path: 'status.txt', content: 'done' })]),
    fauxResponse('The write was denied.')
  ]
})
try {
  const result = await harness.prompt('Mark the task done.')
  const trace = result.toolTraces[0]
  const content = await harness.readFile('status.txt')
  if (result.aborted || trace?.errorKind !== 'denied' || content !== 'pending') {
    throw new Error('Expected a denied write and an unchanged file.')
  }
} finally {
  await harness.cleanup()
}
```

[评测试验](../../packages/eval/src/trial-execution.ts)也调用 `createAgentSession`。使用真实 provider 可能产生费用。离线套件与证据要求见[评测与验证](evaluation-and-verification.zh-CN.md)。

## 架构演进（阶段 A → 阶段 B → 阶段 C）

已有集成可按下表选择协议层、模型循环、统一编程代理或测试入口。

![宿主集成与迁移](../diagrams/harness/05-mini-harness-roadmap.zh-CN.svg)

| 原职责 | 当前归属 | 迁移时检查 |
| --- | --- | --- |
| 控制器管理模型历史 | 单次运行用 `runModelLoop`，托管历史用 `createAgentSession` | 需要最终字符串时使用会话结果或有界文本生成。 |
| 分立的极简和工作区宿主 | `@mico/coding-agent` 的 `createAgentSession` 与 `CodingAgent` | 只读工具使用 `tools.profile: 'read-only'`，审批通过 `policy.approval` 设置。 |
| QuickJS-WASM 沙箱与工作线程池 | `@mico/code-mode` 与 `@mico/code-mode/worker` | 保持沙箱底座严格位于 `@mico/coding-agent` 之下，不引入运行时或 Electron 依赖。 |
| 非会话桌面叶子契约 | `@mico/coding-agent/knowledge` 与 `@mico/coding-agent/sandbox` | 通过叶子子入口导入，使 `memory`、`workspace`、`mcp` 与设置模块独立于运行时编排。 |
| 编程代理共享契约 | `@mico/protocol` 与 `@mico/protocol/schemas` | 预加载和渲染进程不得直接导入运行时校验模块。 |
| 测试宿主和仿真响应 | `@mico/coding-agent/testing` 与 `@mico/ai-providers/testing` | 脚本和固定测试数据保留在测试侧。 |

## 架构视图评估

系统上下文图用于查看信任边界，桌面与代理模块图用于定位职责，上下文与恢复流程图用于跟踪请求。[架构决策索引](../adr/README.zh-CN.md)保留设计依据。

### 系统图与工作流

请将 HTML 文件放在同一目录以供离线跳转。选择节点可查看对应源码范围。对于会打开子图的节点，按住 Alt 再点击即可查看详情。GitHub 源码链接需要联网。

每张图都链接到对应 Git 提交中的源码文件和行号范围。

| 图源 | 覆盖范围 | 输出 |
| --- | --- | --- |
| [桌面架构](../diagrams/specs/mico-architecture.zh-CN.json) | Electron 进程、IPC 校验、原生资源和存储归属 | [交互图](../diagrams/mico-architecture.zh-CN.html) · [SVG](../diagrams/mico-architecture.zh-CN.svg) |
| [系统上下文](../diagrams/specs/mico-system-context.zh-CN.json) | 用户、工作区、服务商、MCP 和 Electron 信任边界 | [交互图](../diagrams/mico-system-context.zh-CN.html) · [SVG](../diagrams/mico-system-context.zh-CN.svg) |
| [编程代理](../diagrams/specs/mico-coding-agent.zh-CN.json) | 统一编程代理分层、Code Mode 沙箱、宿主组装、会话存储和共享模型循环 | [交互图](../diagrams/mico-coding-agent.zh-CN.html) · [SVG](../diagrams/mico-coding-agent.zh-CN.svg) |
| [上下文组装](../diagrams/specs/mico-context-assembly.zh-CN.json) | 模型预算、动态上下文和检查点 | [交互图](../diagrams/mico-context-assembly.zh-CN.html) · [SVG](../diagrams/mico-context-assembly.zh-CN.svg) |
| [模型服务](../diagrams/specs/mico-ai-providers.zh-CN.json) | 模型发现、重放、协议选择和流结束检查 | [交互图](../diagrams/mico-ai-providers.zh-CN.html) · [SVG](../diagrams/mico-ai-providers.zh-CN.svg) |
| [桌面回合](../diagrams/specs/mico-runtime-workflow.zh-CN.json) | 准入、事件投递、结算和取消 | [交互图](../diagrams/mico-runtime-workflow.zh-CN.html) · [SVG](../diagrams/mico-runtime-workflow.zh-CN.svg) |
| [持久化与恢复](../diagrams/specs/mico-durability-recovery.zh-CN.json) | 压缩、日志顺序、未知结果、重启恢复和退出收尾 | [交互图](../diagrams/mico-durability-recovery.zh-CN.html) · [SVG](../diagrams/mico-durability-recovery.zh-CN.svg) |
| [工具执行](../diagrams/specs/mico-tool-execution.zh-CN.json) | 批次调度、权限、中断操作和重放顺序 | [交互图](../diagrams/mico-tool-execution.zh-CN.html) · [SVG](../diagrams/mico-tool-execution.zh-CN.svg) |
| [Chat Completions 响应流](../diagrams/specs/mico-provider-stream.zh-CN.json) | SSE 解析、工具参数和完成检查 | [交互图](../diagrams/mico-provider-stream.zh-CN.html) · [SVG](../diagrams/mico-provider-stream.zh-CN.svg) |

[交互式架构浏览器](../diagrams/harness-explorer.html)和五张双语专题图使用[独立图源](../diagrams/harness/specs/)。从仓库根目录运行下列只读检查。去掉 `--check` 可重新生成文件。

```sh
node scripts/docs/render-harness-diagrams.mjs --check
node scripts/docs/build-harness-explorer.mjs --check
```
