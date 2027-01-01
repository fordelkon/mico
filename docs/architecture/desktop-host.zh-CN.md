# 桌面宿主架构

[English](desktop-host.md) · [架构总览](README.zh-CN.md) · [进程与导入规则](../design.zh-CN.md) · [ADR-001](../adr/001-typed-ipc-boundary.zh-CN.md)

跟踪聊天请求时从[渲染端传输层](../../src/renderer/services/ai-transport/electron-chat-transport.ts)开始。新增原生操作时从 [IPC 清单](../../src/shared/IpcChannel.ts)开始。修改准入后的轮次行为请参阅[会话执行](session-runtime.zh-CN.md)。

## 进程生命周期与 IPC

```mermaid
flowchart LR
  UI["聊天钩子与设置"] --> API["@renderer/api"]
  UI --> Stores["渲染端状态仓库"] --> API
  Workers["子代理与授权管理"] --> Stores
  API --> Bridge["沙箱预加载 · window.api"]
  Bridge --> Gate{"帧受信且输入有效？"}
  Gate -->|否| Error["IpcResult 错误"]
  Gate -->|是| Handler["主进程领域处理器"]
  Handler --> Host["SessionHost / CodingAgent"]
  Handler --> Controls["授权与工作树操作"] --> Host
  Handler --> Result["校验输出 · IpcResult"]
  Result --> Bridge
  Error --> Bridge
  Host --> Events["合并并校验轮次事件"]
  Host --> AgentEvents["子代理事件与授权变更"] --> Bridge
  Events --> Bridge
  Host --> Data["SQLite 会话、日志与子代理状态"]
```

### 有序启动

[主进程](../../src/main/main.ts)先应用 `MICO_USER_DATA_DIR`，再获取单实例锁。第二个实例会通知持锁实例显示窗口。Electron 就绪后，`createMainServices` 以 `userData` 为根创建不可变的[路径注册表](../../src/main/desktop/paths.ts)，向存储模块注入路径，并在创建窗口前注册 [Provider 草稿保存回执监听器](../../src/main/desktop/provider-draft-flush.ts)。

[`runStartupPhases`](../../src/main/desktop/lifecycle.ts) 等待每个阶段完成后才进入下一阶段，阶段内的任务并行执行。

1. 初始化密钥库、偏好设置、系统设置、外观、会话数据库和目录数据库。
2. 密钥库就绪后，初始化 [Models](../../src/main/ai/models/models.ts) 及其 Provider 数据库。
3. 初始化工作区、MCP 服务与记忆。工作区与 MCP 共享目录索引。

[SessionHost](../../src/main/ai/session/session-host.ts) 为 [CodingAgent](../../packages/coding-agent/src/runtime/coding-agent.ts) 提供 SQLite 存储、审批、遥测和[回合策略](../../src/main/ai/session/agent-policy.ts)。启动时先恢复中断运行及活动目标，清理过期审批，再启动定时任务。主进程随后初始化窗口、托盘和终端管理器并[注册 IPC](../../src/main/ipc/register.ts)。启动失败时显示原生错误提示并退出。遇到未知迁移时，先备份数据再使用兼容版本。开发时可将 `MICO_USER_DATA_DIR` 指向空目录。

[MainWindow](../../src/main/desktop/main-window.ts) 优先使用离指针最近的显示器，读取失败时回退到主显示器。还原窗口在工作区居中，大小不超过可用区域及 1,000 × 800。无法读取显示器信息时使用该默认尺寸。收到 `ready-to-show` 后，主进程先最大化再显示窗口。

### 有序退出与窗口关闭

启用 `closeToTray` 且托盘可保持窗口存活时，[关闭窗口](../../src/main/desktop/lifecycle.ts)只会隐藏它。其他情况下会先检查是否需要确认，再请求保存 Provider 草稿。即使 `confirmQuit` 已关闭，仍在运行的回复或摘要也会触发确认。

退出时，主进程等待启动结束，停止定时任务和终端，通知托盘进入退出状态，并调用 `agent.beginShutdown()` 停止新轮次准入和摘要。窗口请求保存草稿的同时，MCP 开始关闭。主进程等待代理排空及 MCP 关闭后，执行已注册的清理操作。

