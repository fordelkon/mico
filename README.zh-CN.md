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

从**会话**开始读图。宿主接收请求，模型循环按步骤组装上下文，工具在授权后才能操作工作区。桌面端把执行证据写入日志，用于恢复和重试。

[![宿主接入、一次尝试中的决策及其依赖的资源](docs/diagrams/mico-domains.zh-CN.svg)](docs/diagrams/mico-domains.zh-CN.html)

[打开交互总图](docs/diagrams/mico-domains.zh-CN.html) · [按领域查找专题图](docs/architecture/README.zh-CN.md) · [术语表](CONTEXT.zh-CN.md) · [设计决策](docs/adr/README.zh-CN.md)

## 编程智能体如何工作

- [追踪一次回合](docs/architecture/session-runtime.zh-CN.md)，了解纠偏何时生效、排队消息何时开始。
- [检查工具授权](docs/architecture/tools-skills-mcp.zh-CN.md)，区分模型提议、用户批准与实际执行。
- [判断能否重试](docs/architecture/storage-and-durability.zh-CN.md)，核实中断前的写入结果。
- [选择接入方式](docs/architecture/layered-harness.zh-CN.md)，比较桌面端、无头会话与测试环境的存储和审批策略。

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
