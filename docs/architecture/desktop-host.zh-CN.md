# 桌面宿主架构

[English](desktop-host.md) · [架构总览](README.zh-CN.md)

桌面宿主围绕环境无关的工作区包组合 Mico 的 Electron 主进程、隔离的预加载桥接层与 React 渲染进程。它负责应用启动与有序退出、基于 Schema 校验的 IPC、Provider 库持久化、已注册工作区目录、渲染端聊天状态、输入框草稿、待发跟进队列、实时轮次纠偏、显示拼装、`/context` 上下文视图、运行诊断以及主题状态同步。

相邻子系统请参阅[设计原则](../design.md)、[分层 Harness](layered-harness.zh-CN.md)、[会话运行时](session-runtime.zh-CN.md)、[存储与持久化](storage-and-durability.zh-CN.md)、[上下文与记忆](context-and-memory.zh-CN.md)、[工具、技能与 MCP](tools-skills-mcp.zh-CN.md)、[Provider 协议](provider-protocols.zh-CN.md)以及[评估与验证](evaluation-and-verification.zh-CN.md)。关键架构决策记录于 [ADR-001](../adr/001-typed-ipc-boundary.md)、[ADR-003](../adr/003-layered-agent-host.md)、[ADR-006](../adr/006-side-effect-governance.md) 与 [ADR-009](../adr/009-formal-tla-protocol-verification.md)。

## 进程生命周期与 IPC

```mermaid
flowchart LR
  subgraph Renderer["渲染进程 (React)"]
    UI["Chat Workspace, Composer, ContextReport, AppearanceProvider"]
    Hooks["@renderer/hooks/chat & ElectronChatTransport"]
    LibUI["ProviderLibraryProvider & useAutosaveQueue"]
  end

  subgraph Preload["预加载桥接层 (无 Zod)"]
    Bridge["window.api via createDesktopApi(ipcManifest)"]
  end

  subgraph Main["主进程 (Electron)"]
    IPC["registerInvokeChannels & sendIpcEvent (Zod)"]
    Gate["RendererSenderGate & ToolApprovals"]
    Services["Models, Workspaces, McpServers, Memories, SessionHost"]
    Chrome["MainWindow, SystemTray, AppearancePreferences, lifecycle.ts"]
    DBs["SQLite (sessions, providers, memory, catalog) & JsonDocument"]
  end

  UI --> Hooks
  UI --> LibUI
  Hooks --> Bridge
  LibUI --> Bridge
  Bridge -->|"IPC invoke / push / ack"| IPC
  IPC --> Gate
  IPC --> Services
  IPC --> Chrome
  Gate --> Services
  Services --> DBs
  Chrome --> DBs
```

### 有序启动

[`src/main/main.ts`](../../src/main/main.ts) 在设置 `MICO_USER_DATA_DIR` 时重定向 `app.getPath('userData')`（便于 E2E 与手动测试实例与已安装应用并行隔离运行），随后申请 `app.requestSingleInstanceLock()`，注册进程崩溃与控制台诊断（`watchDiagnostics`），并在 `app.whenReady()` 中执行 `createMainServices()`。

主进程服务严格按依赖顺序初始化：

1. `registerProviderDraftFlush()`（[`provider-draft-flush.ts`](../../src/main/desktop/provider-draft-flush.ts)）在任何窗口创建之前注册 `Providers_DraftFlushed` 确认监听，避免渲染进程刷新草稿时遇到未注册通道。
2. 构造 [`AppearancePreferences`](../../src/main/desktop/appearance-preferences.ts) 并通过 [`PreferencesStore.open`](../../src/main/desktop/preferences.ts) 加载 `settings.json`。
3. 构造 [`SessionDatabase`](../../src/main/data/sessions/database.ts)（`sessions.db`）与 [`CatalogDatabase`](../../src/main/data/catalog/database.ts)（`catalog.db`）；[`SystemSettings`](../../src/main/ipc/system-settings.ts) 初始化 `network.json`，并向 [`Models`](../../src/main/ai/models/models.ts) 提供 `providerDependencies`（网络超时配置）。
4. 异步初始化 `appearancePreferences.initialize()`、`models.initialize()`（`providers.db`）、`sessionDatabase.initialize()` 与 `catalogDatabase.initialize()`。
5. [`CatalogStore`](../../src/main/data/catalog/catalog-store.ts) 包装 `CatalogDatabase`；[`Workspaces`](../../src/main/ai/workspace/workspaces.ts) 与 [`McpServers`](../../src/main/ai/mcp/servers.ts) 注入 `catalogStore` 并完成初始化。
6. [`Memories`](../../src/main/ai/memory/memories.ts) 在 `<userData>/memory` 下初始化 `memory.db`。
7. [`SessionHost`](../../src/main/ai/session/session-host.ts) 装配 `CodingAgent`、`SqliteSessionStore`、`ToolApprovals`、`models`、`memories`、`mcp` 以及实时偏好读取器（自动压缩阈值、后台压缩/标题模型、Agent 与工作区策略）。构造完成后立即执行 `sessionHost.sessions.recoverInterruptedRuns()`，结算上次崩溃中断的运行记录（详见[存储与持久化](storage-and-durability.zh-CN.md)）。
8. 初始化 [`MainWindow`](../../src/main/desktop/main-window.ts)（使用 `appearancePreferences.getWindowBackgroundColor()` 避免启动闪烁）与 [`SystemTray`](../../src/main/desktop/tray.ts)，再由 `startApp()` 调用 [`registerIpc`](../../src/main/ipc/register.ts) 并绑定 `app.on('activate')` 与 `second-instance` 聚焦回调。