- 同一发送方的并发关闭和退出请求共享一次保存尝试。`Providers_DraftFlushed` 表示尝试结束，保存失败也会收到回执。发送方销毁或一秒超时同样会结束等待。
- `LifoDisposer` 按定时任务 → 终端 → 会话宿主 → 模型 → 记忆 → 目录数据库 → 会话数据库 → 托盘的顺序清理。前两项此时可能已经停止。会话宿主会取消子代理事件订阅并释放分类器和代理。每项默认有独立的两秒超时。超时后继续下一项，原先的 Promise 仍可能执行。主进程记录失败并继续退出。
- 强制终止可能跳过排空过程。持久化边界见[恢复机制](storage-and-durability.zh-CN.md)。

### 类型化 IPC 边界与发送方清理

1. [`ipcManifest`](../../src/shared/IpcChannel.ts) 定义调用、推送和回执方法。[桌面契约](../../src/shared/ipc/contracts.ts)将通道映射到校验规则并推导出 `DesktopApi`。共用的传输类型位于 [`@mico/protocol`](../../packages/protocol/README.zh-CN.md)。
2. [MainWindow](../../src/main/desktop/main-window.ts) 开启沙箱，阻止不受信的导航，拒绝创建新窗口。HTTP、HTTPS 和邮件链接可交给系统打开。[注册层](../../src/main/ipc/register.ts)仅接受来自主帧、URL 受信且能找到所属窗口的调用。开发模式配置渲染端地址后按同源判断。打包后必须精确匹配渲染端文件 URL。
3. [`registerInvokeChannels`](../../src/main/ipc/define-channel.ts) 先核验发送方，再解析输入、调用[领域处理器](../../src/main/ipc/handlers/)并校验输出。传输结果为 `IpcResult<T>`。失败时返回 `UNTRUSTED_SENDER`、`INVALID_INPUT`、`INVALID_OUTPUT`、处理器的结构化错误或兜底的 `INTERNAL`。
4. [预加载层](../../src/preload/desktop-api.ts)解包返回值或抛出 `IpcError`。[`@renderer/api`](../../src/renderer/api/index.ts) 读取当前桥接对象。桌面操作用 `desktopApi`，桥接可能不存在时用 `getDesktopApi()`，组件订阅用 `useIpcEvent`。同一普通推送通道复用一个 Electron 监听器，最后一个订阅取消后移除。草稿保存使用独立的请求与回执通道。

[聊天处理器](../../src/main/ipc/handlers/chat.ts)在以当前发送方的身份启动轮次前请求订阅子代理事件。调用成功仅确认启动请求已处理。准入失败、进度和结算由 `Chat_TurnEvent` 报告。[主进程事件发送器](../../src/main/ipc/event-emitter.ts)等待 16 毫秒、达到 2,048 个字符或收到不同事件时发送缓冲的增量。`sendIpcEvent` 会跳过已销毁的发送方并丢弃校验失败的载荷。

| 推送路径 | 合并规则 |
| --- | --- |
| `chat.onTurnEvent` | 按独立流桶合并同一会话、请求、片段类型与 ID 下无 Provider 元数据的连续文本或推理增量、同一工具调用与输出流的实时工具输出增量，以及匹配工具调用、执行轮次和输出流的 Code Mode 控制台片段；已挂载 `agents.onEvent` 时省略重复的子代理帧。 |
| [`agents.onEvent`](../../src/main/ipc/handlers/agents.ts) | 按会话、运行、工作线程、流、步骤与工具调用分桶合并连续子代理增量，并在刷新发送时执行机密脱敏。运行状态更新和时间线事件仅刷新对应运行的缓冲输出，不影响并发同级运行。 |
| [`approvals.onGrantsChanged`](../../src/main/ipc/handlers/approvals.ts) | 授权变更逐条通知。查询授权列表可获取当前记录。 |

[RendererSenderGate](../../src/main/ipc/renderer-sender-gate.ts) 监听崩溃、主帧跨文档导航与销毁。清理时中止该发送方的轮次，释放流缓冲和终端订阅，取消其手动压缩。[ToolApprovals](../../src/main/ai/session/approvals.ts) 拒绝其他窗口代为回应。建模范围见 [ApprovalSenderLifecycle](../../src/main/ai/session/models/ApprovalSenderLifecycle.tla)。

