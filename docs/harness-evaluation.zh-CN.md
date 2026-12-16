# 如何评估长时间编程会话

[English](harness-evaluation.md) · [渐进架构设计](harness-architecture.zh-CN.md) · [交互式架构浏览器](diagrams/harness-explorer.html) · [实现指南](agent-harness.zh-CN.md)

Mico 的[会话生命周期](design.md#main-ai-modules)定义了当前行为。下面的检查分别验证消息能否送达、任务能否恢复，以及界面如何展示结果。按脚本返回响应的模型服务可以复现时序竞争。要判断模型能否选对下一步，还需要单独评估它的决策。

## 本地检查能验证什么

| 问题 | 验证依据 |
| --- | --- |
| 回复仍在流式输出时，能否追加任务而不打断当前回复？ | [Electron 跟进队列场景](../tests/e2e/specs/follow-ups.spec.ts)在用户切换会话前后，检查本地服务实际收到用户请求的顺序。另一个场景依次执行停止、重启应用、移除一条消息和恢复发送。[会话测试](../src/main/ai/conversation/runtime.test.ts)验证系统会拒绝内容已过期或顺序错误的发送请求。 |
| 工作停下来时，能否查明原因？ | [审批场景](../tests/e2e/specs/permissions.spec.ts)通过侧边栏回到等待审批的会话，确认被取消的命令没有留下文件。[调研场景](../tests/e2e/specs/agent-activity.spec.ts)让一个子代理失败，另一个继续执行。重启应用后，测试会检查成功返回的报告和已保存的交接记录。 |
| 代理会不会无限重复失败的操作？ | [权限测试](../packages/coding-agent/src/tools/permissions.test.ts)区分已被拒绝的重复写入和需要重新判断的操作。[循环测试](../packages/agent-core/src/model-loop.test.ts)覆盖连续多批调用失败，以及工具被禁用后模型仍尝试调用的情况。参数变化或调用成功都可能重置失败计数。 |
| 输入预算紧张时，哪些信息能保留下来？ | [请求投影测试](../packages/coding-agent/src/context/provider-input.test.ts)检查多字节字符预览、子代理失败信息和续接元数据。[回合测试](../src/main/ai/conversation/turn.test.ts)对照模型输入和事件日志，并验证会话间的交接记录相互隔离。[宿主测试](../src/main/ai/conversation/conversations.test.ts)确认超出预算而停止后，已经完成并记录结果的那段历史仍可压缩。 |

## 交互过程中的设计取舍

我们通过 [Awesome Harness Engineering](https://github.com/ai-boost/awesome-harness-engineering) 查找集成、可观测性和任务编排方面的设计。以下方案沿用桌面端现有的审批流程、工具注册表和事件日志。每一项都有本地检查，可以独立于模型的判断发现问题。

| 设计问题 | 选择与验证依据 |
| --- | --- |
| 工具目录不断扩大时，单次请求需要携带哪些信息？ | [Anthropic 的工具搜索设计](https://www.anthropic.com/research/advanced-tool-use)建议等模型需要时再提供工具定义。Mico 在符合条件的项目回合中加入两个 MCP 工具。搜索工具在本地按页读取选中的定义，每页都有大小上限。[工具测试](../packages/coding-agent/src/tools/mcp-tools.test.ts)检查分页和筛选。 |
| 等待用户审批时，服务器发生变化怎么办？ | 用户批准后，MCP 宿主核对已保存的修订版本，并重新比对服务器和工具定义。[宿主测试](../src/main/ai/mcp/servers.test.ts)覆盖定义过期、响应大小限制、取消、现代 HTTP 传输和传统 stdio 传输。[Electron 场景](../tests/e2e/specs/mcp.spec.ts)使用独立的 HTTP 端点，检查发现工具、主动启用、拒绝、一次获批调用和持久化。详见[支持的传输方式和限制](mcp.md)。 |
| 不导出对话，能从一次运行中了解什么？ | [OpenAI 的 Harness 工程实践](https://openai.com/index/harness-engineering/)强调让应用行为可观测。Mico 按需从本地读取尝试次数、耗时和模型服务报告的用量。[诊断测试](../src/main/ai/conversation/diagnostics.test.ts)检查数据缺失、审批被拒、重复操作和隐私内容排除。一次尝试执行完毕只能说明执行状态。评估任务质量还要按 [Anthropic 的评估指南](https://www.anthropic.com/research/demystifying-evals-for-ai-agents)检查实际结果。 |
| 中断后可以恢复哪些内容？ | [恢复测试](../src/main/ai/conversation/recovery.test.ts)重新打开缺少最终助手消息快照的 SQLite 文件，验证重试时已记录的文本、用户纠正和工具结果能否按原顺序回放。中断时仍在传输且没有写入日志的输出无法重建。 |

[OpenAI 的工作流指南](https://developers.openai.com/blog/mastering-codex-remote-for-engineering)和 [VS Code 的聊天控件](https://code.visualstudio.com/docs/chat/chat-overview#_send-messages-while-a-request-is-running)区分了排队等待的新请求和对当前工作的修正。Mico 保留了原有的入队快捷键，并为修正当前任务提供单独的操作。两者送达模型的时机不同。[Electron 实时修正场景](../tests/e2e/specs/steering.spec.ts)检查审批后实际发出的请求、修正在两段文本之间出现的位置，并确认任务停止后，尚未使用的修正不会悄悄转交给后续任务。[宿主场景](../src/main/ai/conversation/conversations.test.ts)覆盖目标已失效、ID 重复、工具调用与结果配对以及重试。

[Anthropic 对长时间运行代理的研究](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)说明了恢复会话时保留进度的价值。Mico 在会话顶部显示最新交接记录。并行调研中，成功返回的报告与各个子代理的失败信息会一起保留。连续读取时，界面显示步骤之间的依赖关系，省略已丢弃的中间结果。交接记录反映代理当时写下的进度，采信前应核对相关文件和测试结果。

依据 W3C 的[展开与收起控件指南](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/)和[状态消息指南](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html)，控件会公开展开状态，反馈消息不会抢占键盘焦点。[Electron 活动场景](../tests/e2e/specs/agent-activity.spec.ts)覆盖键盘展开、部分失败和重启。[上下文场景](../tests/e2e/specs/compaction.spec.ts)检查手动压缩后尚未发送的输入是否保留。

## 编程代理评审，2026 年 12 月 12 日

本次评审参考了 [Awesome Harness Engineering 中的基本设计方法](https://github.com/ai-boost/awesome-harness-engineering#design-primitives)。下表逐项列出参考资料和本地检查。各项阈值由 Mico 设定。文献公布的得分和节省量只适用于各自的实验负载。

| 领域与来源 | 本地设计与验证依据 |
| --- | --- |
| 代理循环与验证 · [LangChain 的循环检测与验证](https://www.langchain.com/blog/improving-deep-agents-with-harness-engineering) | 失败保护按失败批次计数。反复成功修改同一文件需要单独识别。[回合测试](../src/main/ai/conversation/turn.test.ts)验证连续修改同一文件三次、期间没有检查时，会出现验证提醒。提醒只占用剩余输入空间，不能授权或执行任何操作。模型是否采纳提醒，需要另行评估任务结果。 |
| 计划与交接 · [Planfence](https://arxiv.org/abs/2609.03340)、[Anthropic 的长时间运行代理研究](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) | 刚保存的计划也可能依据已被替代的指令。Mico 根据事件日志中用户纠正生效与交接记录保存的先后顺序，判断旧计划是否过期。[回放测试](../src/main/ai/conversation/runtime-replay.test.ts)区分等待生效、已过期、已生效的纠正，以及随后更新的计划。系统不会推断依赖关系图。 |
| 上下文传递 · [SoL-Pi ObservationPack](https://github.com/NVlabs/SoL-Pi)、[Scroll](https://arxiv.org/abs/2608.21690) | [请求投影](../packages/coding-agent/src/context/provider-input.ts)用引用替代重复或过大的证据。[分页测试](../packages/coding-agent/src/tools/read-tool-result.test.ts)检查 Unicode 字符边界、无效偏移量和隔离性。索引直接指向现有的回放文本，无需另存一份磁盘归档或运行代码执行服务。 |
| 上下文压缩 · [Pi 的切分位置](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/compaction.ts)、[Compaction Cliff](https://arxiv.org/abs/2608.22752)、[Governance Decay](https://arxiv.org/abs/2606.22528) | [摘要分批](../packages/coding-agent/src/context/summary-input-plan.test.ts)优先将完整的工具调用和结果放在同一批。整组过大时，可以把结果的第一片和调用一起发送。[压缩器测试](../packages/coding-agent/src/conversation/compaction.test.ts)检查溢出恢复时是否预留检查点的固定开销，以及批次之间切换模型的行为。工具层继续负责授权。摘要提示词无法保证所有事实都能保留。 |
| 工具设计 · [Pi 的 Read](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/tools/read.ts)、[Anthropic 的工具响应设计](https://www.anthropic.com/research/writing-tools-for-agents) | [Read](../packages/coding-agent/src/tools/file-tools.test.ts)分段扫描文件，返回续读所需的行偏移量。单行超过 256 KiB 时必须跳过该行。[Bash](../packages/coding-agent/src/tools/bash-tool.test.ts)保留长输出的开头和结尾。通过句柄只能取回工具实际返回过的内容。 |
| 技能与 MCP · [OpenAI 的技能路由实践](https://developers.openai.com/blog/skills-shell-tips)、[Anthropic 的按需发现机制](https://www.anthropic.com/research/advanced-tool-use) | 用于发现技能和工具的描述不会作为系统消息发送。[技能搜索](../packages/coding-agent/src/tools/skill-tools.test.ts)只分页返回元数据，省略正文和仅允许手动调用的技能。[MCP 搜索](../packages/coding-agent/src/tools/mcp-tools.test.ts)优先排列名称完全匹配的结果。[结构化预览](../packages/coding-agent/src/context/provider-input.test.ts)保留完整条目，并标记是否有省略。 |
| 权限与人工审核 · [OWASP 过度授权风险](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/) | [审批测试](../packages/coding-agent/src/tools/permissions.test.ts)覆盖对项目指令文件和受支持的项目技能目录的编辑，包括 `acceptEdits` 模式。Shell 调度信息只用于判断能否并发执行。命令仍需审核，执行时没有操作系统沙箱。 |
| 记忆与状态 · [Anthropic 的记忆分层设计](https://www.anthropic.com/research/components-of-agent-memory)、[LongMemEval](https://arxiv.org/abs/2410.10813) | [检索测试](../src/main/ai/memory/memories.test.ts)覆盖不同作用域的记录冲突、中文近似匹配、技术标识符、全角键名、长文本粘贴和字节限制。[会话测试](../src/main/ai/conversation/memory.test.ts)检查删除记忆后是否仍会带入旧摘要。词法检索无法保证召回同义改写的内容。 |
| 任务编排 · [隔离子代理上下文](https://www.langchain.com/blog/organizing-context-in-a-multi-agent-harness)、[编程式工具调用](https://www.anthropic.com/research/advanced-tool-use) | [子代理](../packages/coding-agent/src/tools/delegate-research-tool.test.ts)会收到剩余读取次数和限定大小的证据。[读取程序](../packages/coding-agent/src/tools/tool-program.test.ts)在首次读取或请求审批前拒绝无效的步骤依赖。解析出实际参数后，每项操作仍需单独检查权限。 |
| 可观测性、调试与恢复 · [OpenAI 的代理循环](https://openai.com/index/unrolling-the-codex-agent-loop/)、[故障注入研究](https://arxiv.org/abs/2611.23353) | [显示内容重建测试](../packages/coding-agent/src/conversation/display.test.ts)检查工具调用前后复用同一流 ID 时，两段内容能否分开展示。[取消测试](../packages/coding-agent/src/conversation/turn.test.ts)验证只读查询卡住时，取消能让会话重新接受请求。底层查询可以稍后结束，涉及副作用的操作仍需等待收尾。[回合测试](../src/main/ai/conversation/turn.test.ts)检查重试前后的模型服务请求、模型输入计数、审批、文件内容和 SQLite 事件日志。 |

### 复现输入预算压力测试

在工作区根目录运行 `pnpm exec vitest run packages/coding-agent/src/context/provider-input.test.ts src/main/ai/conversation/turn.test.ts`。这些场景使用真实的本地存储和按脚本返回的模型响应，参考了 [OpenAI 评估指南中对结果与执行轨迹的检查](https://developers.openai.com/blog/eval-skills)。

* 两份相同的 16,384 字节工具输出之间夹着一份已变化的输出。较早的重复项最多占 128 字节。即使复用调用 ID，变化后的输出和最新副本也会完整保留。通过句柄可以取回重复项全文。在这组测试数据中，投影到模型输入里的工具输出至少减少了 16,256 字节。
* 应用输入预算为 12,000 个 token，单次 `Write` 写入 65,009 个 ASCII 字符。过去，代理会在下一次请求模型前停止。当前测试在这一步注入传输故障，核对整个过程中只有一次审批、写出的文件内容正确、重试输入一致、日志保留原始调用，并验证能够查到已归档输入的末尾。
* 预算只有 100 个 token 时，取回的页面仍须能被解析，并从第一个省略的 UTF-16 位置继续读取。即使磁盘上的文件已经改变，查找结果也必须来自最初的工具输出。

这些检查可以验证确定性的消息传递和恢复行为。模型实际完成任务的成功率、缓存命中率、延迟和成本都需要在受控条件下调用模型服务来测量。现有的[诊断隐私测试](../src/main/ai/conversation/diagnostics.test.ts)检查运行摘要是否排除了对话内容。

### 渐进式 Mini-Harness 验证层

除 SQLite 与 Electron 场景外，[渐进式 Harness 架构](harness-architecture.zh-CN.md)还为 L0–L5 每一层地基提供了零网络单元与行为测试套件：

| 层级 / 能力 | 验证契约与本地测试 |
| --- | --- |
| L0 `createFauxChatProvider` 与 `transformMessages` | [Faux Provider 测试](../packages/ai-providers/src/__tests__/faux-provider.test.ts)覆盖脚本化回合、动态工厂、流中断报错、逐片取消与前缀缓存模拟。[消息规整测试](../packages/ai-providers/src/__tests__/transform-messages.test.ts)验证孤儿工具调用补齐、跨服务商推理剥离与确定性调用 ID 清洗。 |
| L1 `createAgentController` 与循环不变量 | [控制器测试](../packages/agent-core/src/agent-controller.test.ts)与[循环测试](../packages/agent-core/src/model-loop.test.ts)验证 `maxSteps` / `StepLimitError`、截断工具调用防护、并行工具逐个实时结算、Steering/Follow-up 队列及不可变历史。 |
| L2/L3/L5 渐进 Harness（`createTestHarness`） | [极简 Harness](../packages/coding-agent/src/harness/minimal-harness.test.ts)、[工作区 Harness](../packages/coding-agent/src/harness/workspace-harness.test.ts)与[测试 Harness](../packages/coding-agent/src/harness/test-harness.test.ts)验证 4 工具零发现运行、隔离临时目录、`AgentEvent`/用量采集、分支切换、JSONL 持久化及回合内切点自动压缩。 |
| `SessionTree` 与切点压缩 | [SessionTree](../packages/coding-agent/src/session/session-tree.test.ts)、[JSONL 存储](../packages/coding-agent/src/session/jsonl-session-store.test.ts)、[内存存储](../packages/coding-agent/src/session/memory-session-store.test.ts)与[切点测试](../packages/coding-agent/src/context/cut-point.test.ts)验证只追加分支、非破坏性 `context_edit`、不拆散工具配对的安全切点以及累积 `<read-files>` / `<modified-files>` 追踪。 |
| `ExtensionRunner` fail-closed 钩子 | [扩展运行时测试](../packages/coding-agent/src/extensions/runner.test.ts)验证自定义工具、提示词区块（`buildSystemPrompt` 见[提示词测试](../packages/coding-agent/src/prompt/system-prompt.test.ts)）、钩子超时以及 `onToolCall` 抛错时的 fail-closed 阻断行为。 |
| 高保真 `Edit` 与写入串行队列 | [Edit diff 测试](../packages/coding-agent/src/tools/edit-diff.test.ts)验证 BOM/CRLF 保留、先精确后保守模糊回退与窗口化统一 diff。[文件变更队列测试](../packages/coding-agent/src/tools/file-mutation-queue.test.ts)验证同路径并发写入/编辑串行化且不阻塞无关路径。 |

### 复现桌面端检查

在工作区根目录按顺序运行以下命令。[Electron 测试环境](../tests/e2e/README.md)启动构建后的应用，使用隔离存储和按脚本返回结果的本地服务。所选场景覆盖工具执行、技能、审批、上下文、MCP、子代理、本轮纠正、排队跟进和持久化。

```sh
pnpm --filter @mico/coding-agent test
pnpm test
pnpm test:coverage
pnpm build
pnpm test:e2e --project=electron tests/e2e/specs/tools.spec.ts tests/e2e/specs/agent-activity.spec.ts tests/e2e/specs/steering.spec.ts tests/e2e/specs/permissions.spec.ts tests/e2e/specs/mcp.spec.ts tests/e2e/specs/compaction.spec.ts tests/e2e/specs/follow-ups.spec.ts tests/e2e/specs/persistence.spec.ts --reporter=list
```

在当前阶段 A 基线下，`pnpm test` 在整个工作区共通过 **1,794** 项测试：应用测试套件 **1,407** 项（包含 **418** 项 `@mico/coding-agent` 与 **65** 项 `@mico/agent-core` 测试，总数中只计一次）、`@mico/ui` **148** 项以及 `@mico/ai-providers` **239** 项。全部五份 `pnpm test:coverage` 报告均达到门槛：`@mico/coding-agent` 行覆盖率 **89.79%** / 分支覆盖率 **77.76%**，`@mico/agent-core` 行覆盖率 **97.33%**，`@mico/ai-providers` 行覆盖率 **98.30%**，`@mico/ui` 行覆盖率 **96.72%**，应用报告行覆盖率 **89.78%** / 分支覆盖率 **80.02%**。所选 23 个 Electron 端到端场景最近一次验证于 2026 年 12 月 12 日（对应下文记录的 `1,349` 项测试基线），如需完整桌面端 E2E 确认请在本地执行 `pnpm build` 后重新运行上述 E2E 命令。

### 历史测量记录

2026 年 12 月 12 日（阶段 A 渐进式 Harness 重构前），工作区测试共通过 **1,349** 项，其中包含 **270** 项 `@mico/coding-agent` 测试（在应用测试套件总数中只计一次）。五份覆盖率报告均达到门槛，`@mico/coding-agent` 包报告的行覆盖率为 **87.06%**、分支覆盖率为 **74.71%**，所选 23 个 Electron 场景全部通过。

12 月 10 日的评审以 `e484102a` 为基线，比较当时的请求投影和摘要分批器。下表记录的是引入当前句柄索引和文件修改参数投影之前的结果。验证当前实现请使用上面的输入预算压力测试。

| 早期测试场景 | 基线 | 12 月 10 日结果 |
| --- | ---: | ---: |
| 循环调用 Read、Grep、Glob、Bash，共 24 轮成功调用，每轮返回 16,384 个 ASCII 字节，统计投影后的输出字节数 | 393,216 | 107,520 |
| 同一请求的估算 token 数，含一条用户消息，无工具定义 | 98,478 | 27,054 |
| 为 2,000 条短用户消息选择批次的耗时中位数 | 674.25 ms | 17.36 ms |

当时的投影保留了最近六份完整结果，其余每份保留 512 字节。分批输入为 `Evidence ` 后接从零开始的序号，指令为 `Summarize.`，预算为 12,000 个 token，无先前摘要。两版每批累计覆盖的记录数相同，依次为 750、1,491 和 2,000。测量使用 Node 24.19.0 和 Intel Core Ultra 9 275HX，每版预热两次，再交替进行五次计时。计时范围仅包括批次选择。

## 待实现能力与验收标准

![渐进式 Mini Harness 演进路线图（阶段 A → B → C）](diagrams/harness/05-mini-harness-roadmap.zh-CN.svg)

*阶段 A（L0–L5 基座：全工作区 1,794 用例——应用套件 1,407 用例，含 `@mico/coding-agent` 418 用例与 `@mico/agent-core` 65 用例；`@mico/ui` 148 用例；`@mico/ai-providers` 239 用例）已落地。下列开放验收标准对应阶段 B（虚拟化/沙箱 `WorkspaceOperations`、桌面 L4 步间压缩与会话树 UI、零 ALS `TelemetryContext`、可编程子代理）与阶段 C（Worktree 隔离可写 Worker、配对 A/B 评测套件、语义记忆整合、持久化挂起任务）。完整路线图见 [Mini Harness 演进路线图](harness-architecture.zh-CN.md#mini-harness-演进路线图阶段-a--阶段-b--阶段-c)与[交互式架构浏览器](diagrams/harness-explorer.html)。*

1. **在运行中的回合内生成摘要检查点。** [Anthropic 的上下文工程指南](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)讨论了精简历史与保留关键细节之间的取舍。L3 `createWorkspaceHarness` 已落地回合内切点自动压缩（`autoCompaction: { enabled: true, midTurn: true }`），在保持工具调用与结果配对完整的同时延续累积文件操作清单。在 L4 桌面宿主（`CodingAgent` + SQLite）中，请求投影可精简已结算的文件写入参数，必要上下文仍超限时目前仍默认在已结算边界停止，待桌面端可选开关 UI、回合内摘要中断恢复测试、变更单次执行验证及原始回执查阅补齐后再开放。
2. **能独立编辑文件的子代理。** [Codex 工作流指南](https://developers.openai.com/blog/mastering-codex-remote-for-engineering)介绍了独立工作树。Mico 的研究子代理目前只有只读权限。允许写入时，需要隔离的工作副本、明确的权限范围、可审查的补丁和冲突处理机制。两个子代理编辑同一文件时，应各自产生一份可检查的方案，并保留用户尚未提交的改动。工作树本身无法限制 Shell 或网络访问。
3. **持久目标与独立评估。** [Codex 目标机制](https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex)利用代理进入空闲状态的时机和任务完成证据来判断进度。Mico 会保存交接记录，目前还没有自主目标调度器。引入调度器之前，应准备内容一致、预先植入相同缺陷的仓库副本，分别评估单代理执行和委派执行。按照 [Anthropic 的评估指南](https://www.anthropic.com/research/demystifying-evals-for-ai-agents)，根据最终文件和测试结果评分。记录重复操作、审批失败、耗时，以及主代理和子代理各次请求报告的用量。用量缺失和用量为零要分开记录。
4. **语义召回与后台记忆整理。** 以现有词法检索为基线，比较同义改写的召回、误匹配和过时结果。样本要包含已纠正或删除的记录、不相关项目，以及用户明确拒绝过的操作。
5. **通用代码执行与可恢复的子代理。** 当前读取程序按固定序列执行，研究子代理随父代理本次尝试结束。引入循环或独立执行之前，应验证隔离、取消、资源上限、重启后的身份识别和部分执行结果的核对。