启动失败时，应用显示原生提示框并退出。遇到未知 SQLite 迁移时，应使用兼容版本或独立的数据目录。应用会保留原有数据。安装检查直接加载 SQLite 和 Windows ConPTY 随包分发的原生模块。

### 有序退出与窗口关闭

[`registerAppQuitHandler`](../../src/main/desktop/lifecycle.ts) 仅拦截一次 Electron 的 `before-quit` 事件；当启用 `preferences.get().desktop.confirmQuit` 时先弹出原生确认框，随后执行确定性的排空与关闭链再恢复 `app.quit()`：

1. 等待 `startup` 完成，避免半初始化状态与资源释放竞态。
2. 调用 `tray.beginQuit()`（禁止托盘隐藏拦截）与 `sessionHost.agent.beginShutdown()`（关闭新轮次准入并停止进行中的压缩）。
3. 并发启动 `mcp.close()` 与 `mainWindow.prepareToQuit()`，后者向渲染进程发起有界草稿刷新请求（`Providers_FlushDraft` -> `Providers_DraftFlushed`，超时上限 `DRAFT_FLUSH_TIMEOUT_MS = 1_000` ms）并登记窗口 ID 以放行后续原生关闭。
4. 在嵌套 `finally` 链中依次等待 `sessionHost.agent.drain()`（中止轮次并等待在途结算完成）与 `mcp.close()`，再按固定顺序释放资源：
   `sessionHost.agent.dispose()` -> `models.close()`（`providers.db`）-> `memories.close()`（`memory.db`）-> `catalogDatabase.close()`（`catalog.db`）-> `sessionDatabase.close()`（`sessions.db`）-> `tray.dispose()`。

窗口关闭（[`registerWindowClosingHandlers`](../../src/main/desktop/lifecycle.ts)）在开启 `closeToTray` 且 `tray.shouldKeepWindowOpen()` 为真时仅隐藏窗口，保持后台会话继续运行；否则先完成 Provider 草稿刷新再关闭窗口。退出保障具备明确边界：

- 超时后晚到的执行回调不能写入已关闭的存储。
- Provider 草稿刷新的确认仅表示本次保存尝试已结束（包含保存失败），并不承诺落盘持久性。
- 操作系统强制终止（`SIGKILL`、断电等）可绕过优雅退出流程。

### 类型化 IPC 边界与发送方清理

所有跨进程操作统一声明在 [`src/shared/IpcChannel.ts`](../../src/shared/IpcChannel.ts)（`ipcManifest`）与 [`src/shared/ipc/contracts.ts`](../../src/shared/ipc/contracts.ts)（`DesktopApi`、`invokeContracts`、`eventContracts`）。