## 模型与 Provider 库

### ProviderDatabase 与主进程解析

[ProviderDatabase](../../src/main/data/providers/database.ts) 使用统一 SQLite 引擎和[有序迁移](../../src/main/data/providers/migrations.ts)，初始化 Ollama 与唯一的选型记录。[库查询](../../src/main/ai/models/provider-library.ts)使用预编译 SQL，在事务内替换配置或同步发现结果。移除条目时清理失效选择。同步时保留手动添加的模型，新发现模型默认禁用。[行转换](../../src/main/ai/models/provider-library-codec.ts)负责配置、能力和定价。

- [Models](../../src/main/ai/models/models.ts) 要求模型与 Provider 同时启用。仅未绑定的会话使用全局选择。后台模型单独解析。重试必须匹配原条目、Provider、模型 ID 和配置摘要。计算摘要时省略 API 密钥，遮蔽已识别的凭证请求头。[适配器缓存](../../src/main/ai/models/provider-cache.ts)以解析后的完整配置为键，更换凭证会创建新适配器。
- [SecretVault](../../src/main/security/secret-vault.ts) 通过 Electron `safeStorage` 处理 `secrets.json` 中的具名密钥，并为 Provider 内联 API 密钥提供编解码。密钥管理接口返回元数据和提示。主进程建立连接时解析具名密钥与请求头，引用缺失会阻止使用。[更新密钥](../../src/main/ipc/handlers/desktop.ts)会使 Provider 和受影响的 MCP 缓存失效。
- 模型测试和发现使用已解析的连接。流处理见 [Provider 协议](provider-protocols.zh-CN.md)。

### Provider 草稿保存与对账

[ProviderLibraryProvider](../../src/renderer/components/providers/provider-library.tsx) 分离状态与操作。未填写完整的文本留在表单内。有效编辑同步写入引用，经 150 毫秒防抖进入串行[自动保存队列](../../src/renderer/components/providers/use-autosave-queue.ts)。仅当前修订可采用主进程修正后的选型。保存失败会保留编辑供重试。

结构变更先在队列占位，再等待草稿提交。添加或同步模型后会重新读取权威目录，同时保留较新的本地连接编辑。读取失败会阻止整库保存，直到对账成功。选择或编辑模型会立即保存，确保下一次发送使用已保存的选项。

## 工作区与项目目录

[Workspaces](../../src/main/ai/workspace/workspaces.ts) 根据 `workspace-projects.json` 将项目 ID 解析为根目录。初始默认目录为 `<userData>/workspaces/default`。添加目录时规范化路径，若已有匹配的归档项目就恢复该项目。归档当前默认项前需先选择另一默认项。[JsonDocument](../../src/main/data/atomic-json.ts) 串行执行更新，通过同目录临时文件替换目标文件。写入失败时保留原有已提交快照。

### 编辑技能与浏览文件

- [WorkspaceSkillManager](../../src/main/ai/workspace/skill-manager.ts) 按需加载技能正文并向目录同步元数据。输入框应用技能偏好，[设置页](../../src/renderer/components/settings/skills/use-skills-catalog.ts)列出未经过该过滤的有效技能，必要时回退到默认项目或首个项目。按 ID 读取技能不会获得调用权限。
- 编辑仅写入项目或用户的 `.agents/skills`。其他来源需先复制。重命名会移动整个目录和辅助文件。删除操作移除 `SKILL.md` 以及空的父目录。[导入器](../../src/main/ai/workspace/skill-importer.ts)将预览令牌与项目绑定。新预览会替换上次快照。导入 Markdown 时仅包含该文档。导入目录时拒绝链接和特殊文件，辅助资源上限为 16 MiB 和 512 项。
- [Files](../../src/main/ai/workspace/inspector/file-tree.ts) 最多列出 600 项，深度到第 6 层，跳过忽略项和符号链接。搜索及 **Touched** 可深入更多层级，只对匹配项计数。预览会校验路径范围，检查二进制内容并遮蔽检测到的密钥。[Changes](../../src/renderer/components/chat/workspace-dock/changes-tab.tsx) 在对话记录之外展示工作区变更。
- [终端进程](../../src/main/desktop/terminal/pty-session.ts)在 Windows 上默认通过 `node-pty` 使用 PowerShell 和 ConPTY，POSIX 使用 `python3` PTY 桥。[创建终端](../../src/main/ipc/handlers/terminal.ts)时由主进程选择已注册的工作目录。

