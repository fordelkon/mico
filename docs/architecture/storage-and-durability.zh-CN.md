# 存储与持久化架构

[English](storage-and-durability.md) · [架构总览](README.zh-CN.md) · [恢复流程图](../diagrams/mico-durability-recovery.zh-CN.html) · [ADR-002](../adr/002-durable-journal-replay.zh-CN.md) · [ADR-007](../adr/007-sqlite-mvcc-cas-storage.zh-CN.md)

桌面端将应用数据存放在 Electron 的 `userData` 目录。[启动过程](../../src/main/main.ts)创建[路径表](../../src/main/desktop/paths.ts)，在注册 IPC 前初始化服务。需要隔离运行时，可将 `MICO_USER_DATA_DIR` 指向独立目录。遇到未知迁移时，请保留数据目录并使用兼容版本打开。

**该查哪条记录？** 先定位回合。重试沿用回合 ID 并创建新的执行 ID。核查一次操作时，在[工具日志](../../src/main/ai/session/journal/tool-journal.ts)中匹配执行 ID、步骤序号与工具调用 ID。判断能否重试时，[恢复逻辑](../../src/main/ai/session/lifecycle/runs.ts)会检查整个回合中尚未核实的开始记录。仅凭聊天预览无法回答这两个问题。

## 共享 SQLite 引擎

四个存储均通过 [`SqliteDatabase`](../../src/main/data/sqlite-database.ts) 调用 `better-sqlite3`，均支持 `:memory:` 隔离测试。在 POSIX 上，数据库及已存在的 `-wal` 和 `-shm` 文件均设置为仅所有者可读写（`0600`）。Windows 跳过此步骤。

- WAL 配合 `synchronous = NORMAL` 允许读写并行。已提交的更改能经受应用崩溃，断电仍可能回滚最近提交。
- 公共封装启用外键，设置 `busy_timeout = 5000`，禁用内存映射，对新建数据库配置 `auto_vacuum = INCREMENTAL`，按连接缓存预编译语句，并使用内存临时表；默认页缓存目标为 16 MiB（`sessions.db` 为 `64 MiB`）。业务事务助手使用 `BEGIN IMMEDIATE`。
- 各库独立登记迁移。启动时检查每个已登记 ID，对缺失的迁移逐项执行，每项的 SQL、可选回填与登记处于同一事务中。未知 ID 或迁移错误会关闭连接并中止初始化。

## 四个 SQLite 数据库

[![一条记录属于哪个桌面数据库？](../diagrams/mico-system-context.zh-CN.svg)](../diagrams/mico-system-context.zh-CN.html)