- **预加载桥接层**：[`createDesktopApi`](../../src/preload/desktop-api.ts)（由 [`src/preload/index.ts`](../../src/preload/index.ts) 暴露为 `window.api`）直接从纯 JS `ipcManifest` 派生所有调用方法、事件订阅与确认回执处理器，规范化 `platform`（`darwin` | `win32` | `linux`），不加载 Zod，也不暴露通用 Electron 传输桥。
- **主进程统一校验模板**：[`registerInvokeChannels`](../../src/main/ipc/define-channel.ts) 将每个 `InvokeChannel` 包裹在同一套信任与校验模板中：`getCallingWindow` 先验证 `event.senderFrame === event.sender.mainFrame` 且 `mainWindow.isTrustedRendererUrl(url)`，再由 Zod 解析输入并对返回值执行输出校验。[`sendIpcEvent`](../../src/main/ipc/define-channel.ts) 在发送推送事件前检查 `!sender.isDestroyed()` 并校验载荷，非法载荷直接丢弃而非抛入原生监听器。
- **原子 JSON 持久化**：桌面配置文档（`settings.json`、`preferences.json`、`network.json`、`workspace-projects.json`）使用 [`JsonDocument`](../../src/main/data/atomic-json.ts)，按 Promise 队列基于最新已提交快照串行化变更，并通过 POSIX `0o600` 权限的同级临时文件加 `rename()` 替换。写入失败不会污染已提交状态；原子替换属于内部实现细节，不承诺断电级持久性。
- **发送方存活监测与窗口级审批**：[`RendererSenderGate`](../../src/main/ipc/renderer-sender-gate.ts) 对每个渲染发送方仅绑定一次 `'render-process-gone'`、主框架跨文档 `'did-start-navigation'` 与 `'destroyed'` 监听，在崩溃、导航或销毁时中止该窗口的全部活跃轮次（`abortAllTurns`）并取消其压缩任务（`cancelCompaction`），同时在发送流事件前检查框架存活。[`ToolApprovals`](../../src/main/ai/session/approvals.ts) 将每条待审批请求绑定到发起窗口的 `ownerId`，发送失败时默认失败关闭（fail-closed），并拒绝非归属窗口的响应。发送方、审批与轮次结算的联合状态机由 [`ApprovalSenderLifecycle.tla`](../../src/main/ai/session/models/ApprovalSenderLifecycle.tla) 形式化验证。

## 模型与 Provider 库

Provider 配置与模型目录横跨主进程 SQLite 持久化与渲染进程的对账自动保存队列。协议适配器、请求协商与流归一化细节见 [Provider 协议](provider-protocols.zh-CN.md)。

### `ProviderDatabase` 与主进程解析

- **`ProviderDatabase`**（[`src/main/data/providers/database.ts`](../../src/main/data/providers/database.ts)）：通过 `SqliteDatabase` 与 Drizzle ORM 管理 `providers.db`，包含 `providers`、`provider_models`、`provider_library_state` 三张表以及 5 个有序迁移（[`migrations.ts`](../../src/main/data/providers/migrations.ts) 中的 `0001_initial_provider_library` 至 `0005_model_parameters`）。初始化时写入内置 `ollama` 行与单例 `provider_library_state`（`id = 1`），并清理遗留的 `providers.json`。
- **库查询与更新**（[`src/main/ai/models/provider-library.ts`](../../src/main/ai/models/provider-library.ts)）：`findEnabledModel` 在单次联表查询中解析指定 `modelEntryId` 或全局 `selectedModelId`，同时要求模型与所属 Provider 均已启用。`replaceLibrary` 在事务内原子替换记录，并在条目被移除时自动清理失效的 `selectedProviderId` / `selectedModelId`。`syncProviderModels` 在事务内对账远端发现的模型列表（若当前选中模型消失则清空 `selectedModelId`）；`addProviderModel` 将手动添加的模型插入未启用列表头部。
- **`Models`**（[`src/main/ai/models/models.ts`](../../src/main/ai/models/models.ts)）：
  - `resolveForSession(storedProfile)` 仅在 `storedProfile === null` 时回退到全局选择；若会话已存 profile 但对应模型或 Provider 缺失/禁用，则抛出 `ModelSelectionError`，绝不静默切换。
  - `resolveBackgroundModel(entryId)` 解析压缩与标题生成所用的后台模型，不影响会话状态。
  - `resolveForProfile(profile)` 在重试恢复时核验原始执行配置，强制匹配 `modelEntryId`、`providerId`、`modelId` 以及去除 `apiKey` 后的配置 SHA-256 `configurationDigest`（`toProfile`）。端点或模型配置发生变更时阻止恢复，直至还原配置。
  - `testModel` 通过消费完整 Provider 响应流验证端到端连通性。
- **`ProviderCache`**（[`src/main/ai/models/provider-cache.ts`](../../src/main/ai/models/provider-cache.ts)）：维护容量为 `MAX_CACHED_PROVIDERS = 32` 的 LRU 缓存，键为完整 `ChatProviderConfiguration`（包含 `apiKey` 与请求头）经 [`canonicalJson`](../../src/main/data/canonical-json.ts) 序列化后的 SHA-256 摘要。因此轮换凭据会创建全新适配器实例，同时不破坏已保存重试 profile 的合法性。

### 渲染端 `ProviderLibraryProvider` 保存队列与对账

[`ProviderLibraryProvider`](../../src/renderer/components/providers/provider-library.tsx) 与 [`useAutosaveQueue`](../../src/renderer/components/providers/use-autosave-queue.ts) 拥有渲染端有效 Provider 草稿状态：