### 会话管理

[会话控件](../../src/renderer/components/chat/conversation/session-controls.tsx)向当前分支发送[操作](../../src/main/ai/session/session-actions.ts)。除了停止目标，修改状态都要求会话空闲。

- **Branches** 要求跟进队列为空且已核对所有未知工具结果。分叉还要求当前会话末尾与请求一致，且没有待恢复的轮次。切换时清除运行时缓存。各分支共享工作区文件。
- **Plan** 支持添加、替换或撤销约束，以及撤销已记录的折叠。
- **Goals** 中的 **Run once** 发起一次只读报告。**Auto run** 在最终报告缺少指定文字时有限续跑。每次模型调用都可能产生费用，回执只证明报告含有指定文字。用户停止、执行出错、工具结果未知或达到预算上限时停止。验收器抛错时仅重试同一检查，最多重试两次，仍不可用则暂停。重启不会自动请求模型。研究失败或中断后，先核对未知工具结果，再从 Goals 重跑。
- **Permissions** 最多显示最近 100 条决策及脱敏理由。关闭中断提醒会取消待审批请求。重试需要重新授权。

### 隔离范围与审批

[输入框](../../src/renderer/components/chat/composer/composer-permission-selector.tsx)分别设置当前会话的访问范围（Workspace、Read-only、Full）与审批方式（Request、Auto、Turbo、Plan）。[Chat 和 Permissions](../../src/renderer/components/settings/new-chat-access.tsx) 共用新会话默认值，初始为 **Workspace · Request**。新会话保存两项选择，现有会话通过 [`sessions.setExecutionModes`](../../src/main/ipc/handlers/sessions.ts) 更新。[SessionHost](../../src/main/ai/session/session-host.ts) 优先使用轮次显式设置，再使用会话已保存值。[桌面策略](../../src/main/ai/session/agent-policy.ts)补齐默认值，并对无人值守任务施加只读限制。Chat → Tools 会限制所有会话下一轮可用的工具。

- **Model review** 为 Auto 和 Turbo 提供审核建议、快速模型、审批模型、超时与拒绝次数限制。模型可接收用户指令、近期决策和操作上下文，审核可能产生费用。需要强制询问或阻止时，使用 **Permissions by tool** 或 **Hooks**。恢复权限默认值保留已保存授权及 Hooks。
- [OS command sandbox](../../src/renderer/components/settings/agents/permissions-sandbox-section.tsx) 控制隔离不可用时的处理方式及网络策略（Deny all、Allowlist only 或 Unrestricted）。`approvals.getContainmentStatus` 报告实际后端和降级原因。单凭选定的工作区模式无法证明内核隔离已生效。
- [审批卡片](../../src/renderer/components/chat/conversation/tools/tool-permission-card.tsx)提供单次决策，若有建议还可按作用域授权。[Approval grants](../../src/renderer/components/settings/agents/permissions-grants-section.tsx) 列出已保存的权限，支持通过[授权状态仓库](../../src/renderer/stores/approval-grants-store.ts)单独或批量撤销。
- 只读研究目标和[定时运行](../../src/main/desktop/task-scheduler.ts)固定使用 `read-only` 与 `dont-ask`，禁用 Code Mode，跳过模型审批。定时任务和 Run once 禁用委派。工具访问为默认模式且启用委派时，Auto run 每次尝试可用当前模型启动最多两个隔离的前台只读助手。目标合计主代理和助手的步数，按轮数、步数、活跃时间和连续失败次数限额。报告驱动未上报金额，通用美元上限无法限制报告费用。未指定项目的任务在执行时使用默认工作区。若已有后台任务运行，本次任务可能被跳过。定时任务页订阅当前运行的任务 ID。运行期间暂时禁止手动发起其他只读任务，仍可发送提醒。

## 渲染端聊天与输入框

### 子代理与 Code Mode

