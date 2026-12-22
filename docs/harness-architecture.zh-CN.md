# 渐进式 Coding Agent Harness 架构设计

[English](harness-architecture.md) · [交互式架构浏览器](diagrams/harness-explorer.html) · [执行指南](agent-harness.zh-CN.md) · [设计原则](design.md) · [评估与验证](harness-evaluation.zh-CN.md) · [宿主接入](../packages/coding-agent/README.zh-CN.md)

Mico 有两条编程任务执行路径。两者共用模型循环和工具注册表，由各自的宿主决定如何保存历史、审批操作，以及中断后如何恢复。

[定位源码](#按行为定位源码) · [技能、记忆和 MCP](#技能记忆和-mcp) · [示例代码](#渐进式代码导览) · [架构决策](adr/README.md)

| 入口 | 回合执行路径 | 保留的状态 |
| --- | --- | --- |
| **无头运行** | `createMinimalHarness` 或 `createWorkspaceHarness` → `AgentController` → `runModelLoop` | 内存中的 `SessionTree`。工作区入口还支持将历史写入 JSONL、创建会话分支和保存文件快照。 |
| **桌面端** | 渲染进程 → 预加载脚本 → 主进程 IPC → `SessionHost` → `CodingAgent` → `runModelLoop` | SQLite 日志记录模型步骤、工具启动和结果。新回合固定使用一个检查点，重试沿用该检查点。 |

**两条路径的审批默认值不同。** 无头入口默认对进入审批回调的操作使用 `auto-approve`。嵌入 Mico 时，可提供回调或用 `deny-all` 拒绝这类操作。桌面端把审批交给发起请求的窗口。两条路径的工具策略都可以在审批前阻止调用。

跟踪一个桌面回合，可以依次查看[准入与恢复](#执行流水线与安全闸门)、[上下文组装](#跨协议重放预算裁剪与提示词缓存)和[压缩](#只追加会话树与安全切点压缩)。也可以打开[桌面总览](diagrams/mico-architecture.zh-CN.html)、[回合工作流](diagrams/mico-runtime-workflow.zh-CN.html)或 [Coding Agent 模块图](diagrams/mico-coding-agent.zh-CN.html)。

![无头运行和桌面端共用模型循环](diagrams/mico-coding-agent.zh-CN.svg)

## 按行为定位源码

渲染进程展示事件并发送带类型的请求。主进程负责凭据、原生资源和持久化存储。进入代理后，`@mico/coding-agent` 组装请求并应用工作区策略，`@mico/agent-core` 安排执行顺序，`@mico/ai-providers` 按选定协议转换请求和响应。

| 修改目标 | 源码入口 | 职责 |
| --- | --- | --- |
| 桌面 IPC | [聊天会话](../src/renderer/hooks/chat/use-chat-sessions.ts) → [预加载接口](../src/preload/desktop-api.ts) → [主进程](../src/main/ipc/register.ts) | [通道清单](../src/shared/IpcChannel.ts)定义通道。主进程核实调用方并[校验请求和返回值](../src/main/ipc/define-channel.ts)。 |
| 模型选择 | [Models](../src/main/ai/models/models.ts) 和[服务商库](../src/main/ai/models/provider-library.ts) | 关联已启用的模型和服务商。[实例缓存键](../src/main/ai/models/provider-cache.ts)包含凭据，重试配置摘要排除 API 密钥。 |
| 无头入口 | [最小运行环境](../packages/coding-agent/src/harness/minimal.ts)、[工作区](../packages/coding-agent/src/harness/workspace.ts)、[测试](../packages/coding-agent/src/harness/test.ts) | [控制器](../packages/coding-agent/src/harness/controller.ts)连接历史、扩展和[当前可用工具](../packages/coding-agent/src/harness/active-tools.ts)。 |
| 回合准备 | [准入](../packages/coding-agent/src/runtime/turn/admission.ts)和[回合上下文](../packages/coding-agent/src/runtime/turn/context.ts) | 读取工作区资料、技能、MCP 和记忆，在创建运行记录前估算必需输入。 |
| 模型步骤 | [模型循环](../packages/agent-core/src/loop/model-loop.ts)和[流式响应收集](../packages/agent-core/src/loop/assistant-stream.ts) | 汇集一条助手消息，随后[分发工具](../packages/agent-core/src/loop/tool-batch.ts)或结束。 |
| 模型协议 | [工厂](../packages/ai-providers/src/create-provider.ts)、[注册表](../packages/ai-providers/src/provider-registry.ts)和[传输层](../packages/ai-providers/src/transport/) | 统一规整历史，选取适配器，处理 HTTP 协商和错误。 |
| 工具访问 | [桌面策略](../src/main/ai/session/agent-policy.ts)和[授权](../packages/coding-agent/src/tools/permissions.ts) | 执行前应用设置、钩子和针对具体操作的检查。 |
| 上下文压力 | [请求组装](../packages/coding-agent/src/context/provider-input.ts)和[摘要生成](../packages/coding-agent/src/context/compaction/summarizer.ts) | 缩短发给模型的副本，或生成供后续重放使用的检查点。 |
| 评测 | [场景](../packages/coding-agent/src/eval/scenarios/index.ts)、[评分器](../packages/coding-agent/src/eval/grader.ts)和[上下文用例](../scripts/eval/context-offline.mjs) | 分别检查工作区结果和实际送入模型的上下文。 |

## 分层 Harness 光谱

层级表示可选能力。L2 和 L3 共用控制器，L4 直接调用模型循环并传入日志，L5 封装 L3 用于测试。一个桌面请求无需逐层创建六个运行环境。

![L0–L5 渐进式 Harness 光谱与强制包边界](diagrams/harness/01-architecture-spectrum.zh-CN.svg)

### Harness 层级选型决策矩阵

| 层级 | 适用需求 | 默认行为与边界 |
| --- | --- | --- |
| L0 · `createChatProvider` | 流式通信或模型发现 | 调用方提供历史和工具。适配器不决定工具能否执行。 |
| L1 · `runModelLoop` / `createAgentController` | 步骤调度、取消或排队输入 | 控制器增加历史、途中纠正和后续任务队列。宿主提供执行能力。 |
| L2 · `createMinimalHarness` | 单项编程脚本 | 有工作区时默认注册 `Read`、`Write`、`Edit` 和 `Bash`。项目说明需显式传入。 |
| L3 · `createWorkspaceHarness` | 发现工作区资料、分支、快照或压缩 | 默认使用最小工具集。选择 `full` 后，可使用内置技能工具访问已发现的技能。JSONL 和自动压缩需单独开启。 |
| L4 · `CodingAgent` | 多会话运行，由宿主管理存储和审批 | 桌面端提供 SQLite 和项目策略。自定义宿主可用 `InMemorySessionStore` 临时运行。 |
| L5 · `createTestHarness` | 可重复的工具、缓存和重放测试 | 使用脚本化模型响应、临时目录和事件记录。默认关闭环境发现。未替换的文件工具仍会访问磁盘。 |

## 核心原理深度剖析

### 执行流水线与安全闸门

![回合准入、工具授权和结果结算](diagrams/harness/02-execution-workflow.zh-CN.svg)

1. **准入。** 渲染进程先订阅事件，再调用 `startTurn`。主进程校验发送方。对于新请求，[准入模块](../packages/coding-agent/src/runtime/turn/admission.ts)先预览历史、确定模型并收集必需上下文，随后才调用 `beginTurn`。重试沿用原配置和检查点。

2. **运行模型步骤。** 文本可即时流式展示。桌面日志先记录已接收的助手步骤，再分发工具。输出达到上限时，截断的调用只生成错误结果，不会执行。模型请求重试复用已组装的输入。正在运行的工具结算后，用户纠正进入下一个获准执行的步骤。

3. **审查调用。** [调度器](../packages/coding-agent/src/tools/execution/batch.ts)只把相邻且可安全并发的调用编在同一批。[拦截器](../packages/coding-agent/src/tools/execution/interceptors.ts)可要求审批、阻止调用或改写参数。改写后重新检查并发安全性。[注册表](../packages/coding-agent/src/tools/registry.ts)按最终参数校验和授权。

4. **执行与记录。** 桌面[工具日志](../src/main/ai/session/journal/tool-journal.ts)在执行前记录启动，在发布完整结果前记录结算。输出预览可以先到达。[重放](../packages/coding-agent/src/session/tool-replay.ts)按提交顺序恢复结果。工具已启动但结果未知时，原回合不可重试。发起新请求前应先检查可能已发生的变更。

5. **结束或取消。** [结算模块](../packages/coding-agent/src/runtime/turn/settlement.ts)持久化完成结果后才报告成功。取消通知可以立即到达界面，此时工具和存储可能仍在收尾。重启后，主进程标记中断的运行，供后续恢复。参见[恢复流程图](diagrams/mico-durability-recovery.zh-CN.html)。

#### 哪些操作需要审批？

[权限策略](../packages/coding-agent/src/tools/permission-policy.ts)检查操作及其目标。`acceptEdits` 可放行普通文件写入。受保护路径、持久化记忆写入和外部 MCP 调用仍需审批。设置和钩子也可要求审批通常允许的读取，或直接阻止调用。如果必须审批却没有处理器，操作会失败。

[ToolApprovals](../src/main/ai/session/approvals.ts)核对响应窗口。[PendingApprovalStore](../src/renderer/hooks/chat/pending-approvals.ts)维护界面上的待审批项。用户明确拒绝后，同一次尝试内不会再为相同工具和参数弹出审批。文件审批通过后会[复核路径](../packages/coding-agent/src/tools/path-policy.ts)。命令沙箱取决于[操作实现](../packages/coding-agent/src/tools/operations/)和平台支持。参见[工具执行图](diagrams/mico-tool-execution.zh-CN.html)。

### 跨协议重放、预算裁剪与提示词缓存

打开[上下文组装图](diagrams/mico-context-assembly.zh-CN.html)，查看一次桌面请求包含哪些内容。[重放图](diagrams/harness/03-replay-dataflow.zh-CN.svg)继续追踪请求如何交给模型服务。

#### 输入预算

[共享预算函数](../packages/coding-agent/src/contracts/context-budget.ts)从模型窗口中扣除配置的输出额度。如果没有显式配置，默认预留窗口的四分之一，向上取整，最多 16,384 个 token。例如窗口为 8,192 时，输入估算上限为 6,144，输出预留 2,048。

桌面端准入优先使用已知的模型输入额度。窗口未知时，默认按 48,000 个估算输入 token 处理。宿主显式设置的数值预算可以进一步收紧限制。`applicationInputBudgetTokens: false` 关闭这项准入检查，模型服务本身的容量限制仍然有效。[估算器](../packages/coding-agent/src/context/context-estimator.ts)将可见消息和工具定义分为七类统计。协议开销和服务端隐藏状态会造成实际用量差异。

[模型设置](../src/renderer/components/settings/providers/model-dialog.tsx)使用同一公式预览输入额度。[回合执行器](../packages/coding-agent/src/runtime/turn/executor.ts)在模型请求发出前复核步骤估算。若记录的估算值超限，本回合会停止。临时用量提示属于可选内容。若提示的估算开销超过剩余输入预算，桌面端和无界面端都会省略它。检查已完成的操作后，可使用 `/compact` 再继续。

#### 一次请求如何组装

桌面新回合的必需上下文包括已捕获的记忆参考资料和显式调用的技能。第一步按剩余空间决定是否加入可选目录、任务交接和技能建议，同一次尝试的后续步骤沿用这些选择。阅读[回合上下文](../packages/coding-agent/src/runtime/turn/context.ts)时，可以按消息发出的顺序追踪。

| 位置 | 内容 | 放置原因 |
| --- | --- | --- |
| 前缀 | 系统提示、标明来源的工作区说明和已纳入的技能目录。工具声明随消息一同发送。 | 让未变更的材料保持稳定。工作区文本仍使用用户角色。 |
| 重放历史 | 已固定的检查点及其尚未覆盖的历史，包括当前请求和已接收的显式技能内容。 | 从选定历史还原成对的工具调用和结果。 |
| 回合边界 | 当前技能匹配、符合条件的交接信息和已保存的记忆参考资料。 | 将本次请求专属的信息放在原请求附近，重试时仍保留其位置。 |
| 后续步骤 | 模型回复、工具结果、用户纠正和新发现的局部说明。预算紧张时还可能出现临时用量提示。 | 在发现局部说明时追加它，用量提示不写入持久化历史。 |

无头工作区入口在创建时读取[工作区资料](../packages/coding-agent/src/workspace/sources.ts)。只有启用了工具结果缓存、配置了 `autoCompaction` 或显式提供了 `applicationInputBudgetTokens`，才会走共享的预算处理流程。`LoadSkill` 可用时，[无头控制器](../packages/coding-agent/src/harness/controller.ts)按当前请求计算建议。

#### 技能、记忆和 MCP

**技能。** [发现阶段](../packages/coding-agent/src/skills/snapshot.ts)先解决同名冲突，再应用禁用设置。[目录选择](../packages/coding-agent/src/prompt/agent-instructions.ts)先尝试在 4 KiB 内放下全部可由模型调用的技能元数据行，放不下就只尝试项目技能。仍放不下时保留搜索提示。其余技能按请求匹配，优先精确名称，最多三条建议共享 2 KiB 的行预算。请求估算还会计入标题和提示。

启用相应工具后，[SearchSkills、LoadSkill 和 ReadSkillResource](../packages/coding-agent/src/tools/skill-tools.ts)分别提供元数据、指令正文和资源。桌面用户显式调用技能时，会直接加入选定正文并跳过自动建议。仅限手动调用的技能需要用户在当前回合显式选择。发现阶段可以在本地读取文件，无需把所有正文发给模型。

**技能提取。** 在符合条件且使用完整工具集的项目回合中，启用 `suggestExtraction` 后，成功执行 `Edit` 或 `Write`，再通过可识别的 `Bash` 验证命令，可触发一次提醒。模型可以提议保存可复用的流程。提醒后再次编辑会使此次机会失效。[SaveSkill](../packages/coding-agent/src/tools/save-skill.ts)检查提案内容和目标路径。用户批准后仅可新建 `.agents/skills/learned-<name>/SKILL.md`，不能覆盖已有文件。后续回合须由用户显式调用该技能。参见[回合测试](../packages/coding-agent/src/runtime/turn/context.test.ts)。

**记忆。** 开启自动召回时，[桌面记忆服务](../src/main/ai/memory/memories.ts)读取允许的范围。[召回模块](../src/main/ai/memory/recall.ts)先应用项目同名覆盖规则，跳过已拒绝记录，再排序。长请求取首尾两段。去重时保留显式提及的键以及作用域或证据不同的记录。受设置和大小限制，参考资料可以包含偏好和最多三个主题摘要。证据核对可能将项目记录标为过时。

[记忆参考资料](../packages/coding-agent/src/memory/reference.ts)根据重放的写入回执过滤旧版本，再固定本次尝试首次生成的内容。后续写入通过工具结果呈现。`SearchMemory` 仍能检索单条记录。`RememberMemory` 和 `ForgetMemory` 需要审批。压缩不会改写持久化记忆。

**MCP。** 项目回合选有外部工具时，通过 [SearchMcpTools 和 CallMcpTool](../packages/coding-agent/src/tools/mcp-tools.ts)访问。搜索按工具名、标识符和描述对本地目录快照排序。大目录遇到宽泛查询时延迟返回参数定义，关键词搜索默认每页五条。指定服务和工具即可获取对应定义。[桌面宿主](../src/main/ai/mcp/servers.ts)在弹出审批前检查设置和参数，分发前复查权限、服务身份和工具定义。参见 [MCP 配置和限制](agent-harness.zh-CN.md#mcp)。

#### 重放与缓存复用

[请求准备](../packages/coding-agent/src/context/provider-input.ts)可在副本上缩短旧结果、用句柄替代重复输出，并归档已结算的编辑参数。[ReadToolResult](../packages/coding-agent/src/tools/read-tool-result.ts)可取回尚在会话缓存中的本地结果，无需重新执行命令。持久化事件保留原始内容。

[重放锚点](../packages/coding-agent/src/context/replay-anchors.ts)将消息和工具定义与上次请求比对，防止旧的续接 ID 带回已压缩历史。[协议规整](../packages/ai-providers/src/replay/)移除不兼容的推理信息，处理落单的调用和结果。稳定前缀有助于复用缓存，是否命中以服务商返回的用量为准。[协议图](diagrams/mico-ai-providers.zh-CN.html) · [Chat Completions 流程](diagrams/mico-provider-stream.zh-CN.html)

### 只追加会话树与安全切点压缩

![只追加 SessionTree、JsonlSessionStore 与安全切点压缩](diagrams/harness/04-session-tree-compaction.zh-CN.svg)

**选择边界。** 启用[工作区自动压缩](../packages/coding-agent/src/harness/compaction.ts)后，可在新请求前或步骤间压缩。触发判断比较当前估算量和扣除已回收部分的上次报告用量，取较大者。缓存成本可能推迟软阈值触发的压缩。[切点](../packages/coding-agent/src/context/compaction/cut-point.ts)让工具结果与调用保持成对。若从回合中间切分，该回合较早的部分也进入摘要输入。

桌面端在新请求准入时最多执行一次[自动压缩](../packages/coding-agent/src/runtime/compaction/automatic.ts)。必需输入超限时，只有找到新的已完成历史、成功压缩并复测合格后，才会开启回合。上次报告的高用量也可能触发提前压缩。连续三次自动压缩失败后，暂停自动重试。[持久化压缩器](../packages/coding-agent/src/runtime/compaction/compactor.ts)按已完成回合划分边界，空间允许时可保留最近一个完整回合。

**生成检查点。** 两条路径共用[摘要生成器](../packages/coding-agent/src/context/compaction/summarizer.ts)。请求大小合适时可复用当前前缀，保留工具声明并设置 `toolChoice: 'none'`。缓存路径默认输入上限为 128,000 个估算 token，L3 可以用已配置的模型额度替代这个默认值。两条路径都遵守已知的模型上限。自定义摘要指令通过分批路径中的独立系统消息传入。

无法复用前缀时，[分批器](../packages/coding-agent/src/context/compaction/summary-input.ts)将 JSONL 证据和上一批临时摘要一起装入请求，每批上限为 32,000 个估算 token，同时受模型输入额度约束。超大记录可先用上一批末尾的剩余空间。只有批次成功后才推进读取位置。发生上下文溢出时，最多缩减四次证据额度，整次操作最多发送 64 个请求。

**保护已提取的信息。** 有长度和数量限制的规则会识别禁令、流程要求，以及 `Correction:` 或 `更正：` 等明确标记的纠正。若摘要无法容纳提取出的 `<pinned-constraints>` 段，会在调用模型前拒绝压缩。文件操作、已确认的失败和找回历史结果的线索优先于模型生成的正文。剔除模型自行生成的结构段后，若没有可用内容，也会拒绝摘要。规则可能漏掉指令。检查点只提供历史证据，不授予任何权限。

**提交与重放。** 桌面端提交前复核来源和模型。摘要失败或取消时，原历史保持不变。[会话树](../packages/coding-agent/src/session/session-tree.ts)和 [JSONL](../packages/coding-agent/src/session/jsonl-session-store.ts)保留旧分支。切换分支指针改变重放历史。恢复文件还需要[工作区快照](../packages/coding-agent/src/workspace/snapshot.ts)。文件恢复和历史切换是两项独立操作。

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

### Level 4：耐用宿主（`CodingAgent` + `InMemorySessionStore` / SQLite `SessionStore`）

桌面端由 [SessionHost](../src/main/ai/session/session-host.ts) 提供 SQLite 存储和窗口审批。示例替换这两项依赖，在内存中运行 `CodingAgent`。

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

包导出和 `architecture/process-imports` 共同约束[导入边界](design.md#enforce-boundaries-with-mechanisms-not-vigilance)。渲染进程和预加载脚本使用 `@mico/coding-agent/contracts`。可执行的代理代码由 Node 宿主加载。

`ChatProvider` 提供响应流。`ToolExecutionPort` 每次接收一批调用，以及取消信号、输出和结算回调。无头入口通过 `AgentHistoryPort` 记录完成的步骤。桌面端将 `ExecutionJournal` 直接传给模型循环，因而可以在步骤进行中逐项持久化工具启动和结果。

### 回合状态与中断恢复

| 生命周期 | 负责模块 | 记录或派生的状态 |
| --- | --- | --- |
| 会话 | [存储契约](../packages/coding-agent/src/session/session-store.ts)和 [SQLite 实现](../src/main/ai/session/sqlite-session-store.ts) | [运行记录](../src/main/ai/session/runs.ts)固定所选检查点。[检查点存储](../src/main/ai/session/journal/checkpoints.ts)核对覆盖范围和来源摘要。 |
| 会话缓存 | [SessionRuntime](../packages/coding-agent/src/runtime/session-runtime.ts) | 用量读数、工具结果、局部说明和重放锚点。压缩会重置派生状态，可保留选定的结果句柄。 |
| 单次尝试 | [执行器](../packages/coding-agent/src/runtime/turn/executor.ts) | 在结算前管理活动请求、用户纠正、取消和日志句柄。 |
| 单步 | [步骤输入](../packages/coding-agent/src/extensions/step-projection.ts) | 转换后的快照只使用一次，并保留快照生成后收到的用户纠正。 |
| 跨回合 | [任务进度](../packages/coding-agent/src/contracts/task-progress.ts)和[记忆](../packages/coding-agent/src/memory/reference.ts) | 交接信息归当前会话。持久化知识归用户或已注册的项目。 |

## 核心地基设计决策

### 1. 零 SDK Provider 基底与跨 Provider 重放规整（`@mico/ai-providers`）

OpenAI Responses、Chat Completions、Anthropic Messages 和 Ollama 各有独立适配器。[协议处理](../packages/ai-providers/README.md)将可选特性协商和工具调用解析分开。响应流缺少终止事件时会报告 `incomplete_stream`。用量字段可以缺省。

### 2. 无策略核心循环（`@mico/agent-core`）

[核心循环](../packages/agent-core/README.md)负责步骤上限、重试时机、重复失败和终止条件。生成摘要等辅助请求使用有界的 `TextGeneration`，拒绝工具调用和超长输出。工作区操作与审批仍由调用方决定。

### 3. 可插拔工具、信任分层提示词与类型化扩展（`@mico/coding-agent`）

[工作区工具](../packages/coding-agent/src/tools/workspace-tools.ts)按工具集和已接入的依赖选择能力。`setActiveTools()` 可缩小可执行范围，同时保留原有声明。[扩展执行器](../packages/coding-agent/src/extensions/runner.ts)按顺序调用钩子。步骤结束后，首个要求继续或停止的决定生效。[内置验证和评审](../packages/coding-agent/src/extensions/builtin/frontier.ts)按需启用。

### 4. 树状会话、影子 Git 回溯与共享热缓存压缩（`@mico/coding-agent`）

分支决定重放哪些条目。`branchWithSummary` 可保留放弃路径上的经验。`checkpointWorkspace()` 单独保存文件状态，供 `rewindWorkspace()` 恢复。桌面端[重放](../src/main/ai/session/journal/replay.ts)依赖日志事件和固定的检查点。[ADR-005](adr/005-prefix-immutable-context.md)记录了稳定前缀和更新上下文之间的取舍。

## Pi v1.10.0 设计理念与 Mico 桌面安全保证对照

早期设计借鉴了 [Pi](https://pi.dev) 的精简工具集、协议规整、只追加会话树、扩展钩子和压缩边界。Mico 自行实现 HTTP 适配器和桌面端持久化规则。尤其是，无头会话的分支不能替代桌面日志对外部操作的记录。参见[日志与重放](adr/002-durable-journal-replay.md)和[外部操作治理](adr/006-side-effect-governance.md)。

## Mini Harness 演进路线图（阶段 A → 阶段 B → 阶段 C）

这份历史路线图按主题分组。部分后期目标已独立落地。下列待办事项仍是提案，没有确定发布时间。

![渐进式 Mini Harness 演进路线图（阶段 A → B → C）](diagrams/harness/05-mini-harness-roadmap.zh-CN.svg)

### 阶段 A（已落地）— 基座

L0–L5 入口均已实现。运行 `pnpm eval --suite context-offline` 可用脚本化响应检查上下文选择、记忆、MCP 审批和小窗口压缩。[评测指南](harness-evaluation.zh-CN.md)说明了这些检查与真实模型对比的区别。

### 阶段 B — 近期 Mini Harness 演进

**已实现。** [遥测](../packages/agent-core/src/telemetry.ts)使用显式回调。[DelegateResearch](../packages/coding-agent/src/tools/delegate-research-tool.ts)使用只读工具集。宿主可以提供工作区操作实现。

**提案。** 虚拟文件系统需要等效的路径与审批检查。桌面回合内压缩和分支导航需要重启及重试测试。可编程子代理需要独立限制工具、时间和输入。

### 阶段 C — 前沿自治 Harness 地平线

**已实现。** [配对评测器](../packages/coding-agent/src/eval/)和[真实模型上下文用例](../scripts/eval/context-live.mjs)可以对比不同方案。真实请求会消耗模型服务额度。

**提案。** 可写子代理需要隔离变更并接受补丁审查。后台记忆整合需要追踪证据、支持删除，并与词法召回对比。可恢复目标需要持久化限制，恢复前必须检查外部操作是否存在未知结果。模型变化后应重新评估可选提示与检查。[调研索引](https://github.com/ai-boost/awesome-harness-engineering)

## 架构视图评估

系统上下文图用于查看信任边界，桌面与代理模块图用于定位职责，上下文与恢复流程图用于跟踪请求。[架构决策索引](adr/README.md)保留设计依据。这些视图未覆盖部署拓扑和完整数据库实体关系。

### Archify 系统图与工作流

请将 HTML 文件放在同一目录以供离线跳转。选择节点可查看对应源码范围。对于会打开子图的节点，按住 Alt 再点击即可查看详情。GitHub 源码链接需要联网。

修改行为时编辑对应的 JSON。每张图都固定了源码引用的 Git 版本。更新 `meta.repository.revision` 前，应按新提交核对引用行号。

| 图源 | 覆盖范围 | 输出 |
| --- | --- | --- |
| [桌面架构](diagrams/archify/mico-architecture.zh-CN.json) | Electron 进程、IPC 校验、原生资源和存储归属 | [交互图](diagrams/mico-architecture.zh-CN.html) · [SVG](diagrams/mico-architecture.zh-CN.svg) |
| [系统上下文](diagrams/archify/mico-system-context.zh-CN.json) | 用户、工作区、服务商、MCP 和 Electron 信任边界 | [交互图](diagrams/mico-system-context.zh-CN.html) · [SVG](diagrams/mico-system-context.zh-CN.svg) |
| [编程代理](diagrams/archify/mico-coding-agent.zh-CN.json) | 无头与桌面执行路径、会话存储和共享模型循环 | [交互图](diagrams/mico-coding-agent.zh-CN.html) · [SVG](diagrams/mico-coding-agent.zh-CN.svg) |
| [上下文组装](diagrams/archify/mico-context-assembly.zh-CN.json) | 模型预算、动态上下文和检查点 | [交互图](diagrams/mico-context-assembly.zh-CN.html) · [SVG](diagrams/mico-context-assembly.zh-CN.svg) |
| [模型服务](diagrams/archify/mico-ai-providers.zh-CN.json) | 模型发现、重放、协议选择和流结束检查 | [交互图](diagrams/mico-ai-providers.zh-CN.html) · [SVG](diagrams/mico-ai-providers.zh-CN.svg) |
| [桌面回合](diagrams/archify/mico-runtime-workflow.zh-CN.json) | 准入、事件投递、结算和取消 | [交互图](diagrams/mico-runtime-workflow.zh-CN.html) · [SVG](diagrams/mico-runtime-workflow.zh-CN.svg) |
| [持久化与恢复](diagrams/archify/mico-durability-recovery.zh-CN.json) | 压缩、日志顺序、未知结果、重启恢复和退出收尾 | [交互图](diagrams/mico-durability-recovery.zh-CN.html) · [SVG](diagrams/mico-durability-recovery.zh-CN.svg) |
| [工具执行](diagrams/archify/mico-tool-execution.zh-CN.json) | 批次调度、权限、中断操作和重放顺序 | [交互图](diagrams/mico-tool-execution.zh-CN.html) · [SVG](diagrams/mico-tool-execution.zh-CN.svg) |
| [Chat Completions 响应流](diagrams/archify/mico-provider-stream.zh-CN.json) | SSE 解析、工具参数和完成检查 | [交互图](diagrams/mico-provider-stream.zh-CN.html) · [SVG](diagrams/mico-provider-stream.zh-CN.svg) |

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

五张双语专题图和[离线浏览器](diagrams/harness-explorer.html)使用[独立图源](diagrams/harness/specs/)。在仓库根目录执行以下只读校验。去掉 `--check` 即可重新生成文件。

```sh
node scripts/docs/render-harness-diagrams.mjs --check
node scripts/docs/build-harness-explorer.mjs --check
```
