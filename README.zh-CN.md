# Mico

[English](README.md) · [快速开始](#快速开始) · [架构总览](docs/architecture/README.zh-CN.md) · [评测与验证](docs/architecture/evaluation-and-verification.zh-CN.md)

**Mico 是一个桌面 AI 工作区，把对话、代码和智能体的执行过程放在同一个界面中。**

你可以在项目中与自己的模型对话，查看流式回复、文件改动和终端输出，并在工具执行前审核需要授权的操作。

Mico 是一个仍在早期开发中的开源项目，使用 Electron、React 和 TypeScript 构建。连接本地模型或你自己的模型服务即可开始。

## 使用场景

- **按项目管理对话。** 切换工作区、重新打开已保存的对话，或搜索历史记录。
- **跟随模型回复。** 阅读流式 Markdown 和高亮代码。模型服务提供推理过程时，可以展开查看。你也可以随时停止回复。
- **纠正进行中的任务。** 输入纯文本并选择 **Steer**。Mico 会等当前模型步骤及其工具完成，待审批的操作需另行决定。可以在对话中检查更正是否已送入下一步。如果本轮提前结束，可复制更正后重新发送。
- **将独立任务排队。** 按 Ctrl+Enter（macOS 上为 Cmd+Enter）或选择 **Queue**。本轮成功结束后才会发送排队的纯文本消息。可在输入框上方预览、编辑或删除，聚焦条目后用 Alt+↑/↓ 调整顺序。编辑时用 Ctrl+Enter 或 Cmd+Enter 保存，Esc 取消。选择 **Pause queue** 可在编辑后继续暂停。任务停止、失败或应用重启后，用 **Resume queue** 恢复。
- **检查工具操作。** 在对话中展开文件读取、差异、搜索结果和命令输出。流式回复期间，已展开的读取详情和推理过程会保持展开。
- **审批操作。** 当前权限模式要求审批时，可查看具体操作并决定允许或拒绝。侧栏中的盾牌标出有待审批请求的对话或折叠项目。在同一次尝试中，拒绝某个工具及其输入后，系统会抑制相同的审批请求。
- **选择模型。** 连接 Ollama、LM Studio 或兼容 OpenAI Responses、Chat Completions 和 Anthropic Messages 的端点。支持推理强度的模型可以单独调整。
- **调用项目技能。** 用 `$` 显式调用经过静态检查与信任分级的技能，用 `/compact` 汇总已完成的历史。开启 **Settings → Skills → Suggest reusable skills** 后，验证成功时可审核模型提炼的工作流。批准后会保存为[仅手动调用的项目技能](packages/coding-agent/src/tools/knowledge/save-skill.ts)。
- **继续长对话。** 输入 `/context` 在对话本地查看上次请求的估算输入、剩余空间与 8 桶 token 归因分布。智能体可通过 `FoldContext` 折叠已完成的子调查、用 `ReadToolResult` 检索或切片完整的 CAS 持久化工具输出，或在空闲时执行 `/compact` 汇总历史。通过 **Runs** 查看规范化的执行尝试、工具结果、检查点、用户更正和已上报的用量。
- **连接 MCP 工具。** 在 **Settings → MCP servers** 中发现并选择可信本地程序或 HTTP 服务提供的工具。出现审批提示时请检查目标和参数。参阅[接入指南与限制](docs/architecture/session-runtime.zh-CN.md#mcp)。
- **复用记忆。** 让 Mico 记住跨项目的个人偏好，或只在当前工作区生效的规则。在 **Settings → Memory** 中可以查看来源、修改或忘记记忆。
- **协同处理任务。** 在右侧 **Agents** 查看子智能体的运行状态、审批与执行记录。对于使用独立工作树的任务，在 **Changes** 检查差异和冲突。是否能写入取决于工作区、角色与操作系统隔离能力。
- **跟踪代码执行。** 展开 `RunCode` 查看嵌套工具调用。打开项目旁的 **Handoff** 检查已完成工作、阻塞项与下一步。
- **调整工作区。** 选择浅色、深色或跟随系统的外观，切换主题预设和代码高亮主题，调整侧栏宽度或使用快捷键导航。

## 架构导览

桌面端和通过 `createAgentSession` 打开的无界面会话共用 [`@mico/coding-agent`](packages/coding-agent/README.zh-CN.md) 的 [CodingAgent](packages/coding-agent/src/runtime/coding-agent.ts)。它核对输入预算、调用[模型循环](packages/agent-core/src/loop/model-loop.ts)，并在独立的 [`@mico/code-mode`](packages/code-mode/README.zh-CN.md) QuickJS 沙箱上执行嵌套脚本。[工具注册表](packages/coding-agent/src/tools/core/registry.ts)检查权限并派发调用，桌面非会话适配器则通过 `@mico/coding-agent/knowledge` 与 `@mico/coding-agent/sandbox` 消费叶子辅助能力。

| 入口 | 到达运行时的路径 | 历史与授权 |
| --- | --- | --- |
| 桌面 | React → [渲染端 API](src/renderer/api/) → 隔离预加载层 → [主进程 IPC](src/main/ipc/handlers/chat.ts) → [SessionHost](src/main/ai/session/session-host.ts) | 四个 SQLite 数据库分别保存会话、记忆、目录和模型配置。所属窗口负责交互审批。已启动的工具结果未知时，原回合不能重试。 |
| 无界面 | [createAgentSession](packages/coding-agent/README.zh-CN.md#入口选型) → [AgentSession](packages/coding-agent/src/runtime/agent-session.ts) | 默认使用内存会话树与最小工具配置，可选 JSONL。默认拒绝需要审批的操作。 |
| 测试 | [createTestHarness](packages/coding-agent/src/testing.ts) → 同一会话工厂。[评测包](packages/eval/README.zh-CN.md)也导出此助手。 | 在临时工作区使用脚本化模型。此助手默认自动批准。 |

**跟踪一次请求。** 对话传输层先订阅，再发起请求。主进程校验发送方和参数。文本可在模型步骤完成前显示，最终工具结果先写入日志再发布。MCP 检索读取本地目录，实际调用另行授权并复核目录。

![桌面架构中渲染进程、预加载层、主进程和智能体包的依赖关系](docs/diagrams/mico-architecture.zh-CN.svg)

[交互式桌面总览](docs/diagrams/mico-architecture.zh-CN.html) · [上下文与审批流程](docs/diagrams/mico-context-assembly.zh-CN.html) · [架构总览](docs/architecture/README.zh-CN.md) · [按行为定位源码](docs/architecture/layered-harness.zh-CN.md#按行为定位源码) · [架构决策记录](docs/adr/README.zh-CN.md)

在 GitHub 上可以直接查看 SVG。要使用交互式图表，请在本地打开 HTML，并将所有图保留在 [docs/diagrams](docs/diagrams/) 同一目录下，以便离线跳转。九张架构图均提供中英文版本，图内跳转保持当前语言。

| 想了解的问题 | 图表 | 源码入口 |
| --- | --- | --- |
| 系统外部有哪些参与者，信任边界在哪里？ | [系统上下文](docs/diagrams/mico-system-context.zh-CN.html) · [SVG](docs/diagrams/mico-system-context.zh-CN.svg) | [系统图源](docs/diagrams/specs/mico-system-context.zh-CN.json) |
| 哪些数据在显示前已持久化，如何阻止不安全的重试？ | [持久化与恢复](docs/diagrams/mico-durability-recovery.zh-CN.html) · [SVG](docs/diagrams/mico-durability-recovery.zh-CN.svg) | [恢复流程图源](docs/diagrams/specs/mico-durability-recovery.zh-CN.json) |
| 用户操作如何到达桌面宿主？ | [桌面架构](docs/diagrams/mico-architecture.zh-CN.html) · [SVG](docs/diagrams/mico-architecture.zh-CN.svg) | [对话工作区](src/renderer/hooks/chat/use-chat-workspace.ts) → [预加载桥接](src/preload/desktop-api.ts) → [IPC 注册](src/main/ipc/register.ts) |
| 编程智能体、Code Mode 沙箱和桌面宿主如何协作？ | [编程智能体](docs/diagrams/mico-coding-agent.zh-CN.html) · [SVG](docs/diagrams/mico-coding-agent.zh-CN.svg) | [会话宿主](src/main/ai/session/session-host.ts) · [工具组装](packages/coding-agent/src/runtime/tools/workspace-tools.ts) |
| 技能、记忆和 MCP 如何进入模型步骤？ | [上下文与审批](docs/diagrams/mico-context-assembly.zh-CN.html) · [SVG](docs/diagrams/mico-context-assembly.zh-CN.svg) | [上下文组装](packages/coding-agent/src/runtime/context/turn-capture.ts) · [MCP 宿主](src/main/ai/mcp/servers.ts) |
| 四种协议如何输出统一的事件流？ | [模型服务](docs/diagrams/mico-ai-providers.zh-CN.html) · [SVG](docs/diagrams/mico-ai-providers.zh-CN.svg) | [协议注册表](packages/ai-providers/src/provider-registry.ts) · [适配器工厂](packages/ai-providers/src/create-provider.ts) |
| 回复何时显示，何时保存？ | [桌面回合](docs/diagrams/mico-runtime-workflow.zh-CN.html) · [SVG](docs/diagrams/mico-runtime-workflow.zh-CN.svg) | [对话传输](src/renderer/services/ai-transport/electron-chat-transport.ts) · [回合结算](packages/coding-agent/src/runtime/turn/active-turn.ts) |
| 哪些工具调用可以执行或重试？ | [工具执行与恢复](docs/diagrams/mico-tool-execution.zh-CN.html) · [SVG](docs/diagrams/mico-tool-execution.zh-CN.svg) | [工具注册表](packages/coding-agent/src/tools/core/registry.ts) · [运行恢复](src/main/ai/session/runs.ts) |
| 流式参数何时构成完整的工具调用？ | [Chat Completions 流式解析](docs/diagrams/mico-provider-stream.zh-CN.html) · [SVG](docs/diagrams/mico-provider-stream.zh-CN.svg) | [SSE 适配器](packages/ai-providers/src/adapters/openai-compatible.ts) · [工具调用组装器](packages/ai-providers/src/streaming/tool-calls.ts) |

## 编程智能体如何工作

可以沿着一次 CI 排查，从首条消息跟踪到工具审批、上下文压缩和中断恢复。指南说明更正何时送达模型，以及如何在不重跑命令的情况下查阅历史工具结果。

[查看从协议适配到评测的六个层级](docs/diagrams/harness/01-architecture-spectrum.zh-CN.svg) · [各图覆盖范围](docs/architecture/layered-harness.zh-CN.md#架构视图评估)

| 指南 | English | 简体中文 |
| --- | --- | --- |
| 交互式架构浏览器 | [Harness explorer (5 views, EN/中文, path trace)](docs/diagrams/harness-explorer.html) | [交互式 Harness 浏览器（5 视图、中英切换、路径追踪）](docs/diagrams/harness-explorer.html) |
| 架构总览 | [Architecture hub](docs/architecture/README.md) | [架构总览](docs/architecture/README.zh-CN.md) |
| 渐进式架构（L0–L5） | [Layered harness](docs/architecture/layered-harness.md) | [渐进式 Harness 架构设计](docs/architecture/layered-harness.zh-CN.md) |
| 会话执行与恢复 | [Session runtime](docs/architecture/session-runtime.md) | [会话执行与中断恢复](docs/architecture/session-runtime.zh-CN.md) |
| 存储与持久化（4 SQLite 库） | [Storage and durability](docs/architecture/storage-and-durability.md) | [存储与持久化架构](docs/architecture/storage-and-durability.zh-CN.md) |
| 上下文、压缩与记忆 | [Context and memory](docs/architecture/context-and-memory.md) | [上下文、压缩与双时态记忆](docs/architecture/context-and-memory.zh-CN.md) |
| 工具、技能与 MCP | [Tools, skills, and MCP](docs/architecture/tools-skills-mcp.md) | [工作区工具、技能与 MCP](docs/architecture/tools-skills-mcp.zh-CN.md) |
| 桌面宿主与 IPC | [Desktop host](docs/architecture/desktop-host.md) | [桌面宿主与 IPC](docs/architecture/desktop-host.zh-CN.md) |
| Provider 协议与重放 | [Provider protocols](docs/architecture/provider-protocols.md) | [Provider 协议与重放规整](docs/architecture/provider-protocols.zh-CN.md) |
| 评测与 TLA+ 形式化验证 | [Evaluation and verification](docs/architecture/evaluation-and-verification.md) | [评测、形式化验证与基准](docs/architecture/evaluation-and-verification.zh-CN.md) |
| MCP 连接与审批 | [MCP guide](docs/architecture/session-runtime.md#mcp) | [MCP 接入与审批](docs/architecture/session-runtime.zh-CN.md#mcp) |
| 上下文与审批图谱 | [Context assembly](docs/diagrams/mico-context-assembly.html) | [上下文组装与 MCP 审批](docs/diagrams/mico-context-assembly.zh-CN.html) |
| 编程智能体套件 | [Coding agent](packages/coding-agent/README.md) | [编程智能体套件](packages/coding-agent/README.zh-CN.md) |
| Code Mode 沙箱 | [Code Mode](packages/code-mode/README.md) | [Code Mode 沙箱](packages/code-mode/README.zh-CN.md) |
| 智能体核心循环 | [Agent core loop](packages/agent-core/README.md) | [Agent Core 核心循环](packages/agent-core/README.zh-CN.md) |
| 模型服务适配器 | [AI providers](packages/ai-providers/README.md) | [AI Providers 协议基底](packages/ai-providers/README.zh-CN.md) |
| 共享协议 | [Protocol](packages/protocol/README.md) | [共享协议](packages/protocol/README.zh-CN.md) |
| 评测与夹具 | [Evaluation package](packages/eval/README.md) | [评测包](packages/eval/README.zh-CN.md) |
| 共享组件 | [UI package](packages/ui/README.md) | [共享 UI](packages/ui/README.zh-CN.md) |

## 快速开始

### 从源码运行

按照 [package.json](package.json) 安装 **Node.js 26 或更高版本**和 **pnpm 12**。在仓库根目录执行以下命令。

```sh
pnpm install
pnpm dev
```

### 连接模型

1. 打开 **Settings → Providers**。
2. 配置模型服务的基础 URL 和所需的 API 密钥。连接自定义端点时选择 **Add custom provider**。
3. 拉取或添加模型，然后启用服务商和需要使用的模型。
4. 回到对话，在输入框中选择模型。
5. 选择工作区目录并开始对话。

### 模型设置

在 **Settings → Providers** 中，为自定义服务商选择 **Add model**，或点击已有模型旁的滑杆图标，设置显示名称、上下文窗口、最大输出和温度。清空对应值即可恢复默认设置。

Mico 从上下文窗口中扣除最大输出量，计算输入和摘要请求的可用预算。最大输出留空时，默认预留窗口的四分之一，向上取整且不超过 16,384 token。例如 **8K** 窗口共 8,192 token，默认可输入 6,144 token，预留 2,048 token 输出。窗口未知时，桌面端回退到 48,000 个估算输入 token。Ollama 直接接收配置的窗口大小，远程服务自行执行其限制。

在 **Settings → Chat** 中选择新对话的默认模型和推理深度。在空白对话中切换模型也会更新同一选择。**Last used** 沿用本次应用会话中最后使用的推理深度。OpenAI 和 Anthropic 适配器发送推理请求时会省略温度参数，如需自定义温度请选择 **Off**。

- **Context → Edit limits** 会更新与 Providers 页面相同的模型条目，使用该模型的其他对话会同步生效。**Auto-compaction** 可在估算输入预算达到 70%、80% 或 90% 时自动汇总已完成回合；选择 **Off** 则仅保留硬输入上限与手动 `/compact`。**Compaction model** 默认跟随对话模型；若改选其他服务商，手动和自动摘要请求会将包含工具结果在内的已完成历史发送给该服务商。
- **Tools** 会作用于所有对话的下一个回合。**Read-only** 将工具限制为 Read、Glob 与 Grep；**No tools** 在禁用工具调用的同时仍保留项目指导、显式技能上下文与已保存上下文。使用 **Default** 工具时，可将 **Skill selection** 设为 **Manual** 以隐藏自动目录并仅用 `$` 显式调用技能。
- **Settings → General → Tool model** 控制用于生成对话标题的模型与推理深度。所选模型仅接收首条用户消息；对话中的工具调用仍由对话模型执行。
- **Settings → Permissions** 分别设置新对话的访问范围和审批方式，默认 **Workspace · Request**。可在输入框内调整。**Auto** 可能调用模型判断请求并产生费用。可在 **Approval grants** 查看或撤销已有授权。
- **Settings → Agents → Code checks → Code Mode** 控制 `RunCode` 的可用性。使用默认工具集时，可选择 **Off**、**Hybrid** 或 **Code-only**。默认的 **Hybrid** 同时提供代码执行和常规工具。

Ollama 使用原生 API。使用 LM Studio 时，先启动其本地服务，再添加兼容 Chat Completions 的服务商。支持的协议和基础 URL 规则见[模型服务指南](packages/ai-providers/README.zh-CN.md#支持的-provider)。

模型可用性、工具调用和推理支持取决于服务商与模型。Mico 不提供托管模型服务。对话保存在本地，请求及其中包含的上下文会发给你配置的模型服务。

## 开发与验证

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 启动 Electron 开发环境 |
| `pnpm lint` | 应用代码检查修复和格式化 |
| `pnpm typecheck` | 检查应用和各工作区包的类型 |
| `pnpm test:lint` | 只检查代码，不修改文件 |
| `pnpm test` | 运行应用和工作区单元测试 |
| `pnpm test:coverage` | 检查应用及所有工作区包的覆盖率 |
| `pnpm verify:tla` | 验证所有自动发现的 TLA+ 模型（覆盖重试、队列、压缩、MVCC 记忆、审批与 MCP 重验） |
| `pnpm eval --suite context-offline` | 无须凭据即可检查上下文预算、记忆召回和工具发现 |
| `pnpm eval --suite code-mode-offline` | 离线检查嵌套调用、授权重放、存储和工作线程中断 |
| `pnpm eval --suite context-live --protocol both` | 通过两个已配置的端点比较模型行为。**会消耗 API 额度。** 参阅[配置和限制](docs/architecture/evaluation-and-verification.zh-CN.md#在线上下文评测)。 |
| `pnpm build` | 完成类型检查并构建应用 |
| `pnpm test:e2e --project=electron` | 构建后运行本地 Electron 场景 |

如需打包，请在对应平台执行 `pnpm build:mac`、`pnpm build:win` 或 `pnpm build:linux`。打包和发布细节见 [CI 与发布流程](docs/ci.zh-CN.md)。

- [设计原则与模块归属](docs/design.zh-CN.md)
- [架构总览](docs/architecture/README.zh-CN.md)
- [共用 UI 组件](packages/ui/README.zh-CN.md)
- [编程智能体指南](#编程智能体如何工作)
- [开发与验证](docs/agent-guide.zh-CN.md)
- [Electron 测试与隔离](tests/e2e/README.zh-CN.md)
- [智能体贡献指南](AGENTS.md)和[可选上下文加载机制](docs/agent-context-loading.zh-CN.md)

## 设计参考

Mico 的智能体运行时参考了 [Pi](https://github.com/earendil-works/pi)、[OpenAI Codex](https://github.com/openai/codex) 和 [dsh](https://github.com/deepseek-ai/deepseek-harness)。界面采用 Looseleaf 纸墨视觉风格，并借鉴 [shadcn/ui](https://ui.shadcn.com/)、[Lody](https://github.com/LodyAI/Lody) 和社区的 [Open Claude UI 分析](https://openclaudeui.com/docs)。

## 许可证

[MIT 许可证](LICENSE)。