将 **Chat → Available tools** 设为 **Read-only** 或 **No tools** 后，**Agents** 会将 Code Mode 显示为 **Off**，并提示已启用的委派处于暂停状态。恢复 **Default** 后，之前保存的偏好会重新生效。状态栏分别统计排队中和运行中的子代理。点击队列可查看等待最久的任务。详情面板显示子代理的工作区、访问模式和审批模式。命令审批卡还会显示实际使用的沙箱后端和联网限制。

[Settings → Agents](../../src/renderer/components/settings/agents/agents-settings.tsx) 集中管理委派、角色、工作线程限额和代码检查。[桌面策略](../../src/main/ai/session/agent-policy.ts)要求工具访问为默认模式才可使用委派和 Code Mode。**Enable delegation** 控制是否提供子代理，**Allow shared context** 控制能否继承上下文。**Automatic delegation** 在新配置中默认开启，已保存的选择继续生效。开启时鼓励模型委派独立任务，可能额外消耗令牌。关闭时提示模型仅在明确要求时委派。工具是否可用由 **Enable delegation** 控制。Explorer、Planner、Verifier 与 Adversary 为只读角色。Coder 另需可写的工作区及[支持的操作系统沙箱](../../packages/coding-agent/src/agents/isolation/worktree-pool/sandbox.ts)。Windows 上需由 [MXC](../../packages/coding-agent/src/tools/operations/sandbox/mxc.ts) 探测到原生 ProcessContainer 与拒绝路径能力。可写角色不可用时，其他角色仍可并行调查和复核，主代理可在授权范围内编辑。选择 Auto 审批不会改变隔离范围或开启委派。

[切换对话](../../src/renderer/components/chat/chat-main.tsx)时预加载该会话已持久化的子运行，标题徽标和状态栏无需等待打开面板即可更新。右侧 [Agents 面板](../../src/renderer/components/chat/workspace-dock/agents-tab.tsx)读取[会话独立的子代理树](../../src/renderer/stores/subagent-store.ts)，支持 **All**、**Active** 和 **Needs attention** 筛选。[Chat](../../src/renderer/components/chat/workspace-dock/agents-inspector-pane.tsx) 汇集实时输出、审批、时间线和报告。活动运行提供 **Steer**、**Force Wrap-Up** 与 **Cancel**。保留历史的已停止子代理可接收 **Resume** 请求。[Changes](../../src/renderer/components/chat/workspace-dock/agents-worktree-diff.tsx) 展示分配的路径、文件差异和冲突。检查后再选择 **Merge worktree** 或确认 **Discard**。

子代理聊天与主聊天共用消息列表和输入框样式。**Instruction** 和 **To parent** 标明消息方向。每个子代理的草稿分别保存在内存中。桌面端选择 **Expand agent chat** 可在主区域查看子代理对话，选择 **Restore side-by-side chat** 可恢复双栏。用 **Parent** 查看上级子代理，用 **Main chat** 返回主对话。

**Waiting for reply** 表示子代理需要决定。可在分派卡片点击 **Reply**，或通过状态栏打开待回复的子代理。输入框会将答复绑定到该问题。若父代理已作答，迟到的答复不会启动新任务。回复消息不会授予工具执行权限。

空间不足时，标题栏优先保留当前面板与需要关注的子代理入口。分派卡片按状态汇总数量，有数据时显示每个子代理正在使用的工具和活动耗时。**Report** 可就地展开 Markdown 报告，**Inspect** 打开子代理的 **Chat**，显示指令、工具活动和回复。实时 **Thinking** 状态不携带推理文本。模型完成输出并过滤私密内容后，对话中可显示公开的思考摘要。

模型开始输出前遇到暂时性网络错误时，子代理按桌面端网络设置重试。列表加载失败时可在面板内重试。**Resume** 在后台恢复任务。应用重启后，请启用委派并在主对话中发送一条消息，重新连接协调器后即可恢复已有历史的子代理。

[Code checks → Code Mode](../../src/renderer/components/settings/agents/agents-harness-section.tsx) 提供 Off、Hybrid（默认）和 Code-only。启用 `RunCode` 时，[Hybrid](../../packages/coding-agent/src/runtime/tools/workspace-tools.ts) 保留常规工具。Code-only 仅暴露 `RunCode` 及可用的 `ReadToolResult` 和 `FoldContext`。嵌套调用仍受策略约束。[实时状态仓库](../../src/renderer/stores/code-mode-store.ts)按工具调用 ID 索引控制台输出及内部调用。[CodeModeTrace](../../src/renderer/components/chat/conversation/tools/code-mode-trace.tsx) 合并实时更新与已保存结果，显示等待审批、重放、失败和返回值。

