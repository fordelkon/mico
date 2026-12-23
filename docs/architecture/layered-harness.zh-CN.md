# 渐进式 Coding Agent Harness 架构设计

[English](layered-harness.md) · [架构总览](README.zh-CN.md) · [交互式架构浏览器](../diagrams/harness-explorer.html) · [会话运行时](session-runtime.zh-CN.md) · [设计原则](../design.md) · [评估与验证](evaluation-and-verification.zh-CN.md) · [宿主接入](../../packages/coding-agent/README.zh-CN.md)

Mico 有两条编程任务执行路径。两者共用模型循环和工具注册表，由各自的宿主决定如何保存历史、审批操作，以及中断后如何恢复。

[定位源码](#按行为定位源码) · [核心原理](#核心原理深度剖析) · [技能、记忆和 MCP](#技能记忆和-mcp) · [示例代码](#渐进式代码导览) · [架构决策](../adr/README.md)

| 入口 | 回合执行路径 | 保留的状态 |
| --- | --- | --- |
| **无头运行** | `createMinimalHarness` 或 `createWorkspaceHarness` → `AgentController` → `runModelLoop` | 内存中的 `SessionTree`。工作区入口还支持将历史写入 JSONL、创建会话分支和保存影子 Git 工作区快照。 |
| **桌面端** | 渲染进程 → 预加载脚本 → 主进程 IPC → `SessionHost` → `CodingAgent` → `runModelLoop` | 四个 SQLite 数据库（`sessions.db`、`memory.db`、`catalog.db`、`providers.db`），包含 MVCC 水位、CAS 产物存储、会话租约、双时态记忆和 FTS5 目录索引。新回合固定检查点，重试沿用该锚点。 |

**两条路径的审批默认值不同。** 无头入口默认对进入审批回调的操作使用 `auto-approve`。嵌入 Mico 时，可提供回调或用 `deny-all` 拒绝这类操作。桌面端把审批交给发起请求的窗口。两条路径的工具策略与拦截器都可以在审批前阻止调用。

跟踪一个桌面回合，可以依次查看[准入与恢复](#执行流水线与安全闸门)、[上下文组装](#跨协议重放预算裁剪与提示词缓存)和[压缩](#只追加会话树与安全切点压缩)。各子系统的完整规格分别见[会话运行时](session-runtime.zh-CN.md)、[存储与持久化](storage-and-durability.zh-CN.md)、[上下文与记忆](context-and-memory.zh-CN.md)、[工具、技能与 MCP](tools-skills-mcp.zh-CN.md)、[桌面宿主](desktop-host.zh-CN.md)和[服务商协议](provider-protocols.zh-CN.md)。也可以打开[桌面总览](../diagrams/mico-architecture.zh-CN.html)、[回合工作流](../diagrams/mico-runtime-workflow.zh-CN.html)或 [Coding Agent 模块图](../diagrams/mico-coding-agent.zh-CN.html)。

![无头运行和桌面端共用模型循环](../diagrams/mico-coding-agent.zh-CN.svg)

## 按行为定位源码

渲染进程展示事件并发送带类型的请求。主进程负责凭据、原生资源和四个 SQLite 数据库。进入代理后，`@mico/coding-agent` 组装请求并应用工作区策略，`@mico/agent-core` 安排执行顺序，`@mico/ai-providers` 按选定协议转换请求和流式响应。

| 修改目标 | 源码入口 | 职责 |
| --- | --- | --- |
| 桌面 IPC | [聊天会话](../../src/renderer/hooks/chat/use-chat-sessions.ts) → [预加载接口](../../src/preload/desktop-api.ts) → [主进程](../../src/main/ipc/register.ts) | [通道清单](../../src/shared/IpcChannel.ts)定义通道。主进程核实调用方并[校验请求和返回值](../../src/main/ipc/define-channel.ts)。参见[桌面宿主](desktop-host.zh-CN.md)。 |
| 持久化四库 SQLite 存储 | [会话库](../../src/main/data/sessions/database.ts)、[记忆库](../../src/main/data/memory/database.ts)、[目录库](../../src/main/data/catalog/catalog-store.ts)、[服务商库](../../src/main/data/providers/database.ts)、[CAS 存储](../../src/main/data/cas-blob-store.ts)、[MVCC 与租约](../../src/main/data/mvcc.ts) | 分别管理 `sessions.db`、`memory.db`、`catalog.db` 与 `providers.db`，提供内容寻址观察结果存储、严格单调 MVCC 水位和带 TTL 围栏的会话租约。参见[存储与持久化](storage-and-durability.zh-CN.md)。 |
| 模型选择 | [Models](../../src/main/ai/models/models.ts) 和[服务商库](../../src/main/ai/models/provider-library.ts) | 关联已启用的模型和服务商。[实例缓存键](../../src/main/ai/models/provider-cache.ts)包含凭据，重试配置摘要排除 API 密钥。 |
| 无头入口 | [最小运行环境](../../packages/coding-agent/src/harness/minimal.ts)、[工作区](../../packages/coding-agent/src/harness/workspace.ts)、[测试](../../packages/coding-agent/src/harness/test.ts) | [控制器](../../packages/coding-agent/src/harness/controller.ts)连接历史、扩展和[当前可用工具](../../packages/coding-agent/src/harness/active-tools.ts)。 |
| 回合准备与生命周期 | [准入](../../packages/coding-agent/src/runtime/turn/admission.ts)、[回合上下文](../../packages/coding-agent/src/runtime/turn/context.ts)、[执行器](../../packages/coding-agent/src/runtime/turn/executor.ts)、[结算](../../packages/coding-agent/src/runtime/turn/settlement.ts) | 读取工作区资料、技能、MCP 和记忆，在 `beginTurn` 前估算必需输入，并管理回合结算与取消。参见[会话运行时](session-runtime.zh-CN.md)。 |
| 模型步骤 | [模型循环](../../packages/agent-core/src/loop/model-loop.ts)和[流式响应收集](../../packages/agent-core/src/loop/assistant-stream.ts) | 汇集一条助手消息，随后[分发工具](../../packages/agent-core/src/loop/tool-batch.ts)或结束。 |
| 模型协议 | [工厂](../../packages/ai-providers/src/create-provider.ts)、[注册表](../../packages/ai-providers/src/provider-registry.ts)和[传输层](../../packages/ai-providers/src/transport/) | 统一规整历史，选取协议适配器，处理 HTTP 协商与流完成性校验。参见[服务商协议](provider-protocols.zh-CN.md)。 |
| 工具访问、技能与 MCP | [桌面策略](../../src/main/ai/session/agent-policy.ts)、[授权](../../packages/coding-agent/src/tools/permissions.ts)、[技能静态检查](../../packages/coding-agent/src/skills/lint.ts)、[技能信任评级](../../packages/coding-agent/src/skills/trust.ts)、[MCP 工具](../../packages/coding-agent/src/tools/mcp-tools.ts)、[MCP 连接池](../../src/main/ai/mcp/servers.ts) | 执行权限、钩子、Lethal Trifecta 防护、6 规则技能检查、4 级信任评级、MCP 热连接 TTL/TOCTOU 复验与出站 Presenter 脱敏。参见[工具、技能与 MCP](tools-skills-mcp.zh-CN.md)。 |
| 混合检索与符号大纲 | [混合 BM25](../../packages/coding-agent/src/search/hybrid-bm25.ts)和[符号大纲](../../packages/coding-agent/src/workspace/symbol-outline.ts) | 零依赖多语言 BM25 排序（含负向触发词惩罚）以及覆盖 29 种代码/配置/文档后缀的 JumpTable 符号大纲。 |
| 上下文压力、折叠与 PlanFence v2 | [请求投影](../../packages/coding-agent/src/context/provider-input.ts)、[日志压缩器](../../packages/coding-agent/src/context/log-crusher.ts)、[FoldContext](../../packages/coding-agent/src/tools/fold-context-tool.ts)、[PlanFence v2](../../packages/coding-agent/src/tools/task-progress-tool.ts)、[摘要生成器](../../packages/coding-agent/src/context/compaction/summarizer.ts) | 原文保真压缩长日志/diff、在工作视图上折叠已完成探索段、校验文件/符号/git-HEAD/记忆版本漂移并生成检查点。参见[上下文与记忆](context-and-memory.zh-CN.md)。 |
| 评测与形式化验证 | [场景](../../packages/coding-agent/src/eval/scenarios/index.ts)、[评分器](../../packages/coding-agent/src/eval/grader.ts)、[上下文用例](../../scripts/eval/context-offline.mjs)、[TLA+ 验证器](../../scripts/formal/verify-tla.mjs) | 分别检验工作区结果、离线/在线上下文投递以及 12 个 TLA+ 形式化模型。参见[评估与验证](evaluation-and-verification.zh-CN.md)。 |

## 分层 Harness 光谱

层级表示可选能力。L2 和 L3 共用控制器，L4 直接调用模型循环并传入持久化 SQLite 日志，L5 封装 L3 用于测试。一个桌面请求无需逐层创建六个运行环境。

![L0–L5 渐进式 Harness 光谱与强制包边界](../diagrams/harness/01-architecture-spectrum.zh-CN.svg)

### Harness 层级选型决策矩阵

| 层级 | 适用需求 | 默认行为与边界 |
| --- | --- | --- |
| L0 · `createChatProvider` | 流式通信或模型发现 | 调用方提供历史和工具。适配器不决定工具能否执行。 |
| L1 · `runModelLoop` / `createAgentController` | 步骤调度、取消或排队输入 | 控制器增加历史、途中纠正和后续任务队列。宿主提供执行能力。 |
| L2 · `createMinimalHarness` | 单项编程脚本 | 有工作区时默认注册 `Read`、`Write`、`Edit` 和 `Bash`。项目说明需显式传入。 |
| L3 · `createWorkspaceHarness` | 发现工作区资料、分支、快照或压缩 | 默认使用最小工具集。选择 `full` 后，可使用内置技能工具访问已发现的技能。JSONL 和自动压缩需单独开启。 |
| L4 · `CodingAgent` | 多会话运行，由宿主管理存储、租约和审批 | 桌面端提供四库 SQLite 存储栈（`sessions.db` MVCC 日志 + CAS 存储 + 租约、`memory.db` 双时态 MVCC/FTS5、`catalog.db` MVCC/FTS5、`providers.db`）、窗口隔离审批与项目策略。自定义宿主可用 `InMemorySessionStore` 临时运行。 |
| L5 · `createTestHarness` | 可重复的工具、缓存和重放测试 | 使用脚本化模型响应、临时目录和事件记录。默认关闭环境发现。未替换的文件工具仍会访问磁盘。 |

## 核心原理深度剖析

下文概括跨层架构原则；完整的状态机、字节/token 阈值、表结构与恢复契约请查阅对应的子系统权威文档。

### 执行流水线与安全闸门

![回合准入、工具授权和结果结算](../diagrams/harness/02-execution-workflow.zh-CN.svg)

1. **准入。** 渲染进程先订阅事件，再调用 `startTurn`。主进程校验发送方。对于新请求，[准入模块](../../packages/coding-agent/src/runtime/turn/admission.ts)先预览历史、确定模型并收集必需上下文，随后才调用 `beginTurn`。重试沿用原执行配置与已固定检查点。
2. **运行模型步骤。** 文本可即时流式展示。桌面日志先记录已接收的助手步骤，再分发工具。输出超限导致截断的调用只生成错误结果，不会执行。模型请求重试复用已组装输入；正在运行的工具结算后，用户纠正进入下一个获准执行的步骤。
3. **审查调用。** [调度器](../../packages/coding-agent/src/tools/execution/batch.ts)只把相邻且可安全并发的调用编在同一批。[拦截器](../../packages/coding-agent/src/tools/execution/interceptors.ts)遵循 fail-closed 原则，可要求审批、阻止调用或改写参数（改写后重查并发安全）。[注册表](../../packages/coding-agent/src/tools/registry.ts)按最终参数校验和授权。
4. **执行与记录。** 桌面[工具日志](../../src/main/ai/session/journal/tool-journal.ts)在执行前持久化启动，在发布完整结果前持久化结算。[重放](../../packages/coding-agent/src/session/tool-replay.ts)按提交顺序恢复结果。工具已启动但结果未知时，原回合禁止自动重试。
5. **结束或取消。** [结算模块](../../packages/coding-agent/src/runtime/turn/settlement.ts)持久化完成结果后才报告成功。取消通知可立即到达界面，同时工具和存储继续收尾。重启后，主进程标记中断的运行供恢复。

**审批与 Lethal Trifecta 治理。** [权限策略](../../packages/coding-agent/src/tools/permission-policy.ts)对文件写入、受保护路径、敏感凭据读取、持久化记忆写入和外部 MCP 调用设闸；桌面 [ToolApprovals](../../src/main/ai/session/approvals.ts) 将审批绑定到所属窗口，并在通过后[复核规范路径](../../packages/coding-agent/src/tools/path-policy.ts)。[会话状态](../../packages/coding-agent/src/runtime/session-runtime.ts)同时跟踪 Lethal Trifecta 前两翼（`privateDataRead` 与 `untrustedExternalIngested`）：两者均已触发时，在[回合上下文](../../packages/coding-agent/src/runtime/turn/context.ts)中调用非只读 `openWorldHint` MCP 工具会强制弹出高危确认提示。完整执行、审批与恢复契约见[会话运行时](session-runtime.zh-CN.md)、[存储与持久化](storage-and-durability.zh-CN.md)、[工具、技能与 MCP](tools-skills-mcp.zh-CN.md)、[工具执行图](../diagrams/mico-tool-execution.zh-CN.html)与[恢复流程图](../diagrams/mico-durability-recovery.zh-CN.html)。

### 跨协议重放、预算裁剪与提示词缓存

打开[上下文组装图](../diagrams/mico-context-assembly.zh-CN.html)查看一次桌面请求的内容；[重放图](../diagrams/harness/03-replay-dataflow.zh-CN.svg)继续追踪请求如何交给模型服务。

**稳定前缀排布。** 必需回合上下文（已捕获的记忆参考资料与显式技能调用）在 `beginTurn` 前锁定；可选目录、交接与技能建议在第一步按空间决定是否纳入，并在本尝试后续步骤中保持锁定，以确保 KV-cache 前缀字节稳定。

| 位置 | 内容 | 放置原因 |
| --- | --- | --- |
| 前缀 | 系统提示、标明来源的工作区说明和已纳入的技能目录。工具声明随消息一同发送。 | 让未变更的材料保持稳定；工作区文本保持用户角色。 |
| 重放历史 | 已固定的检查点及其尚未覆盖的历史，包括当前请求和已接收的显式技能内容。 | 从选定历史还原成对的工具调用和结果。 |
| 回合边界 | 当前技能匹配、经 PlanFence 校验的交接信息和已保存的记忆参考资料。 | 将本次请求专属的信息放在原请求附近，重试时仍保留其位置。 |
| 后续步骤 | 模型回复、工具结果、用户纠正、尾部锁定的局部说明以及可选临时用量提示。 | 在发现局部说明时追加，不改写前缀字节；用量提示不写入持久化历史。 |

**输入预算与工作视图压缩。** 桌面端与模型设置共用[输入预算计算](../../packages/coding-agent/src/contracts/context-budget.ts)和八类[上下文估算器](../../packages/coding-agent/src/context/context-estimator.ts)（依据服务商实际回报用量滚动校准）。发往模型前，[请求投影](../../packages/coding-agent/src/context/provider-input.ts)在不修改持久化日志的前提下，通过确定性[日志/diff 压缩器](../../packages/coding-agent/src/context/log-crusher.ts)、可由 [ReadToolResult](../../packages/coding-agent/src/tools/read-tool-result.ts) 回读的内容寻址结果句柄、模型主动发起的 [FoldContext](../../packages/coding-agent/src/tools/fold-context-tool.ts) 摘要折叠以及覆盖 29 种后缀的[符号大纲](../../packages/coding-agent/src/workspace/symbol-outline.ts)缩短工作副本。通过 [RecordTaskProgress](../../packages/coding-agent/src/tools/task-progress-tool.ts) 生成的交接附带 PlanFence v2 文件、符号、git-HEAD 与记忆版本指纹，注入前检测过时假设。

**跨协议重放。** [重放锚点](../../packages/coding-agent/src/context/replay-anchors.ts)核对消息与工具定义，避免旧续接 ID 带回已压缩历史。[协议规整](../../packages/ai-providers/src/replay/)剔除不兼容推理并补全落单调用。精确字节/token 上限见[上下文与记忆](context-and-memory.zh-CN.md)，线缆协议细节见[服务商协议](provider-protocols.zh-CN.md)（[协议图](../diagrams/mico-ai-providers.zh-CN.html) · [Chat Completions 流程](../diagrams/mico-provider-stream.zh-CN.html)）。

#### 技能、记忆和 MCP

- **技能。** [发现阶段](../../packages/coding-agent/src/skills/snapshot.ts)先解决同名冲突再应用禁用配置，执行 6 规则[静态检查](../../packages/coding-agent/src/skills/lint.ts)与 4 级[信任评级](../../packages/coding-agent/src/skills/trust.ts)（`REJECT` 自动禁用模型调用），并将条目索引至 `catalog.db`。检索使用带负向触发词惩罚的[混合 BM25](../../packages/coding-agent/src/search/hybrid-bm25.ts)。渐进披露通过 [SearchSkills、LoadSkill 与 ReadSkillResource](../../packages/coding-agent/src/tools/skill-tools.ts) 分离元数据、正文与资源；经验证的可复用流程可通过 [SaveSkill](../../packages/coding-agent/src/tools/save-skill.ts) 独占创建。
- **记忆。** [桌面记忆服务](../../src/main/ai/memory/memories.ts)在 `memory.db` 中以双时态 MVCC 版本 + FTS5 预过滤存储知识，支持回合级快照隔离（`openContext()`）、宿主强制来源/污点标记（阻断来自不可信上下文的 `hard_guardrail` 写入）以及带版本的墓碑防复活守卫。[召回模块](../../src/main/ai/memory/recall.ts)在海量噪声偏好下仍锚定 `hard_guardrail` 约束；[记忆参考投影](../../packages/coding-agent/src/memory/reference.ts)依据写入回执去重，压缩不修改持久化记忆。
- **MCP。** 项目回合仅固定暴露 [SearchMcpTools 与 CallMcpTool](../../packages/coding-agent/src/tools/mcp-tools.ts) 两个元工具（辅以紧凑 L0 服务能力图），保证前缀字节稳定不受目录规模影响。[桌面 MCP 宿主](../../src/main/ai/mcp/servers.ts)维护版本绑定连接池：干净的非破坏性调用走 60 秒热连接 TTL 校验快路径，破坏性/冷连接/脏目录/过期调用强制执行实时目录复验；出站 Presenter 防火墙自动脱敏密钥并限制内联体积，超长结果溢出至 `ReadToolResult`。

精确阈值、Schema 与安全规则见[工具、技能与 MCP](tools-skills-mcp.zh-CN.md)、[上下文与记忆](context-and-memory.zh-CN.md)以及 [MCP 配置](session-runtime.zh-CN.md#mcp)。

### 只追加会话树与安全切点压缩

![只追加 SessionTree、JsonlSessionStore 与安全切点压缩](../diagrams/harness/04-session-tree-compaction.zh-CN.svg)

- **无头运行（L3）。** [SessionTree](../../packages/coding-agent/src/session/session-tree.ts) 与 [JsonlSessionStore](../../packages/coding-agent/src/session/jsonl-session-store.ts) 以只追加方式保留每条分支。[工作区压缩](../../packages/coding-agent/src/harness/compaction.ts)选取不拆散工具调用与结果的[安全切点](../../packages/coding-agent/src/context/compaction/cut-point.ts)。文件恢复通过独立的[影子 Git 工作区快照](../../packages/coding-agent/src/workspace/snapshot.ts)完成。
- **桌面端（L4）。** [自动压缩](../../packages/coding-agent/src/runtime/compaction/automatic.ts)在新回合准入时最多运行一次（连续失败后触发熔断器），由[持久化压缩器](../../packages/coding-agent/src/runtime/compaction/compactor.ts)按已完成回合划界。提交前复核来源摘要与执行配置，失败或取消时原历史不受影响。
- **共享摘要器与约束保护。** 两条路径共用[摘要生成器](../../packages/coding-agent/src/context/compaction/summarizer.ts)（满足空间时带 `toolChoice: 'none'` 复用活跃缓存前缀，否则回退到有界的 [JSONL 分批规划](../../packages/coding-agent/src/context/compaction/summary-input.ts)）。提取的 `<pinned-constraints>`、文件活动、已确认失败和 `<eviction-landmarks>` CAS 句柄优先级高于模型生成的正文；检查点只作为历史证据，不授予权限。

完整 token 上限、分批重试次数与熔断规则见[上下文与记忆](context-and-memory.zh-CN.md)与[会话运行时](session-runtime.zh-CN.md)。

## 渐进式代码导览

示例使用各包公开的接口。L0、L1、L4 和 L5 使用脚本化响应。L2 和 L3 需要模型服务和工作区，运行前请替换示例中的路径和模型 ID。

### Level 0：Provider 基底（`@mico/ai-providers`）

将会话转换为另一家服务商可用的历史，再读取脚本化响应流。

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
// Foreign reasoning is stripped and the orphaned tool call is closed with an error tool-result.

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

通过控制器观察流式文本并排入后续任务。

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

用最小工具集检查文件。此例拒绝进入审批流程的写入和命令请求。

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
  approval: 'deny-all',
  maxSteps: 12,
  cacheRetention: 'short'
})

const result = await harness.prompt('Review the assertion in src/parser.ts and explain its assumptions.')
console.log(result.text, result.toolTraces.length, result.usage.totalTokens)
```

### Level 3：可扩展工作区 Harness（`@mico/coding-agent`）

保存会话并从同一分支点探索两个方案。示例中的钩子提供额外拦截，实际可用能力由工具集和宿主策略控制。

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
  approval: 'deny-all',
  extensions: [guardExtension],
  autoCompaction: { enabled: true, budgetTokens: 48_000, midTurn: true }
})

try {
  const turn1 = await harness.prompt('Audit the auth middleware.')
  const branchPoint = harness.getTree().leafId

  await harness.prompt('Describe refactor option A without changing files.')
  harness.branch(branchPoint) // Rewind to explore an alternative without losing option A.
  await harness.prompt('Describe a second option without changing files.')

  const compaction = await harness.compact({ keepRecentTokens: 4_000 })
  console.log(turn1.text, compaction.readFiles, compaction.modifiedFiles)
} finally {
  await harness.dispose()
}
```

### Level 4：耐用宿主（`CodingAgent` + SQLite MVCC/CAS `SessionStore`）

桌面端由 [SessionHost](../../src/main/ai/session/session-host.ts) 将 `CodingAgent` 接入 SQLite MVCC/CAS [SessionStore](../../src/main/ai/session/sqlite-session-store.ts)、窗口隔离审批、双时态记忆和 MCP 连接池（详见[存储与持久化](storage-and-durability.zh-CN.md)）。以下示例改用 `InMemorySessionStore` 和拒绝回调在内存中演练 `CodingAgent`。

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
  requestApproval: async () => false,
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

在临时文件上执行预设编辑，检查文件内容和工具事件。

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

包导出和 `architecture/process-imports` 共同约束[导入边界](../design.md#enforce-boundaries-with-mechanisms-not-vigilance)。渲染进程和预加载脚本仅导入 `@mico/coding-agent/contracts`，可执行代理代码只运行于 Node 宿主。

- **代理循环接缝。** `ChatProvider` 提供响应流；`ToolExecutionPort` 每次接收一批调用以及取消信号、输出和结算回调；无头入口通过 `AgentHistoryPort` 记录已完成步骤，而桌面端将 `ExecutionJournal` 直接注入循环，以便在步骤进行中逐项持久化工具启动和结果。
- **桌面数据接缝（`src/main/data/`）。** 将 SQLite 生命周期、迁移、WAL/busy-timeout 参数与底层原语隔离在业务服务之外：[CasBlobStore](../../src/main/data/cas-blob-store.ts)（内容寻址 gzip/分块对象与 FTS5 产物检索）、[MvccClock 与 SessionLeaseManager](../../src/main/data/mvcc.ts)（单调 `mvcc_tx` 水位与抗崩溃会话围栏租约）、[CatalogStore](../../src/main/data/catalog/catalog-store.ts)（`catalog.db` MVCC + FTS5 技能与 MCP 目录索引）、[MemoryDatabase](../../src/main/data/memory/database.ts)（`memory.db` 双时态 MVCC + FTS5 及 POSIX `0o600` 权限）、[SessionDatabase](../../src/main/data/sessions/database.ts)（`sessions.db`）和 [ProviderDatabase](../../src/main/data/providers/database.ts)（`providers.db`）。参见[存储与持久化](storage-and-durability.zh-CN.md)。
- **共享检索接缝（`packages/coding-agent/src/search/`）。** [searchHybridBm25](../../packages/coding-agent/src/search/hybrid-bm25.ts) 为技能发现、MCP 检索、提示候选排序与记忆召回提供统一的零依赖多语言排序引擎（标识符拆分、CJK 二元组、拼写容错、邻近加权、负向触发双列评分与拒答诊断）。

### 回合状态与中断恢复

| 生命周期 | 负责模块 | 记录或派生的状态 |
| --- | --- | --- |
| 会话（持久化） | [存储契约](../../packages/coding-agent/src/session/session-store.ts)、[SQLite 实现](../../src/main/ai/session/sqlite-session-store.ts)、[CAS 存储](../../src/main/data/cas-blob-store.ts)、[租约管理](../../src/main/data/mvcc.ts) | [运行记录](../../src/main/ai/session/runs.ts)固定检查点与配置；[检查点存储](../../src/main/ai/session/journal/checkpoints.ts)校验覆盖范围和来源摘要；`CasBlobStore` 锚定保留的观察句柄；`SessionLeaseManager` 对运行/压缩/删除施加租约围栏。 |
| 会话缓存 | [SessionRuntime](../../packages/coding-agent/src/runtime/session-runtime.ts) | 用量校准、观察结果、`activeFolds`、Lethal Trifecta 状态（`privateDataRead`、`untrustedExternalIngested`）、尾部锁定局部说明与重放锚点。压缩重置派生状态并保留已锚定句柄。 |
| 单次尝试 | [执行器](../../packages/coding-agent/src/runtime/turn/executor.ts) | 在结算前管理活动请求、途中纠正队列、取消信号和日志句柄。 |
| 单步 | [步骤输入](../../packages/coding-agent/src/extensions/step-projection.ts) | 转换后的快照只使用一次，并保留快照生成后收到的用户纠正。 |
| 跨回合 | [任务进度 / PlanFence v2](../../packages/coding-agent/src/tools/task-progress-tool.ts)和[双时态记忆](../../src/main/ai/memory/memories.ts) | 会话交接携带文件/符号/git-HEAD/记忆版本指纹；持久化知识归属 `memory.db` 中的用户或已注册项目作用域，由回合级 MVCC 快照隔离读取。 |

## 核心地基设计决策

### 1. 零 SDK Provider 基底与跨 Provider 重放规整（`@mico/ai-providers`）

OpenAI Responses、Chat Completions、Anthropic Messages 和 Ollama 各有原生 `fetch` 适配器。[协议处理](../../packages/ai-providers/README.md)将可选特性协商和工具调用解析分开。响应流缺少终止事件时抛出 `incomplete_stream`。参见[服务商协议](provider-protocols.zh-CN.md)与 [ADR-004](../adr/004-provider-normalization.md)。

### 2. 无策略核心循环（`@mico/agent-core`）

[核心循环](../../packages/agent-core/README.md)在不引入 Node 内置模块的前提下负责步骤上限、重试时机、重复失败守卫和终止条件。辅助请求使用有界的 `TextGeneration`，拒绝工具调用和超长输出。工作区与审批决策留给调用方。参见 [ADR-003](../adr/003-layered-agent-host.md)。

### 3. 可插拔工具、信任分层提示词、混合检索与类型化扩展（`@mico/coding-agent`）

[工作区工具](../../packages/coding-agent/src/tools/workspace-tools.ts)按工具集和依赖装配能力；`setActiveTools()` 在不改动工具声明的前提下收窄可执行集合。[混合 BM25](../../packages/coding-agent/src/search/hybrid-bm25.ts) 附带负向触发抑制完成技能与 MCP 排序，[技能静态检查与信任评级](../../packages/coding-agent/src/skills/trust.ts)隔离高危技能。[扩展执行器](../../packages/coding-agent/src/extensions/runner.ts)按顺序运行钩子，[内置验证与评审](../../packages/coding-agent/src/extensions/builtin/frontier.ts)按需启用。参见[工具、技能与 MCP](tools-skills-mcp.zh-CN.md)。

### 4. 树状会话、影子 Git 回溯、上下文折叠与共享热缓存压缩（`@mico/coding-agent`）

分支决定重放条目，`checkpointWorkspace()` / `rewindWorkspace()` 独立管理文件快照。主动 [FoldContext](../../packages/coding-agent/src/tools/fold-context-tool.ts) 覆盖层与确定性[日志压缩](../../packages/coding-agent/src/context/log-crusher.ts)在不改写持久化事件的情况下回收工作视图空间；桌面[重放](../../src/main/ai/session/journal/replay.ts)基于日志事件与固定检查点还原回合。参见[上下文与记忆](context-and-memory.zh-CN.md)与 [ADR-005](../adr/005-prefix-immutable-context.md)。

### 5. 四库 MVCC/CAS/FTS5 存储与 TLA+ 形式化验证（桌面宿主）

桌面持久化将会话、双时态记忆、技能/MCP 目录与服务商配置拆分为四个 SQLite 数据库，以单调 MVCC 水位、CAS 产物存储与抗崩溃租约协同管理。12 个 TLA+ 状态模型在 CI 中持续验证并发、重试、租约/准入、MCP 复验、审批生命周期与双时态记忆不变量。参见[存储与持久化](storage-and-durability.zh-CN.md)与[形式化验证（TLA+）](evaluation-and-verification.zh-CN.md#形式化验证tla)。

## Pi v1.10.0 设计理念与 Mico 桌面安全保证对照

早期架构借鉴了 [Pi](https://pi.dev) 的精简工具集、跨协议规整、只追加会话树、扩展钩子和切点压缩。Mico 自行实现线缆适配器，并在无头人体工程学之外提供宿主级持久化、安全与形式化保障：

| 维度 | 源自 Pi 的无头原语 | Mico 桌面安全保证 |
| --- | --- | --- |
| 历史与外部副作用 | 只追加 `SessionTree` 与 JSONL 分支 | 无头分支永不替代桌面日志对外部操作的记录；已启动但结果未知的调用会阻止回合自动重试（[ADR-002](../adr/002-durable-journal-replay.md)、[ADR-006](../adr/006-side-effect-governance.md)）。 |
| 存储持久性与并发 | 单进程 JSONL 与内存互斥 | 四库 SQLite，结合 `MvccClock`、`CasBlobStore` 内容寻址存储与带 TTL 围栏的 `SessionLeaseManager` 租约（[存储与持久化](storage-and-durability.zh-CN.md)）。 |
| 持久化记忆 | 平面提示词注入或外部文本文件 | 双时态 MVCC + FTS5 `memory.db`、回合快照隔离、无损 `rollback`、宿主强制来源/污点标记（阻断不可信 `hard_guardrail` 写入）及带版本的墓碑守卫（[上下文与记忆](context-and-memory.zh-CN.md)）。 |
| 技能安全 | 本地 `SKILL.md` 发现 | 6 规则静态检查 + 4 级信任评级（`SAFE`/`CAUTION`/`UNSAFE`/`REJECT`），命中提示注入、密钥外泄或持久化后门时自动禁用模型调用（[工具、技能与 MCP](tools-skills-mcp.zh-CN.md)）。 |
| 外部 MCP 与防外泄 | 直接转发工具调用 | 窗口隔离审批、Lethal Trifecta 防护（`privateDataRead` + `untrustedExternalIngested` + 开放世界写入）、60 秒热连接 TTL 快路径与破坏性/脏目录/过期强制复验、以及出站 Presenter 密钥脱敏防火墙（[工具、技能与 MCP](tools-skills-mcp.zh-CN.md)）。 |
| 并发正确性 | 单元测试 | 12 个 TLA+ 模型在每次 CI 上验证安全不变量、转移性质、无死锁与弱公平活性（[评估与验证](evaluation-and-verification.zh-CN.md#形式化验证tla)）。 |

## 架构演进（阶段 A → 阶段 B → 阶段 C）

本路线图按三个阶段追踪架构里程碑。下列待办事项仍属提案，无既定发布日期。

![渐进式 Mini Harness 演进路线图（阶段 A → B → C）](../diagrams/harness/05-mini-harness-roadmap.zh-CN.svg)

### 阶段 A（已落地）— 渐进式 L0–L5 基座

L0–L5 入口、零 SDK 协议适配器、无策略核心循环与确定性测试 Harness 均已落地。运行 `pnpm eval --suite context-offline` 可一次性校验全部五项离线上下文探针（技能、MCP、记忆与守卫约束锚定、混合 BM25 路由与日志压缩器、以及小窗口压缩）。参见[评估与验证](evaluation-and-verification.zh-CN.md)。

### 阶段 B — 持久化上下文、治理与形式化验证

**已落地。**
- 四库 SQLite MVCC/CAS/FTS5 存储（`sessions.db`、`memory.db`、`catalog.db`、`providers.db`）、`CasBlobStore` 与 `SessionLeaseManager`。
- 双时态持久化记忆，支持回合快照隔离、`asOf`/`rollback`、来源/污点强制校验及 TypeRetrieve `hard_guardrail` 锚定。
- 多语言[混合 BM25](../../packages/coding-agent/src/search/hybrid-bm25.ts) 检索（含负向触发抑制与拒答诊断）。
- 确定性原文保真[日志/diff 压缩](../../packages/coding-agent/src/context/log-crusher.ts)、模型主动 [FoldContext](../../packages/coding-agent/src/tools/fold-context-tool.ts) 与覆盖 29 种后缀的[符号大纲](../../packages/coding-agent/src/workspace/symbol-outline.ts)。
- 6 规则[技能检查](../../packages/coding-agent/src/skills/lint.ts)、4 级[信任评级](../../packages/coding-agent/src/skills/trust.ts)、Lethal Trifecta 会话守卫、以及带 60 秒热连接 TTL/TOCTOU 复验和出站 Presenter 防火墙的 MCP 有状态连接池。
- [RecordTaskProgress](../../packages/coding-agent/src/tools/task-progress-tool.ts) 中的 PlanFence v2 文件/符号/git-HEAD/记忆版本漂移检测。
- 显式[遥测回调](../../packages/agent-core/src/telemetry.ts)、支持热前缀分叉的只读 [DelegateResearch](../../packages/coding-agent/src/tools/delegate-research-tool.ts)、宿主可注入工作区操作以及把关 CI 的 **12 个 TLA+ 形式化模型**。

**待实现。**
- 具备等效规范路径与审批校验的虚拟文件系统宿主适配器。
- 经崩溃、重启与单次执行重试验证的桌面回合内压缩及可视化分支导航。
- 具备独立工具、时间与 token 预算上限的可编程子代理。

### 阶段 C — 前沿自治 Harness 地平线

**已落地。** [配对 A/B 评测器](../../packages/coding-agent/src/eval/)与[真实模型上下文探针](../../scripts/eval/context-live.mjs)支持跨 Anthropic / OpenAI 双协议对照评测（真实请求会消耗服务商额度）。

**待实现。**
- 隔离变更并经补丁审查合并的可写子代理沙箱。
- 与当前词法/BM25 召回做准确率、遗漏率与跨项目隔离对比的后台语义记忆整合。
- 具备持久化预算、跨重启审批失效与未知副作用阻断闸门的可恢复自治目标，并随模型演进复评可选提示与验证门槛。[调研索引](https://github.com/ai-boost/awesome-harness-engineering)

## 架构视图评估

系统上下文图用于查看信任边界，桌面与代理模块图用于定位职责，上下文与恢复流程图用于跟踪请求。[架构决策索引](../adr/README.md)保留设计依据。

仓库内置的五张双语专题 SVG 与[交互式架构浏览器](../diagrams/harness-explorer.html)由 `scripts/docs/` 直接根据规范生成并校验。下表列出的九张外部 Archify 视图反映较早基线，待使用 Archify 3.4.0 重新生成（涵盖最新架构的优化提示词见 [Archify 优化提示词](../diagrams/archify/optimization-prompts.md)）。

### Archify 系统图与工作流

请将 HTML 文件放在同一目录以供离线跳转。选择节点可查看对应源码范围。对于会打开子图的节点，按住 Alt 再点击即可查看详情。GitHub 源码链接需要联网。

修改行为时编辑对应的 JSON。每张图都固定了源码引用的 Git 版本。更新 `meta.repository.revision` 前，应按新提交核对引用行号。

| 图源 | 覆盖范围 | 输出 |
| --- | --- | --- |
| [桌面架构](../diagrams/archify/mico-architecture.zh-CN.json) | Electron 进程、IPC 校验、原生资源和存储归属 | [交互图](../diagrams/mico-architecture.zh-CN.html) · [SVG](../diagrams/mico-architecture.zh-CN.svg) |
| [系统上下文](../diagrams/archify/mico-system-context.zh-CN.json) | 用户、工作区、服务商、MCP 和 Electron 信任边界 | [交互图](../diagrams/mico-system-context.zh-CN.html) · [SVG](../diagrams/mico-system-context.zh-CN.svg) |
| [编程代理](../diagrams/archify/mico-coding-agent.zh-CN.json) | 无头与桌面执行路径、会话存储和共享模型循环 | [交互图](../diagrams/mico-coding-agent.zh-CN.html) · [SVG](../diagrams/mico-coding-agent.zh-CN.svg) |
| [上下文组装](../diagrams/archify/mico-context-assembly.zh-CN.json) | 模型预算、动态上下文和检查点 | [交互图](../diagrams/mico-context-assembly.zh-CN.html) · [SVG](../diagrams/mico-context-assembly.zh-CN.svg) |
| [模型服务](../diagrams/archify/mico-ai-providers.zh-CN.json) | 模型发现、重放、协议选择和流结束检查 | [交互图](../diagrams/mico-ai-providers.zh-CN.html) · [SVG](../diagrams/mico-ai-providers.zh-CN.svg) |
| [桌面回合](../diagrams/archify/mico-runtime-workflow.zh-CN.json) | 准入、事件投递、结算和取消 | [交互图](../diagrams/mico-runtime-workflow.zh-CN.html) · [SVG](../diagrams/mico-runtime-workflow.zh-CN.svg) |
| [持久化与恢复](../diagrams/archify/mico-durability-recovery.zh-CN.json) | 压缩、日志顺序、未知结果、重启恢复和退出收尾 | [交互图](../diagrams/mico-durability-recovery.zh-CN.html) · [SVG](../diagrams/mico-durability-recovery.zh-CN.svg) |
| [工具执行](../diagrams/archify/mico-tool-execution.zh-CN.json) | 批次调度、权限、中断操作和重放顺序 | [交互图](../diagrams/mico-tool-execution.zh-CN.html) · [SVG](../diagrams/mico-tool-execution.zh-CN.svg) |
| [Chat Completions 响应流](../diagrams/archify/mico-provider-stream.zh-CN.json) | SSE 解析、工具参数和完成检查 | [交互图](../diagrams/mico-provider-stream.zh-CN.html) · [SVG](../diagrams/mico-provider-stream.zh-CN.svg) |

准备好 Chrome 和 [Archify 3.4.0](https://github.com/tt-a1i/archify/tree/1330e73a2bb94e3255491f2e0320873558ba6289)，将 `ARCHIFY` 设为检出仓库中 `archify` 目录的绝对路径。在 Mico 根目录用 POSIX shell 运行以下命令。浏览器检查和截图保存在临时目录。

```sh
set -eu
root="$PWD"
stage="$(mktemp -d)"
mkdir -p "$stage/docs/diagrams"
for spec in "$root"/docs/diagrams/archify/mico-*.json; do
  name="$(basename "$spec" .json)"
  kind="$(node -p 'require(process.argv[1]).diagram_type' "$spec")"
  (cd "$stage" && node "$ARCHIFY/bin/archify.mjs" finalize "$kind" "$spec" \
    "docs/diagrams/$name.html" --repo-root "$root" --quality showcase --out-dir "$name-review" --json)
  (cd "$stage" && node "$ARCHIFY/bin/archify.mjs" visual-check "docs/diagrams/$name.html" \
    --out-dir "$name-review" --summary --require-provenance)
  node "$ARCHIFY/bin/export-svg.mjs" "$stage/docs/diagrams/$name.html" "$stage/docs/diagrams/$name.svg" auto
  sed 's/[[:blank:]]*$//' "$stage/docs/diagrams/$name.html" > "docs/diagrams/$name.html"
  sed 's/[[:blank:]]*$//' "$stage/docs/diagrams/$name.svg" > "docs/diagrams/$name.svg"
done
```

检查 `$stage/*-review/` 下的明暗两套截图，留意标签重叠和连线歧义。本地打开桌面总图，逐个进入子图，确认 **Back to parent** 能回到来源图。

### 架构图源码与本地校验

五张双语专题图和[离线浏览器](../diagrams/harness-explorer.html)使用[独立图源](../diagrams/harness/specs/)（脚本位于 [`scripts/docs/`](../../scripts/docs/)）。在仓库根目录执行以下只读校验；去掉 `--check` 即可重新生成文件。

```sh
node scripts/docs/render-harness-diagrams.mjs --check
node scripts/docs/build-harness-explorer.mjs --check
```