- **单一串行自动保存队列**：字段编辑同步更新 `libraryRef` 并调度 150 ms 防抖的整库保存（`saveQueue`）。每次编辑推进单调修订号，仅当修订号仍为最新时才回写主进程规范化后的选中项，防止旧保存覆盖新编辑。
- **草稿保留与提交排空**：未填写完整的表单文本仅停留在组件局部状态，绝不覆盖有效持久化配置。`commitProviderDrafts()`（同时绑定到退出/关闭时的 `window.api.windowControls.onProviderDraftFlush`）会排空在途保存期间产生的新编辑。保存失败会保持 `hasUnsaved` 为脏并保留草稿供重试，同时展示 `saveError`。
- **结构操作串行化与远端目录对账**：目录与选型变更（`addCustomProvider`、`removeCustomProvider`、`toggleModel`、`updateModel`、`selectModel`、`addModel`、`syncModels`）在等待草稿提交前先在 `structuralQueue` 占位。远端目录变更（`addModel`、`syncModels`）标记 `hasUnreconciledModels`，并通过 `getLibrary()` 对账权威的 `models` 与 `selectedModelId`，同时保留并发进行的本地 Provider 字段编辑。若对账读取失败，后续整库保存会被阻塞，直到后续提交成功重试读取。`selectModel` 与 `updateModel` 会立即刷新保存，确保快速发送消息时主进程立即看到最新选择。

## 工作区与项目目录

[`Workspaces`](../../src/main/ai/workspace/workspaces.ts) 负责已注册项目目录管理，并代理渲染端技能浏览，绝不允许渲染进程通过 IPC 指定任意文件系统路径。

- **已注册项目**：通过 `JsonDocument` 持久化于 `<userData>/workspace-projects.json`（`version: 1`、`defaultProjectId` 及含 `archivedAt` 的 `projects[]`）。初始化时确保 `<userData>/workspaces/default` 存在并注册为初始默认项目（`id: 'default'`）。`addProject` 通过 `realpath()` 规范路径并校验 `stat.isDirectory()`，对已有根路径取消归档或新增条目。`archiveProject` 禁止归档当前 `defaultProjectId`。所有工作区与技能 IPC 通道均只接受已注册的 `projectId` 并在主进程解析根路径。
- **`CatalogStore` 索引镜像**：[`CatalogDatabase`](../../src/main/data/catalog/database.ts)（`catalog.db`）与 [`CatalogStore`](../../src/main/data/catalog/catalog-store.ts) 维护基于 SQLite MVCC 修订号（`catalog_revisions` 分别追踪 `'skills'` 与 `'mcp'`）与 FTS5 的全文索引镜像（`skill_entries`、`skills_fts`、`mcp_servers`、`mcp_tools`、`mcp_tools_fts`），支持正/负向描述拆分与驼峰/蛇形标识符展开。`Workspaces.skillCatalog(projectId)` 与 `Workspaces.skillSettingsCatalog(projectId)` 均通过 `CatalogStore.syncSkills(projectId, ...)` 同步发现结果。表结构参见[存储与持久化](storage-and-durability.zh-CN.md)，混合检索、信任分级与路径约束规则参见[工具、技能与 MCP](tools-skills-mcp.zh-CN.md)。
- **技能浏览回退与文档读取**：
  - `Chat_GetSkillCatalog`（`Workspaces.skillCatalog`）应用用户 `skillPreferences`，生成输入框 `$` 调用目录。
  - `Skills_List`（`Workspaces.skillSettingsCatalog`）不过滤输入框偏好，使设置页展示全部有效技能（包含不可直接在输入框用 `$` 调用的技能）。[`useSkillsCatalog`](../../src/renderer/components/settings/skills/use-skills-catalog.ts) 跟随当前活动工作区，不可用时依次回退到默认项目或首个可用项目。
  - `Skills_ReadDocument`（`Workspaces.readSkillDocument(projectId, skillId)`）在新的工作区快照内按规范路径约束精确解析 `skillId`，仅返回来源元数据与 Markdown 正文，不授予模型/用户调用权限或任意文件访问权限。

### 编辑技能与浏览文件