RunCode 复用之前的结果时，轨迹会保留原始执行耗时和文件改动。拒绝或取消会结束等待审批的步骤。回放失败结果时仍会显示失败状态。

### 渲染端状态仓库与外观

[外部状态仓库](../../src/renderer/stores/index.ts)提供快照和订阅。[偏好设置](../../src/renderer/stores/preferences-store.ts)按分区排队更新，收到推送后忽略过期读取结果。[工作区目录](../../src/renderer/stores/workspace-store.ts)复用进行中的加载请求。[终端状态](../../src/renderer/stores/terminal-store.ts)分别管理项目列表、会话状态与终端输出监听器。

[AppearancePreferences](../../src/main/desktop/appearance-preferences.ts) 将外观持久化到 `preferences.json`，同步原生外观、选择初始窗口底色并广播已解析的 `ThemeState`。React 挂载前，[启动入口](../../src/renderer/main.tsx)调用 [`preheatAppearance`](../../src/renderer/stores/appearance-store.ts)，先应用本地记录或系统外观，再订阅并读取主进程状态，最多等待 1.5 秒。修订号防止过期读写覆盖较新的推送。[AppearanceProvider](../../src/renderer/components/appearance-provider.tsx) 将已挂载的组件连接到状态仓库。样式变量归属见[样式原则](../styling.zh-CN.md)。

### 聊天状态边界与传输层

产品组件通过[聊天公共入口](../../src/renderer/hooks/chat/index.ts)获取聊天状态。

| 关注点 | 归属 |
| --- | --- |
| 会话列表、重命名与删除、标题更新、回复控制 | [useChatWorkspaceState](../../src/renderer/hooks/chat/use-chat-workspace.ts) |
| 每个会话独立的 SDK Chat、审批、队列、纠偏与恢复 | [useChatSessions](../../src/renderer/hooks/chat/use-chat-sessions.ts) 和[会话工厂](../../src/renderer/hooks/chat/chat-session-factory.ts) |
| 切换会话时的后台回复与摘要 | [useChatActivity](../../src/renderer/hooks/chat/use-chat-activity.ts) |
| 节流读取消息，恢复文档、技能、纠偏与工具片段，单独订阅先进先出审批队列 | [对话记录钩子](../../src/renderer/hooks/chat/conversation-transcript.ts) |

[ElectronChatTransport](../../src/renderer/services/ai-transport/electron-chat-transport.ts) 在发送前订阅事件，按请求 ID 过滤，并在渲染端单独按 16 毫秒或 4,096 个字符合并连续的文本、推理及同工具调用的 `tool-input-delta` 增量。其他片段和终态事件到达前先发送已有缓冲。本地中止会丢弃待发批次、移除监听并向主进程请求取消。再次发送及删除需等待取消确认。取消失败可按请求 ID 重试。可用 **Retry stop** 重新请求确认。等待时可以编辑草稿，暂时不能发送。

### 导航与输入框草稿

[useActiveSession](../../src/renderer/hooks/chat/use-active-session.ts) 在应用加载结果或模型能力前检查导航修订号。首次发送时捕获项目与选项。若用户在创建期间切换页面，已接受的回复会在后台运行。明确选中的项目消失后，需要重新选择。侧栏立即标记目标会话。历史消息加载不等待工作区可用性检查，切换完成前暂时禁止发送。

在工作区面板中，用方向键移动标签焦点，按回车或空格打开面板。浏览经过 Terminal 不会启动终端。切换面板时，Files 和 Changes 保留筛选条件。在设置中选择搜索结果可展开并定位相应控件。**Cancel discovery** 停止 MCP 发现请求并保留正在编辑的草稿。

[草稿](../../src/renderer/components/chat/composer/draft/composer-drafts.ts)按会话和分支保存在内存中。新聊天跨项目共用一份草稿。发送成功仅清除捕获的草稿。`admissionRejected` 会恢复文本、粘贴标记与附件，通过 **Switch drafts** 保留后续编辑。准入后发生的失败会保留已记录的提示词。