| `userData` 下的文件 | 所有者与结构 | 存储内容 |
| --- | --- | --- |
| `sessions.db` | [SessionDatabase](../../src/main/data/sessions/database.ts) · [SQL](../../src/main/data/sessions/migrations.ts) | 会话日志、租约、审批、任务图、目标、上下文投影、用量及工具产物。 |
| `memory/memory.db` | [MemoryDatabase](../../src/main/data/memory/database.ts) · [SQL](../../src/main/data/memory/migrations.ts) | [双时态记忆](context-and-memory.zh-CN.md#双时态-mvcc-记忆)、证据、删除标记、召回设置与 FTS5。 |
| `catalog.db` | [CatalogDatabase](../../src/main/data/catalog/database.ts) · [SQL](../../src/main/data/catalog/migrations.ts) | [技能元数据](../../src/main/data/catalog/skills-index.ts)、[MCP 定义](../../src/main/data/catalog/mcp-index.ts)、修订号与检索索引。已审核的服务器配置保存在 `mcp-servers.json`。 |
| `providers.db` | [ProviderDatabase](../../src/main/data/providers/database.ts) · [SQL](../../src/main/data/providers/migrations.ts) | [供应商库](../../src/main/ai/models/provider-library.ts)、模型参数与选择。启动时按需补入未启用的 Ollama 条目和单例状态，并清理磁盘上的旧 `providers.json`。 |

## CAS Blob 存储与产物句柄

日志使用两种标识。Blob 摘要定位 `blobs` 中的字节，产物句柄用于在会话中找回文本。两者的编码不同。

- [`CasBlobStore`](../../src/main/data/sessions/cas-blobs.ts) 对 UTF-8 文本计算 SHA-256，JSON 先经[规范化序列化](../../src/main/data/canonical-json.ts)。重复摘要增加引用计数。超过 2 KiB 的内容仅在 `Z_BEST_SPEED` gzip 节省空间时压缩，已校验的不可变文本缓存在 32 MiB 内存 LRU 中。[日志读取](../../src/main/ai/session/persistence/integrity.ts)会校验解压后的内容摘要。
- 删除和更新触发器释放引用。多次引用及插入冲突还需显式增减计数。[删除会话](../../src/main/ai/session/lifecycle/session-crud.ts)会清理无引用的 Blob。新增引用列时应一并核对迁移触发器和删除路径。
- [`ArtifactHandleStore`](../../src/main/data/sessions/artifact-handle-store.ts) 取 UTF-16LE 文本 SHA-256 的前 24 位十六进制字符作为句柄，记录有界预览，并将约 4 KiB 的[按行分块](../../src/main/data/sessions/artifact-chunker.ts)写入 FTS5。[`ReadToolResult`](../../packages/coding-agent/src/tools/context/read-tool-result.ts) 支持分页、行切片、正则筛选和关键词搜索。
- 迁移 `0005_artifact_run_links` 为每个去重句柄记录全部来源运行。读取、预览、检索与固定仅覆盖[当前分支及各级祖先分叉前的记录](../../src/main/data/sessions/branch-history.ts)。迁移通过 `tool_ledger.result_handle` 和 `artifact_handles.run_id` 恢复来源，无法确认来源的旧产物仅在 `main` 上可见。结算前写入的新产物关联当前运行，无活动运行时仅在写入它的分支上可见。

## MVCC 事务与会话租约

[`beginTx` 与 `currentTx`](../../src/main/data/sessions/mvcc.ts) 在 `sessions.db` 中分配和读取单调递增的 `mvcc_tx.tx_id` 水位线。[`SessionLeaseManager`](../../src/main/data/sessions/mvcc.ts) 用它作为代际编号。租约过期后可由更高代际接管。续期检查持有者与代际，释放时可校验代际，避免旧持有者释放新租约。

| 租约类型 | 默认 TTL | 获取位置 | 隔离（Fencing）语义 |
| --- | --- | --- | --- |
| `run` | `24 * 60 * 60_000`（24 小时） | [`SessionRuns`](../../src/main/ai/session/lifecycle/runs.ts) 的 `start` / `retry` | 配合唯一部分索引 `runs_one_running_per_session`；`runs.lease_epoch` 记录代际，`finish()` 按 `leaseEpoch` 隔离释放。 |
| `compaction` | `5 * 60_000`（5 分钟） | [`CompactionRepo`](../../src/main/ai/session/lifecycle/compaction.ts) 的 `beginCompaction()` | 本地记录于 `compactionLeaseEpochs`，支持 `renewCompactionLease()` 续约，在 `acceptContextCheckpoint()` 内通过 `assertFencing()` 校验，并在 `endCompaction()` 中带代际释放。 |
| `delete` | `30_000`（30 秒） | [`SessionCrudRepo`](../../src/main/ai/session/lifecycle/session-crud.ts) 的 `deleteSession()` | 在确认会话空闲且无活动压缩租约后于删除事务内获取，随会话行级联删除。 |

## 会话日志与工具账本

`sessions.db` 的迁移从 [`0001_mvcc_session_store`](../../src/main/data/sessions/migrations.ts) 开始。迁移记录按完整 ID 识别每项变更。`0005_artifact_run_links` 和 `0005_auto_classification_permission` 共用数字前缀，彼此独立。已应用其中一项的数据库只补上缺失的一项，随后执行 `0006_retained_intent_origins`。重新打开数据库会跳过已应用的迁移。遇到未知 ID（包括旧版 `runtime_events` 架构的 `0001_runtime_log`）时，启动仍会中止。

权限迁移保存用户意图，记录授权决定的来源和理由，并在辅助模型用量中纳入分类器步骤。`0006_retained_intent_origins` 为每条意图增加分支 ID 和可选的运行 ID。旧记录保留原文与哈希值，归属 `main`，运行 ID 留空。带运行 ID 的意图可沿祖先分支在分叉前的可见历史继承，无运行 ID 的意图仅在所属分支可见。

以下[会话迁移](../../src/main/data/sessions/migrations.ts)将授权、子代理状态及代码模式数据与父运行的工具账本分开存储。

| 迁移 | 持久化契约 |
| --- | --- |
| `0007_governance_modes_and_grants` | 为会话添加 `sandbox_mode` 和 `approval_mode`，为授权决策添加审批模式和授权 ID，并为 `session_taint` 添加敏感等级、回合和解除标记字段。[`approval_grants`](../../src/main/ai/session/governance/approval-grants/store.ts) 保存回合、会话、工作区及全局授权，记录匹配条件、过期时间、使用与撤销。匹配条件可携带规范工作目录或 MCP 模式摘要。 |
| `0008_subagent_runs_and_events` | [`subagent_runs`](../../src/main/ai/session/subagents/store.ts) 将子代理关联到会话、分支与父运行，跟踪预算、历史引用、上下文模式、结果及工作树状态。`subagent_events` 按运行和序号排列更新，`subagent_steering` 记录待处理、已应用及过期的引导消息。 |
| `0009_code_mode_store_and_replay` | [`code_mode_store`](../../src/main/ai/session/code-mode/store.ts) 按会话、分支和键存储 JSON。[存储限制](../../packages/code-mode/src/ports/store.ts)为单值 64 KiB，每个范围最多 64 个键、合计 512 KiB。`code_mode_replay_logs` 将工具调用、代码哈希、轮次与状态关联到 CAS 日志。 |
| `0010_turbo_approval` | 会话和工作者的审批模式增加 `turbo`，历史授权决策保留原有模式。 |
| `0011_subagent_notices` | [后台通知](../../src/main/ai/session/subagents/store.ts)在可直接使用 `SpawnAgent` 或 `WaitAgents` 且没有退出钩子过滤报告时，随新的顶层后台子代理结算持久化。仅向会话、分支、模型配置和策略匹配的父回合投递。在记录模型步骤或成功的直接等待时确认消费。历史运行不回填。 |
| `0012_subagent_parent_wait` | 运行记录与事件支持独立于审批的 `waiting_parent` 状态。重启恢复会结束被中断的等待，已保存的问答仍可查阅。 |
| `0013_subagent_workspace_and_task_nodes` | 将 `subagent_runs.isolation_mode` 扩展为支持 `shared-workspace`，为 `subagent_runs` 新增 `task_node_id`，并为 `working_task_nodes` 新增 `role`、`assigned_run_id` 和 `isolation_mode` 以支持[任务图](../../src/main/ai/session/planning/task-graph.ts)编排。新增列前会检查 `PRAGMA table_info`，保证此前创建的数据库可幂等升级。 |
| `0014_subagent_assignments` | 新增 `subagent_runs.assignment_id`，区分同一运行恢复前后的多次分派。历史记录保留 `NULL`。运行与事件支持 `needs_decision`，非活跃运行中待处理的引导消息会过期。 |
| `0015_subagent_run_identity` | 通过 `subagent_runs.id` 和 `subagent_events.subagent_run_id` 标识同一次运行，移除重复的工作者标识。已保存的历史记录统一转换为第 2 版，明确记录输出格式和 `isolated` 或 `fork` 上下文模式。 |

[子代理循环](../../packages/coding-agent/src/agents/orchestration/execution/runner.ts)仅按本次准备的步骤中包含的引导消息 ID 标记已应用。准备期间新到的消息留给后续步骤处理。消息进入模型请求并不保证模型采纳了指令。结算或重新入队时，未应用的引导消息会过期。

[`SqliteSessionStore`](../../src/main/ai/session/store/sqlite-session-store.ts) 先恢复父运行，再处理子代理。处于 `queued`、`running`、`waiting_approval`、`waiting_parent` 或 `wrapping_up` 的子运行变为 `aborted`。恢复时清空它们的待审批 ID，将待处理的引导消息标为过期，并追加审计记录。已保存的事件仍可查阅。结算为 `needs_decision` 的任务需要显式[恢复](tools-skills-mcp.zh-CN.md#子代理编排)。处于 `waiting_merge` 的任务需单独审查。

### 回合准入与结算

1. [`SessionRuns`](../../src/main/ai/session/lifecycle/runs.ts) 将回合绑定到输入、执行配置与检查点。数据库保证会话内请求 ID 唯一，回合内尝试序号唯一，每个会话至多有一次尝试处于运行状态。 [`beginTurn`](../../src/main/ai/session/lifecycle/turn-coordinator.ts) 在同一事务内消费队首、标记请求并创建执行句柄。失败时一并回滚。重复提交只能查询原回执，不能再次获得执行权。
2. [`SessionEventLog`](../../src/main/ai/session/persistence/event-log.ts) 向分支头追加有序的 `session_nodes`。[写入器](../../src/main/ai/session/persistence/event-log-writers.ts)维护规范化记录。[重放](../../src/main/ai/session/journal/replay.ts)重建模型历史，[会话记录](../../src/main/ai/session/persistence/transcript-codec.ts)单独组装展示数据。
3. [引导消息](../../src/main/ai/session/journal/steering.ts)记录对当前回合的更正，[后续消息](../../src/main/ai/session/journal/follow-ups.ts)排队等待独立回合。[检查点](../../src/main/ai/session/journal/checkpoints.ts)校验覆盖范围与源摘要。回合内提交还需确保会话中没有处于 `accepted`、`started` 或 `unknown_pending_reconcile` 的工具。

带有持久化审批的顶层工具调用在[结算](../../src/main/ai/session/lifecycle/turn-coordinator.ts)时，即使审批已到期，仍记录已知结果和轨迹。审批变为 `expired`，重放后两处授权见证仍为空。若存储写入出错，事务整体回滚，恢复时仍需人工核对已启动但未结算的调用。

### 7 状态工具账本与显式崩溃和解

[![中断后什么情况会阻止重试？](../diagrams/mico-durability-recovery.zh-CN.svg)](../diagrams/mico-durability-recovery.zh-CN.html)

[`SessionToolJournal`](../../src/main/ai/session/journal/tool-journal.ts) 在 `tool_ledger`（`PRIMARY KEY (run_id, step_index, tool_call_id)`）中以 **7 种显式状态** 追踪每次工具调用：

| 状态 | 含义与状态转换 |
| --- | --- |
| `accepted` | 模型步骤已落盘；工具调用参数在派发前已存入 CAS（`args_blob_digest`、`args_sha256`）。 |
| `started` | 在触发外部或工作区副作用前已登记执行开始（`started_seq`、`started_at`）。 |
| `settled` | 工具正常完成或报错；完整输出已持久化到 CAS 与 `ArtifactHandleStore`（`result_blob_digest`、`result_handle`、`is_error`、`error_kind`、`is_permission_denied`、`duration_ms`、`settled_seq`）。 |
| `unknown_pending_reconcile` | 运行在 `started` 后发生失败、取消或崩溃且未完成结算（`markUnsettledAsUnknown`）；在人工核查前阻止自动重试与检查点接收。 |
| `reconciled_completed` | 通过 `reconcileToolExecution()` 显式和解为已完成。 |
| `reconciled_failed` | 通过 `reconcileToolExecution()` 显式和解为已失败。 |
| `reconciled_not_executed` | 通过 `reconcileToolExecution()` 显式和解为未执行。 |

**崩溃恢复时**，启动流程将运行中的尝试标记为中断，将已开始且未结算的调用标记为结果未知，使待处理的引导消息过期，释放运行租约并清理过期租约。[目标恢复](../../src/main/ai/session/goals/recovery.ts)核算中断的子运行，把验证中的目标恢复为活跃状态以便重新验证。[持久化审批](../../src/main/ai/session/governance/durable-approvals/)清理过期请求。

**重试前**，最近一次尝试必须失败或中断，会话必须空闲。`hasUnknown` 通过索引检查整个回合的 `started` 和 `unknown_pending_reconcile`。宿主允许重试前还会校验结算摘要。

**人工核对时**，[工具恢复](../../src/main/ai/session/journal/tool-recovery.ts)逐项展示待确认结果，包含较早的回合。运行、步骤或调用 ID 已变化时，旧确认会被拒绝。[和解逻辑](../../src/main/ai/session/journal/tool-journal-reconcile.ts)更新账本并追加日志节点和审计记录。[工具重放](../../src/main/ai/session/journal/tool-journal-replay.ts)使用已记录的结果、备注或状态文本。确认结果不会触发执行。

## 会话分支、约束与上下文折叠

- [分支](../../src/main/ai/session/lifecycle/branches.ts)从已有节点分叉。显式指定的父分支必须仍指向目标节点。激活和切换分支均要求会话空闲。子分支独立复制活跃的[约束](../../src/main/ai/session/planning/constraints.ts)和包含依赖边的[任务图](../../src/main/ai/session/planning/task-graph.ts)。
- [上下文折叠](../../src/main/ai/session/planning/folds.ts)保存摘要、序列范围和保留的句柄。撤销折叠不会更改历史。
- [逐步投影](../../src/main/ai/session/observability/projections/writer.ts)按运行和步骤写入 `model_step_projections`。[清单](../../src/main/ai/session/observability/projections/manifest.ts)可通过 `projection_blob_refs` 引用 CAS 中的文本和工具定义。快照用于解释模型输入，重放仍读取日志。

## 规范化诊断与用量查询

[会话诊断](../../src/main/ai/session/observability/diagnostics.ts)汇总规范化的步骤、工具、引导与检查点记录。近期运行摘要限制数量，每项均不采样。[用量统计](../../src/main/ai/session/observability/usage.ts)按模型和工作区合并主模型与[辅助模型](../../src/main/ai/session/observability/auxiliary-usage.ts)工作量。辅助步骤计入 Token 用量，不增加主运行次数。

## 辅助 JSON 文档

轻量级桌面配置与凭据使用 [`JsonDocument<T>`](../../src/main/data/atomic-json.ts) 持久化：它在单文档 Promise 队列上基于最新已提交的 `structuredClone` 快照串行化变更，写入同目录临时文件（`${filePath}.${randomUUID()}.tmp`，`flag: 'wx'`），在 POSIX 上显式执行 `chmod`（默认 `0o600`，Windows 忽略），再通过原子 `rename()` 替换目标文件。写入失败会保持内存中已提交快照不变以便重试。原子替换可防止应用崩溃留下半写文件，但不承诺断电级 `fsync` 持久性。

| 文件（`userData/...`） | 归属模块 | 限制与加固 | 存储内容 |
| --- | --- | --- | --- |
| `mcp-servers.json` | [`McpServers`](../../src/main/ai/mcp/servers.ts) | 加载上限 **16 MiB**（`16 * 1024 * 1024`）；`0o600` POSIX 权限；文件损坏或超限时失败关闭且不阻塞工作区启动 | 经审核的 MCP 服务器定义、缓存的工具发现目录、修订号与协商协议模式（同步至 `catalog.db`）。 |
| `workspace-projects.json` | [`Workspaces`](../../src/main/ai/workspace/workspaces.ts) | 默认 `0o600` POSIX 权限；模式 `version: 1` | 已注册项目根目录、默认项目 ID 与归档时间戳。 |
| `settings.json` | [`PreferencesStore`](../../src/main/desktop/settings/preferences.ts) | 默认 `0o600` POSIX 权限；Zod 校验 | 桌面、技能、代理策略与工作区偏好设置。 |
| `preferences.json` | [AppearancePreferences](../../src/main/desktop/settings/appearance.ts) | `0600` | 外观、预设与代码主题。 |
| `network.json` | [SystemSettings](../../src/main/desktop/settings/system-settings.ts) | `0600` | 供应商超时设置。 |
| `secrets.json` | [SecretVault](../../src/main/security/secret-vault.ts) | `0600` | Electron `safeStorage` 密文。 |
| `tasks.json` | [TaskScheduler](../../src/main/desktop/tasks/scheduler.ts) | `0600` | 定时任务与执行状态。 |