- 技能编辑器仅写入项目或用户的 `.agents/skills` 目录。其他来源可编辑副本。表单保留未编辑的 YAML 字段，改名时连同辅助文件移动整个技能目录。删除仅移除 `SKILL.md`，父目录为空时才移除该目录。
- 导入 Markdown 文件时只导入该文档。导入文件夹时，主进程预览 `SKILL.md` 并暂存辅助文件，上限为 16 MiB 和 512 项。导入器跳过 `.git`，拒绝链接和特殊文件，将预览令牌绑定到项目。再次预览会替换之前的快照。
- [文件面板](../../src/renderer/components/chat/workspace-dock/files-tab.tsx)初次显示最多 600 项，最深到第 6 层（根目录的直接子项为第 0 层）。目录树不完整时，搜索和 **Touched** 会把筛选条件交给主进程，继续搜索更深的目录，最多返回 600 个匹配文件。两种视图均跳过忽略目录和符号链接。
- **Plan** 在创建会话后可用。**Changes** 统计成功的编辑与写入，区分创建和覆盖。Windows 使用 `node-pty` 连接 PowerShell 与 ConPTY，并把视口尺寸同步到控制台。
- 未指定项目的只读定时任务在执行时使用默认工作区。若已有任务在运行，**Run now** 会提示此次执行已跳过。

### 会话管理

分支按钮打开 [Session controls](../../src/renderer/components/chat/conversation/session-controls.tsx)。主进程会先核对当前会话与分支，再执行[操作](../../src/shared/ipc/schemas/session-actions.ts)。

- **Branches** 从当前会话末尾分叉，继承分叉点之前的历史、有效约束和任务图。切换时清理运行时缓存并重新加载消息。各分支共享工作区文件和模型设置。切换前需清空待发消息并核对未知工具结果。
- **Plan** 支持添加、替换和撤销约束，或撤销已记录的折叠。后续轮次读取更新后的分支状态。
- **Goals** 每次由用户手动启动一轮只读研究。验收仅检查最终报告中是否出现指定文字。重启恢复不会自动发起模型请求。
- **Permissions** 展示整个会话最近 100 条授权决策、来源和脱敏理由，支持核对工具结果。待审批请求及参数会写入持久化审批记录。关闭中断提醒会取消该审批，重试时需要重新授权。

**Settings → Permissions → Model approvals** 默认关闭。开启后，只有符合条件的操作会进入两阶段审批分类器。分类器可以读取当前分支与分叉点之前的用户意图、最近 24 条可见工具决策、工作区和操作信息。无法定位到运行记录的历史意图留在原分支。定时任务与研究目标不使用自动审批。Runs 单独展示分类器的模型用量。

Agents 允许在默认工具访问模式下按需开启 QuickJS 程序与按角色委派。研究工作线程支持单独选模、共享令牌预算和失败上限。MCP 默认设置控制市场能否查询在线目录。

## 渲染端聊天与输入框

### 聊天状态边界与传输层

产品 UI 只能通过 [`@renderer/hooks/chat`](../../src/renderer/hooks/chat/index.ts) 访问聊天状态。[`architecture/process-imports`](../../scripts/lint/architecture.mjs) 规则将 `@ai-sdk/react` 导入严格限制在 `src/renderer/hooks/chat/` 与 `src/renderer/services/ai-transport/*.test.ts`。

| 归属模块 | 路径 | 职责 |
| --- | --- | --- |
| `useChatWorkspaceState` | [`use-chat-workspace.ts`](../../src/renderer/hooks/chat/use-chat-workspace.ts) | 组合会话列表、当前活动会话、回复控制、压缩状态、标题广播以及可等待的 `renameConversation` / `deleteConversation`（失败时保留重命名草稿或恢复列表行并给出重试提示）。 |
| `useChatSessions` | [`use-chat-sessions.ts`](../../src/renderer/hooks/chat/use-chat-sessions.ts) | 拥有按会话索引的可变 `ChatSession` 实例（SDK `Chat`、`ElectronChatTransport`、`FollowUpQueue`、`TurnSteering`、`PendingApprovalStore`、恢复状态与上下文估算），对外仅暴露去除了 SDK 对象的 `ChatSessionView`。 |
| `ElectronChatTransport` | [`electron-chat-transport.ts`](../../src/renderer/services/ai-transport/electron-chat-transport.ts) | 将 AI SDK `ChatTransport` 桥接到 `window.api.chat`，以 16 ms / 4 KiB 批量聚合文本增量，分发状态/审批/纠偏/上下文测量回调，并维护持久化取消门闩（`awaitCancellation`、`retryCancellation`）；发送与删除必须等待主进程确认取消落盘，而不受 SDK 提前就绪状态放行。 |
| `useChatActivity` | [`use-chat-activity.ts`](../../src/renderer/hooks/chat/use-chat-activity.ts) | 按会话追踪回复（`respondingConversationIds`）与压缩（`compactingConversationIds`、`ChatCompactionState`）状态，确保切换会话时后台回复持续推进。 |
| `useConversationTranscript` 与 `usePendingApprovals` | [`conversation-transcript.ts`](../../src/renderer/hooks/chat/conversation-transcript.ts), [`pending-approvals.ts`](../../src/renderer/hooks/chat/pending-approvals.ts) | 接收由 `WeakMap` 支持的不透明句柄 `ConversationTranscriptSource`。`useConversationTranscript` 负责节流读取消息与 `toUiMessages` 还原（完整保留 `data-skill-invocation`、`data-document`、`data-steering` 与 `tool-trace`）；`usePendingApprovals` 独立订阅会话级 FIFO 审批队列，无需扫描消息数组。 |