[编辑器](../../src/renderer/components/chat/composer/draft/composer-draft-editor.ts)配合原生撤销与重做维护粘贴内容。损坏或失去原文的标记会阻止发送。[统一投影](../../src/renderer/components/chat/composer/draft/composer-draft-model.ts)负责解析命令、技能和粘贴标记。

### 显示与上下文检查

[TurnDisplayAssembler](../../packages/coding-agent/src/session/presentation/display.ts) 在实时和恢复的回复中保留文本、推理、工具与纠偏的顺序。助手文本默认显示上限为 262,144 个字符。[工具摘要](../../packages/coding-agent/src/session/presentation/tool-trace.ts)对预览单独限长，不影响 Provider 重放。若工具结果未知，先检查脱敏后的调用，独立核实结果并记录证据。重试需单独操作。

[`/context`](../../src/renderer/components/chat/conversation/context-report.tsx) 优先读取最新的[实时估算](../../packages/protocol/src/types/context-measurement.ts)。已保存的空闲会话若无实时估算，会请求 `sessions.contextProjections`，采用最新步骤中可用的估算。[明细](../../src/renderer/components/chat/conversation/context-report-breakdown.tsx)按可用数据展示八类用量、预留输出和剩余输入空间。数据缺失时可能只显示模型限制与历史计数。[检查器](../../src/renderer/components/chat/conversation/use-context-projections.ts)按需读取步骤详情，切换会话时重置缓存。估算不含 Provider 隐藏状态。

## 跟进队列、实时纠偏与运行诊断

### 待发跟进队列

[跟进消息](../../src/main/ai/session/follow-ups.ts)保存在 `session_follow_ups`，排队时不进入模型历史。[上限](../../src/shared/ipc/schemas/follow-ups.ts)为十条，每条最多 65,536 个 UTF-16 码元。请求 ID `follow-up:<item.id>` 同时用于队列和已记录运行的去重。准入时在同一事务内复核队首 ID 与完整文本、移除队首并记录轮次。准入被拒时保留队首。

[FollowUpQueue](../../src/renderer/hooks/chat/follow-up-queue.ts) 派发时采用当前会话选项。编辑期间暂缓派发。切换会话后，未保存的编辑内容保留在内存中。**Save** 写入修改，**Cancel** 放弃修改。成功后可继续下一条。取消、失败或重新打开会话时暂停队列，等待用户恢复。参见 [FollowUpQueue.tla](../../packages/coding-agent/models/FollowUpQueue.tla)。

### 实时轮次纠偏

[纠偏](../../src/main/ai/session/journal/steering.ts)绑定发送方、会话和请求。[上限](../../packages/protocol/src/types/session.ts)为每次尝试 32 条，每条去除首尾空白后最多 8,192 个 UTF-16 码元。相同 ID 对应不同文本时会被拒绝。

日志先记录 `pending` 回执。进行中的工具结算后，下一次请求按到达顺序纳入纠偏并检查输入预算。`applied` 表示发送前已纳入请求，Provider 仍可能失败。未用纠偏随本次尝试结束而过期。[TurnSteering](../../src/renderer/hooks/chat/turn-steering.ts) 通过 `chat.listSteering` 核对丢失的回执并保持终态稳定。参见 [SteeringQueue.tla](../../packages/coding-agent/models/SteeringQueue.tla)。

### 运行历史与用量诊断

[运行诊断](../../src/main/ai/session/diagnostics.ts)汇总规范化记录，不传输提示词正文、工具参数或输出。[契约](../../src/shared/ipc/schemas/diagnostics.ts)包含总计与最近最多十次尝试。缺失的耗时和令牌计数可为 `null`。工具总计包含已结算调用及核对后确认的成功与失败。每种工具首次失败之后的错误计为重复失败。

缓存诊断纳入辅助模型步骤，包括没有关联运行的会话级用量。[用量报表](../../src/main/ai/session/usage.ts)按模型和工作区汇总所选时间段内的常规与辅助用量。[SystemSettings](../../src/main/desktop/system-settings.ts) 负责报表及导出。