### 活动会话切换与首次发送后台隔离

[`useActiveSession`](../../src/renderer/hooks/chat/use-active-session.ts) 通过单调修订号管理导航归属：

- 仅最新一次导航意图会生效，防止慢速加载覆盖用户新切换的目标。
- 在侧栏选择已注册项目会打开绑定该项目工作区的新建聊天视图，同时保留共享的 `'new-chat'` 输入草稿；侧栏展开/折叠控件仅切换历史记录可见性。
- 选择已保存会话会恢复该会话及其绑定的工作区。请求配置（`modelEntryId`、`thinkingEffort`、`permissionMode`）由发送会话提供；能力刷新（`refreshCapabilities`）与选择规范化归属于活动会话（包含在输入框切换模型时）。
- 首次发送创建会话前会先捕获草稿的项目与请求配置；若用户在会话创建完成前导航到其他会话或新建聊天，已接受的首次回复会在后台继续执行（`queueFirstMessage`），不会强行切回新创建的会话。
- 如果明确选择的项目已不可用，发送前需重新选择工作区。尚未绑定模型的会话在首步获接纳后记录使用的模型，随后更改全局模型不影响这个会话。
- 定时任务完成后，其聊天会出现在侧栏。用户可通过通知主动打开结果。加载已保存的会话时也会补齐侧栏缺失的条目。

### 输入框草稿

草稿状态封装在 [`src/renderer/components/chat/composer/draft/`](../../src/renderer/components/chat/composer/draft/composer-drafts.ts)，菜单、焦点与视觉渲染留在输入框组件：

- **内存草稿隔离**：草稿在当前应用运行期存于渲染进程内存，按会话和分支隔离。新建聊天共享 `'new-chat'` 草稿。
- **接纳失败**：`admissionRejected` 表示主进程没有创建持久化轮次。输入框会恢复文本、粘贴标记和附件。如果已有新输入，用户可通过 **Switch drafts** 切换两份草稿。接纳后失败的请求保留在聊天记录中。
- **发送前捕获**：`submitDraft` 在任何异步步骤前捕获草稿键、内容标识（`text`、`documents`、`pasteTokens`）及发送回调。发送被接受后仅清空匹配的内容快照（`acceptDraft`）；发送失败保留草稿并记录 `sendError`。
- **粘贴标签与原生撤销/重做**：[`createComposerDraftEditor`](../../src/renderer/components/chat/composer/draft/composer-draft-editor.ts) 先写入 `ComposerPasteToken` 元数据再触发原生文本区编辑，若原生编辑被拒绝则立即回滚元数据。文本观测（`observe`）在编辑过程中对账可见标签，但不接管浏览器原生撤销/重做栈。发送与复制会展开捕获的长文本载荷（包含技能参数及其长度校验）。受损标签保留原始载荷并在修复或删除前阻止发送；无原始载荷的孤立标签无法发送。
- **统一词法投影**：[`projectComposerDraft`](../../src/renderer/components/chat/composer/draft/composer-draft-model.ts) 输出单一有序、无重叠的 token 投影（`command`、`skill`、`paste`），确保内置命令（`/compact`、`/context`）在识别、补全与提交间身份一致。

### 显示拼装与共享工具展示

审批卡会逐项显示拟议修改和替换范围。会话规则标签超过显示限制时，系统会略去这条建议，并保留单次审批选项。用户可在选择 **Deny** 时附上理由。

工具操作中断后，**Review tool outcome** 会逐一展示结果未知的调用及经过脱敏和长度限制的请求参数。用户自行核实结果，选择执行状态并填写依据。确认时会核实待处理调用的身份并更新[工具台账](storage-and-durability.zh-CN.md)。重试仍需用户单独发起。

[`TurnDisplayAssembler`](../../packages/coding-agent/src/presentation/display.ts) 过滤实时 `UIMessageChunk` 流，在实时增量、持久化助手消息与中断恢复 `restore()` 路径上统一执行 `DEFAULT_MAX_ASSISTANT_TEXT_CHARS`（256 KiB）上限，并在完成或取消前保持推理、正文、工具观测与 `data-steering` 标记的严格相对顺序。显示截断绝不改变 Provider 重放内容。共享工具展示模块（[`tool-trace-presentation.ts`](../../packages/coding-agent/src/presentation/tool-trace-presentation.ts)，单条展示上限 `TOOL_TRACE_PRESENTATION_MAX_BYTES = 64 KiB`）负责环境无关摘要事实；渲染端负责图标以及运行中/已完成/折叠展开投影。

### 8 桶 `/context` 上下文视图（`ContextReport`）

主进程在每个被准入的逻辑模型步骤上报一次请求级 `ContextMeasurement`（`policyId: 'unicode-heuristic-v1'`，[`context-measurement.ts`](../../packages/coding-agent/src/contracts/context-measurement.ts)），渲染进程按会话保留最新测量结果。[`ContextReport`](../../src/renderer/components/chat/conversation/context-report.tsx) 内联渲染 `/context` 命令，完整展示 **8 个**不含正文内容的 `ContextTokenBreakdown` 分桶：

1. `systemAndTools`（可通过 `toolDefinitions` 展开查看各工具 token 估算）
2. `workspaceGuidance`
3. `skillsAndMcpCatalog`
4. `recalledMemory`
5. `compactionCheckpoint`
6. `conversationText`
7. `toolObservations`
8. `reasoning`

除分桶比例条与明细外，`ContextReport` 还展示输出预留空间（`contextWindow - budget`）、可用输入余量、可选 `cacheHitRate`、`shortenedToolResults`、`archivedToolInputs`、`schemaTruncated` 以及 `guidanceDiagnostics`（当 `AGENTS.md` 超过 32 KiB 建议阈值时给出警告）。首次测量到达前会查询 `window.api.sessions.diagnostics` 展示历史轮次与检查点数量。Provider 线协议封装、隐藏推理状态与服务端实际容量均不在此近似估算范围内。

### 单一来源 `ThemeState`

[`AppearancePreferences`](../../src/main/desktop/appearance-preferences.ts) 通过 `JsonDocument<ThemePreferences>` 管理 `<userData>/preferences.json`，同步 Electron `nativeTheme.themeSource`，计算完整 `ThemeState`（`appearance`、`activeThemePreset`、`shikiThemes` 及偏好项），在窗口创建时提供 `getWindowBackgroundColor()`，并在用户修改或系统主题变更时向所有存活窗口广播 `Appearance_ThemeChanged`。

渲染端 [`AppearanceProvider`](../../src/renderer/components/appearance-provider.tsx) 在 `getThemeState()` 完成前即订阅 `window.api.appearance.onThemeChange`，并通过单调 `revision` 引用保护初始化与保存提交，确保陈旧响应绝不覆盖更新的推送通知；所有主题属性（`data-appearance`、`data-theme-preset`、`.dark`、`colorScheme`）在绘制前通过 `useLayoutEffect` 写入根节点（详见[样式规范](../styling.md)）。

## 跟进队列、实时纠偏与运行诊断

### 待发跟进队列

待发跟进消息归属于桌面会话，持久化在 SQLite `session_follow_ups` 表（[`src/main/ai/session/follow-ups.ts`](../../src/main/ai/session/follow-ups.ts)，Schema 见 [`src/shared/ipc/schemas/follow-ups.ts`](../../src/shared/ipc/schemas/follow-ups.ts)）：

- **容量与标识**：每个会话最多保存 `FOLLOW_UP_LIMIT = 10` 条纯文本跟进，每条上限 `FOLLOW_UP_TEXT_LIMIT = 65,536` 个 UTF-16 码元。条目的轮次请求 ID 确定性地派生为 `follow-up:<item.id>`。
- **事务一致性**：`add` 同时检查当前队列与已记录运行（`findRunByRequestId`），确保重试未确认的入队不会重复触发轮次或覆盖后续编辑；`swap` 在单事务内借用临时位置 `0` 交换相邻条目。由于准入阶段会异步准备模型与上下文，`consume` 在准入事务内再次核对队首 ID 与精确文本（`checkHead`）后才删除队首并写入用户轮次；重放失败会整体回滚，准入前错误则保留队首。
- **派发与渲染策略**：排队消息不进入模型历史，派发时采用会话当前的模型、推理与权限选择。[`FollowUpQueue`](../../src/renderer/hooks/chat/follow-up-queue.ts) 中只有活跃的渲染端会话可在回复成功后推进队列；编辑条目时暂停派发；取消、失败或重新打开已保存会话都会将队列置于暂停状态直至用户恢复；排队/停止控件与工具审批彼此独立。
- **形式化模型**：[`FollowUpQueue.tla`](../../packages/coding-agent/models/FollowUpQueue.tla) 验证队列顺序、编辑/删除/交换安全性、幂等入队以及核对并消费的原子性。

### 实时轮次纠偏

纠偏将纯文本修正绑定到发起窗口、会话与当前活跃的 `requestId`（[`src/main/ai/session/journal/steering.ts`](../../src/main/ai/session/journal/steering.ts)，契约见 [`packages/coding-agent/src/contracts/session.ts`](../../packages/coding-agent/src/contracts/session.ts)）：

- **上限与幂等**：单次尝试最多接收 `MAX_STEERING_UPDATES = 32` 条纠偏，每条裁剪后上限 `MAX_STEERING_LENGTH = 8,192` 个 UTF-16 码元。客户端生成的 `id` 对重复提交幂等去重，并拒绝同 ID 下的冲突文本。
- **日志化批量应用**：宿主先持久化接收回执（`steering_received` 节点与带完整性摘要的 `turn_steering` 行，`status = 'pending'`）。在途工具批次结算后（或在纯文本结束时仍有待处理纠偏从而触发新模型步骤），宿主按到达顺序（`received_seq`）将待处理纠偏编入下一次请求、校验输入预算，并在发往 Provider 前原子提交该批次的 `steering_applied`。应用成功仅表示已纳入待发请求（Provider 仍可能失败或忽略该指令）。尝试结束或中止时，未使用的纠偏转为 `'expired'`，绝不进入模型历史或后续跟进队列。
- **显示标记与渲染端对账**：`TurnDisplayAssembler` 在每条已应用纠偏处插入 `data-steering` 标记以区分连续的助手文本回复；中断的尝试可直接从日志恢复回执而无需完整助手消息。[`TurnSteering`](../../src/renderer/hooks/chat/turn-steering.ts) 保持回执状态单调收敛至终态（`pending` -> `applied` | `expired`），丢失确认后先查询 `window.api.chat.listSteering` 对账再决定是否重试（仅清空匹配的草稿），并在主进程确认取消后对账待定回执。
- **形式化模型**：[`SteeringQueue.tla`](../../packages/coding-agent/models/SteeringQueue.tla) 验证按序批处理、重复幂等、冲突拒绝及尝试级过期语义。

### 运行历史与用量诊断

诊断接口在规范化 SQLite 会话表上提供不含正文内容的只读观测视图：

- **单会话运行诊断**（[`src/main/ai/session/diagnostics.ts`](../../src/main/ai/session/diagnostics.ts)，[`src/shared/ipc/schemas/diagnostics.ts`](../../src/shared/ipc/schemas/diagnostics.ts)）：打开或刷新时通过 `window.api.sessions.diagnostics` 拉取。`getSessionDiagnostics` 通过单条规范化 SQLite CTE 查询聚合 `runs`、`turns`、`model_steps`、`tool_ledger`、`turn_steering`、`context_checkpoints` 与 `compaction_notices`，不扫描原始 JSON 事件载荷，也不做字节截断采样——所有近期尝试均报告 `sampled: false`。聚合总数覆盖全部已记录尝试；`recent` 按 `turnOrdinal DESC, attempt DESC` 返回最近最多 `RECENT_RUN_LIMIT = 10` 次尝试。缺失耗时（含中断运行）与不可用 token 计数保持 `null`；`permissionDenials` 统计已结算且 `is_error = 1 AND is_permission_denied = 1` 的 `tool_ledger` 行；`repeatedFailures` 计算为 `max(0, toolFailures - distinctFailedTools)`。任何提示词、工具参数或工具输出都不会经过该诊断通道。
- **Prompt 缓存诊断**：`getSessionCacheDiagnostics` 复用同一条规范化 CTE 查询，精确汇总 `cachedInputTokens`、`cacheWriteTokens`、`inputTokens`、`outputTokens` 及步骤覆盖率（`tokenSteps`、`cachedSteps`、`cacheWriteSteps`），同时不放宽 `SessionDiagnosticsSchema` 的严格 IPC 契约。
- **工作区用量报表**（[`src/main/ai/session/usage.ts`](../../src/main/ai/session/usage.ts)，经 [`SystemSettings`](../../src/main/ipc/system-settings.ts) 的 `usage` 与 `export-usage` 操作提供）：`readUsage(database, period)` 使用物化 CTE `scoped_runs` 在同一组规范化表上按 `(model, workspace)` 聚合指定 `UsagePeriod` 内的运行、失败、工具调用、检查点、步骤及 token/缓存精确总量。
