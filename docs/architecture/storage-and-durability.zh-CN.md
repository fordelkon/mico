# 存储与持久化架构

[English](storage-and-durability.md) · [架构总览](README.zh-CN.md)

Mico 桌面端主进程管理 `app.getPath('userData')` 下的全部持久化状态（隔离运行与 E2E 测试可通过 `MICO_USER_DATA_DIR` 重定向）。持久化层拆分为**四个 WAL 模式 SQLite 数据库**（共用同一加固生命周期封装），并辅以具备 POSIX 权限限制的原子 JSON 文档来保存轻量级桌面配置与凭据。

相关架构请参见[分层 Harness](layered-harness.zh-CN.md)、[会话运行时](session-runtime.zh-CN.md)、[上下文与记忆](context-and-memory.zh-CN.md)、[工具、技能与 MCP](tools-skills-mcp.zh-CN.md)、[桌面宿主](desktop-host.zh-CN.md)以及[评估与验证](evaluation-and-verification.zh-CN.md)中的形式化安全不变量。关键架构决策记录于 [ADR-002](../adr/002-durable-journal-replay.md) 与 [ADR-007](../adr/007-sqlite-mvcc-cas-storage.md)。

## 共享 SQLite 引擎

所有 SQLite 数据库均通过 [`SqliteDatabase`](../../src/main/data/sqlite-database.ts) 打开。这个轻量级 `better-sqlite3` 生命周期封装统一施加运行时 pragma、写事务串行化与失败关闭（fail-closed）的迁移校验。

| 机制 | 配置与行为 | 设计依据 |
| --- | --- | --- |
| 预写日志（WAL） | `journal_mode = WAL`、`synchronous = NORMAL` | 并发读不阻塞写；提交可抵御应用崩溃，同时避免每次事务触发全量 `fsync` 停顿（操作系统崩溃或断电可能回滚尾部未刷盘的 WAL 帧，属于本地聊天日志可接受的权衡）。 |
| 引用完整性 | `foreign_keys = ON` | 在规范化表之间强制执行 `ON DELETE CASCADE` / `ON DELETE SET NULL` 约束，并自动触发 Blob 引用计数递减。 |
| 内存与 I/O 加固 | `mmap_size = 0`、`temp_store = MEMORY`、`cache_size = -16384` | 禁用 `mmap` 以避免 macOS WAL/`-shm` 产生 `SIGBUS` 故障，将临时 B 树保留在内存中，并分配 16 MiB 页缓存。 |
| 锁争用等待 | `extraPragmas: ['busy_timeout = 5000']` | 应用于 `sessions.db`、`memory.db` 和 `catalog.db`（`memory.db` 与 `catalog.db` 同时显式声明 `mmap_size = 0`）。 |
| 写事务串行化 | `sqlite.transaction(operation).immediate()`（`BEGIN IMMEDIATE`） | 在事务开始时即获取写锁，确保单调序列号与水位线分配不会因延迟升级写锁而死锁。 |
| 失败关闭迁移 | 各库独立的 `*_schema_migrations` 表 | 在单个原子事务中依次执行待应用迁移（`sql` 及可选的 `afterSql` 回填）。若数据库中出现当前构建不识别的迁移 ID，启动将立即抛错并关闭连接，避免静默分叉。 |
| 确定性序列化 | [`canonicalJson`](../../src/main/data/canonical-json.ts) | 使用 `localeCompare` 递归排序对象键，确保落盘的 SHA-256 载荷摘要与 CAS Blob 键在跨进程间保持稳定。 |

## 四个 SQLite 数据库

[主进程启动流程](../../src/main/main.ts)按依赖顺序在注册 IPC 处理器之前初始化全部四个数据库，并在优雅退出时确定性地关闭它们。除 `providers.db` 外，其余数据库均支持 `':memory:'` 路径哨兵，用于快速隔离的单元测试。

```mermaid
flowchart TD
  Main["主进程装配入口 (src/main/main.ts)"]
  Engine["SqliteDatabase 引擎 (WAL, BEGIN IMMEDIATE, 失败关闭迁移)"]
  JsonDocs["辅助 JsonDocument 文档存储 (0o600 原子重命名)"]

  Main --> Engine
  Main --> JsonDocs

  Engine --> SessionsDB["sessions.db (MVCC, CAS, FTS5)"]
  Engine --> MemoryDB["memory/memory.db (0001_memory_mvcc_bitemporal, 0o600)"]
  Engine --> CatalogDB["catalog.db (0001_catalog_index, 技能与 MCP FTS5)"]
  Engine --> ProvidersDB["providers.db (Drizzle ORM, 0001 至 0005)"]

  SessionsDB --> MVCC["MvccClock (mvcc_tx) 与 SessionLeaseManager (session_leases)"]
  SessionsDB --> Journal["规范化日志 (session_nodes, turns, runs, model_steps, tool_ledger)"]
  SessionsDB --> Branches["分支、约束、上下文折叠与审计链"]
  SessionsDB --> CAS["CasBlobStore (blobs, SHA-256, 超过 2 KiB gzip, ref_count 触发器)"]
  CAS --> Artifacts["ArtifactHandleStore (24 位十六进制句柄, 4 KiB 分块, artifact_chunks_fts)"]
```

| 数据库与文件路径 | 归属模块与迁移 | 表结构清单 | 核心职责与说明 |
| --- | --- | --- | --- |
| **`sessions.db`**（`userData/sessions.db`） | [`SessionDatabase`](../../src/main/data/sessions/database.ts) · [`migrations.ts`](../../src/main/data/sessions/migrations.ts) · `session_schema_migrations` | [规范化表和 FTS5 索引结构](../../src/main/data/sessions/migrations.test.ts) | 回合、运行、工具结果、分支历史、审批决定、用户意图、用量、检查点和工作任务。 |
| **`memory.db`**（`userData/memory/memory.db`） | [`MemoryDatabase`](../../src/main/data/memory/database.ts) · [`migrations.ts`](../../src/main/data/memory/migrations.ts) · `memory_schema_migrations` · `0001_memory_mvcc_bitemporal` | **8 张表**（`memory_meta`、`memory_commits`、`memory_entries`、`memory_versions`、`memory_evidence`、`memory_tombstones`、`memory_relations`、`memory_recall_log`）+ **`memory_fts`**（`unicode61 remove_diacritics 2`） | 双时态 MVCC 持久化记忆库，对 `memory.db`、`-wal` 和 `-shm` 施加 POSIX `0o600` 权限加固。召回评分、污点控制与证据漂移详见[上下文与记忆](context-and-memory.zh-CN.md)。 |
| **`catalog.db`**（`userData/catalog.db`） | [`CatalogDatabase`](../../src/main/data/catalog/database.ts) · [`CatalogStore`](../../src/main/data/catalog/catalog-store.ts) · [`migrations.ts`](../../src/main/data/catalog/migrations.ts) · `catalog_schema_migrations` · `0001_catalog_index` | **4 张表**（`catalog_revisions`、`skill_entries`、`mcp_servers`、`mcp_tools`）+ **2 张 FTS5 虚拟表**（`skills_fts`、`mcp_tools_fts`，`unicode61 remove_diacritics 2`） | 单调递增的 `skills`/`mcp` 修订号、文件系统 stat 缓存（`dev`、`ino`、`mtime_ms`、`size`、`content_hash`）、正负面描述拆列（BM25 仅检索正向列，避免排除项误提权）以及绑定 `(server_id, revision)` 的协商 MCP `protocol_mode`（`modern` \| `legacy`）。发现、信任分级与派发复核详见[工具、技能与 MCP](tools-skills-mcp.zh-CN.md)。 |
| **`providers.db`**（`userData/providers.db`） | [`ProviderDatabase`](../../src/main/data/providers/database.ts) · [`migrations.ts`](../../src/main/data/providers/migrations.ts) · [`schema.ts`](../../src/main/data/providers/schema.ts) · `provider_schema_migrations` · `0001`–`0005` | **3 张表**（`providers`、`provider_models`、`provider_library_state`） | 基于 Drizzle ORM（`drizzle-orm/better-sqlite3`）的服务商与模型配置库。初始化时写入内置 `ollama` 记录及单例 `provider_library_state` 行（`id = 1`），并清理旧版 `providers.json`。 |

## CAS Blob 存储与产物句柄

`sessions.db` 中的大型及重复载荷从关系行外置至 [`CasBlobStore`](../../src/main/data/cas-blob-store.ts)（`blobs` 表），并由 [`ArtifactHandleStore`](../../src/main/data/cas-blob-store.ts) 提供跨重启持久化的产物检索索引。

### 内容寻址 Blob（`CasBlobStore`）

- **SHA-256 去重**：`putText()` 对 UTF-8 字节计算 SHA-256 摘要。若 `blobs` 中已存在同摘要记录，则仅递增 `ref_count` 并返回 `{ deduplicated: true }`，不重复落盘。`putJson()` 先经 `z.json()` 校验，再通过 [`canonicalJson`](../../src/main/data/canonical-json.ts) 规范化存储（`encoding = 'json'`）。
- **条件 gzip 压缩**：仅对严格大于 `GZIP_THRESHOLD_BYTES = 2 * 1024`（2 KiB）的载荷调用 `gzipSync()`；只有当压缩后字节数**严格小于**原始 UTF-8 字节数时才以 `compression = 'gzip'` 存储，否则以 `compression = 'none'` 保存原始字节。
- **SQLite 自动引用计数触发器**：十张引用表（`turns`、`runs`、`session_nodes`、`artifact_handles`、`model_steps`、`tool_ledger`、`tool_traces`、`context_checkpoints`、`context_folds`、`projection_snapshots`）安装了 16 个 `AFTER DELETE` 与 `AFTER UPDATE` 触发器；在行删除、由 `DELETE FROM sessions` 级联删除或更新为新摘要时，自动将 `blobs.ref_count` 递减为 `MAX(0, ref_count - 1)`。`retain()` 与 `release()` 辅助处理多引用写入与冲突回滚。
- **索引加速垃圾回收**：`pruneUnreferenced()` 执行 `DELETE FROM blobs WHERE ref_count <= 0`，依托部分索引 `blobs_ref_count`（`ON blobs(ref_count) WHERE ref_count <= 0`）定位孤立 Blob，并在 `SqliteSessionStore.deleteSession()` 中调用。
- **失败关闭读取校验**：[`readVerifiedBlob`](../../src/main/ai/session/journal/event-integrity.ts) 在读取解压后的文本时重新计算 SHA-256，遇到缺失或被篡改的 Blob 立即抛错。

### 跨重启持久化产物（`ArtifactHandleStore`）

- 迁移 `0005_artifact_run_links` 为每个去重句柄记录全部来源运行。读取、预览、检索与固定仅覆盖[当前分支及各级祖先分叉前的记录](../../src/main/data/sessions/branch-history.ts)。迁移通过 `tool_ledger.result_handle` 和 `artifact_handles.run_id` 恢复来源，无法确认来源的旧产物仅在 `main` 上可见。结算前写入的新产物关联当前运行，无活动运行时仅在写入它的分支上可见。
- **确定性 24 位十六进制句柄**：`computeArtifactHandle(text)` 计算 `sha256(text, 'utf16le').slice(0, 24)`，与 `@mico/coding-agent` 中的 `TurnObservations` 完全一致，确保运行时观测句柄在应用重启后仍可无缝解析。
- **元数据与 L0 预览**：`artifact_handles` 将 `(session_id, handle)` 映射到 `blob_digest`、`kind`（`tool_output`、`tool_error`、`archived_write_args`）、`byte_length`、`utf16_length`、可选的 `run_id`/`tool_call_id`/`tool_name`、代理对安全的 256 字符 `l0_preview` 以及 `pinned_checkpoint_id`（由部分索引 `artifact_handles_pinned` 加速）。
- **按行对齐分块与 FTS5**：`put()` 将文本按约 4 KiB（`CHUNK_TARGET_BYTES = 4 * 1024`）行对齐切分至 `artifact_chunks`（对超长单行在代理对边界安全切分），并通过 `AFTER INSERT`/`DELETE`/`UPDATE` 触发器同步到外部内容表 FTS5（`artifact_chunks_fts`，`tokenize='unicode61'`）。
- **检索与宿主桥接**：提供 `pinHandles()`、`search()`（对词元加引号转义的 FTS5 BM25 片段检索，返回基于 1 的起止行号，默认限制 10 条、上限 100 条）、`readLines()`（基于 1 的闭区间行切片）、`searchRegex()`（逐行正则扫描，默认上限 50 条匹配）以及 `createObservationBackingStore(sessionId)`，经由 `SqliteSessionStore.getObservationBackingStore()` 接入 Coding Agent。

## MVCC 时钟与会话租约

[`src/main/data/mvcc.ts`](../../src/main/data/mvcc.ts) 为 `sessions.db` 提供全局单调事务时钟与抗崩溃的租约隔离（fencing）机制。

### 单调 MVCC 水位线（`MvccClock`）

`beginTx(db, { sessionId, actor, op, now })` 向 `mvcc_tx`（`tx_id INTEGER PRIMARY KEY AUTOINCREMENT`）插入记录并返回严格单调递增的 `tx_id`；`currentTx(db)` 返回 `COALESCE(MAX(tx_id), 0)`。`MvccClock` 同时提供静态与实例门面。每次持久化会话变更——创建会话、追加节点、切换分支、获取租约、记录约束、创建上下文折叠与写入审计日志——都会打上 `tx_id` 并推进 `sessions.head_tx_id`，为投影、租约与审计确立统一的全序。

### 带代际隔离的会话租约（`SessionLeaseManager`）

`SessionLeaseManager` 以 `session_leases` 表（`PRIMARY KEY (session_id, lease_kind)`）替代进程内互斥集合，为单会话独占操作提供可跨崩溃恢复的 TTL 租约：

| 租约类型 | 默认 TTL | 获取位置 | 隔离（Fencing）语义 |
| --- | --- | --- | --- |
| `run` | `24 * 60 * 60_000`（24 小时） | [`SessionRuns`](../../src/main/ai/session/runs.ts) 的 `start` / `retry` | 配合唯一部分索引 `runs_one_running_per_session`；`runs.lease_epoch` 记录代际，`finish()` 按 `leaseEpoch` 隔离释放。 |
| `compaction` | `5 * 60_000`（5 分钟） | [`SqliteSessionStore`](../../src/main/ai/session/sqlite-session-store.ts) 的 `beginCompaction()` | 本地记录于 `compactionLeaseEpochs`，支持 `renewCompactionLease()` 续约，在 `acceptContextCheckpoint()` 内通过 `assertFencing()` 校验，并在 `endCompaction()` 中带代际释放。 |
| `delete` | `30_000`（30 秒） | [`SqliteSessionStore`](../../src/main/ai/session/sqlite-session-store.ts) 的 `deleteSession()` | 在确认会话空闲且无活动压缩租约后于删除事务内获取，随会话行级联删除。 |

- **单调隔离代际**：`acquire()` / `acquireOrThrow()` 会在过期租约（`expires_at <= now`）存在时原子接管，并从 `mvcc_tx`（`op: lease_acquire:${leaseKind}`）铸造严格更高的 `lease_epoch`。
- **受控生命周期**：`renew()` 仅在 `(session_id, lease_kind, owner_id, lease_epoch)` 全部匹配时刷新 `expires_at`；`release()` 支持按 `ownerId` 与 `leaseEpoch` 校验，防止过期持有者误删后继者租约；`assertFencing()` 在租约缺失、被更高代际接管或已过期时失败关闭；`purgeExpired(now)` 在启动恢复时清理过期行。

## 会话日志与工具账本

`sessions.db` 的迁移从 [`0001_mvcc_session_store`](../../src/main/data/sessions/migrations.ts) 开始。迁移记录按完整 ID 识别每项变更。`0005_artifact_run_links` 和 `0005_auto_classification_permission` 共用数字前缀，彼此独立。已应用其中一项的数据库只补上缺失的一项，随后执行 `0006_retained_intent_origins`。重新打开数据库会跳过已应用的迁移。遇到未知 ID（包括旧版 `runtime_events` 架构的 `0001_runtime_log`）时，启动仍会中止。

权限迁移保存用户意图，记录授权决定的来源和理由，并在辅助模型用量中纳入分类器步骤。`0006_retained_intent_origins` 为每条意图增加分支 ID 和可选的运行 ID。旧记录保留原文与哈希值，归属 `main`，运行 ID 留空。带运行 ID 的意图可沿祖先分支在分叉前的可见历史继承，无运行 ID 的意图仅在所属分支可见。

| 分层 | `sessions.db` 表清单 | 职责 |
| --- | --- | --- |
| 协调与 CAS | `mvcc_tx`、`kind_registry`、`blobs`、`artifact_handles`、`artifact_run_links`、`artifact_chunks`、`artifact_chunks_fts` | 单调 MVCC 水位线、类型词表、内容寻址载荷与 FTS5 索引的工具输出产物。 |
| 权限与用量 | `retained_user_intents`、`authorization_decisions`、`durable_approvals`、`session_taint`、`auxiliary_model_steps` | 用户意图历史、授权决定来源、待审批记录恢复、会话污点及辅助模型用量。 |
| 会话与 DAG | `sessions`、`session_leases`、`session_branches`、`session_nodes` | 会话元数据、隔离租约、分支指针以及按序排列的 DAG 节点（`parent_node_id`、`branch_id`、`session_sequence`、`payload_digest`、`payload_blob_digest`）。 |
| 执行与工具 | `turns`、`runs`、`model_steps`、`tool_ledger`、`tool_traces` | 固定的回合输入、运行生命周期、带规范化 Token/缓存计数的模型步骤、8 状态工具账本与外置轨迹展示。 |
| 实时控制与恢复 | `turn_steering`、`session_follow_ups`、`context_checkpoints`、`compaction_notices`、`working_tasks` | 持久化回合中纠正、会话追问队列、经源摘要校验的压缩检查点/通知以及最新任务交接。 |
| 上下文与审计 | `session_constraints`、`context_folds`、`projection_snapshots`、`audit_journal` | 分支隔离的非 FIFO 约束、可逆范围折叠、缓存的分支投影以及 SHA-256 哈希链审计日志。 |

### 规范化执行日志

- **只追加 DAG 节点（`session_nodes`）**：[`SessionEventLog.appendNode()`](../../src/main/ai/session/journal/event-log.ts) 在 `BEGIN IMMEDIATE` 事务中运行，通过 `INSERT ... RETURNING session_sequence` 原子分配 `COALESCE(MAX(session_sequence), 0) + 1`，将 `parent_node_id` 链接到当前活动分支的 `head_node_id`，同步更新 `session_branches.head_node_id` 与 `sessions.head_tx_id`，并写入由 [`event-integrity.ts`](../../src/main/ai/session/journal/event-integrity.ts) 校验的规范 SHA-256 `payload_digest`。
- **回合与运行（`turns`、`runs`）**：[`SessionRuns`](../../src/main/ai/session/runs.ts) 通过 `UNIQUE(session_id, request_id)` 与 `UNIQUE(turn_id, attempt)` 保证请求幂等，通过唯一部分索引 `runs_one_running_per_session`（`ON runs(session_id) WHERE status = 'running'`）保证单会话单并发运行，落盘规范执行配置及 `profile_digest`，为每回合固定 `checkpoint_event_id`，并在提交回合准入前通过 [`replay.ts`](../../src/main/ai/session/journal/replay.ts) 的 `getSessionReplay` 校验完整重放。
- **模型步骤（`model_steps`）**：记录 `source_kind`（`model_step` \| `agent_step`）、CAS `assistant_blob_digest`、服务商续传锚点（`continuation_provider`、`continuation_response_id`）、可选的规范化用量列（`input_tokens`、`output_tokens`、`reasoning_tokens`、`cached_input_tokens`、`cache_write_tokens`、`total_tokens`）以及 `payload_digest`。
- **外置工具轨迹与可见转录**：[`tool_traces`](../../src/main/ai/session/journal/transcript.ts) 将紧凑的 `trace_meta_json` 与 CAS 展示 Blob（`presentation_ref_json`、`presentation_blob_digest`）分离，在读取时按需水合并校验摘要。
- **哈希链审计日志（`audit_journal`）**：`SessionEventLog.recordAudit()` 将 `prev_hash`、`tx_id`、目标元数据与规范 `details_json` 链式哈希为 SHA-256 `entry_hash`，覆盖会话生命周期、分支创建、工具权限拒绝、和解、检查点、约束与上下文折叠。
- **纠正、追问队列、检查点与任务交接**：[`SessionSteering`](../../src/main/ai/session/journal/steering.ts)（`turn_steering`）跟踪 `pending | applied | expired` 纠正；[`SessionFollowUps`](../../src/main/ai/session/follow-ups.ts)（`session_follow_ups`）维护在准入事务中原子消费的追问队列；[`SessionCheckpoints`](../../src/main/ai/session/journal/checkpoints.ts)（`context_checkpoints`、`compaction_notices`）在接收检查点前校验已结算回合边界及覆盖 `session_nodes` 的 SHA-256 `source_digest`；`working_tasks` 与部分索引 `tool_ledger_task_progress` 加速 `RecordTaskProgress` 任务交接读取。

### 8 状态工具账本与显式崩溃和解

[`SessionToolJournal`](../../src/main/ai/session/journal/tool-journal.ts) 在 `tool_ledger`（`PRIMARY KEY (run_id, step_index, tool_call_id)`）中以 **8 种显式状态** 追踪每次工具调用：

| 状态 | 含义与状态转换 |
| --- | --- |
| `accepted` | 模型步骤已落盘；工具调用参数在派发前已存入 CAS（`args_blob_digest`、`args_sha256`）。 |
| `started` | 在触发外部或工作区副作用前已登记执行开始（`started_seq`、`started_at`）。 |
| `settled` | 工具正常完成或报错；完整输出已持久化到 CAS 与 `ArtifactHandleStore`（`result_blob_digest`、`result_handle`、`is_error`、`error_kind`、`is_permission_denied`、`duration_ms`、`settled_seq`）。 |
| `recorded` | 通过 `agent_step_recorded` 步骤写入记录的工具结果。 |
| `unknown_pending_reconcile` | 运行在 `started` 后发生失败、取消或崩溃且未完成结算（`markUnsettledAsUnknown`）；在人工核查前阻止自动重试与检查点接收。 |
| `reconciled_completed` | 通过 `reconcileToolExecution()` 显式和解为已完成。 |
| `reconciled_failed` | 通过 `reconcileToolExecution()` 显式和解为已失败。 |
| `reconciled_not_executed` | 通过 `reconcileToolExecution()` 显式和解为未执行。 |

- **O(1) 未知结果闸门**：`SessionToolJournal.hasUnknown(turnId)` 使用 `tool_ledger INDEXED BY tool_ledger_turn_unknown`（部分索引 `ON tool_ledger(turn_id) WHERE state IN ('started', 'unknown_pending_reconcile')`）在常数时间内判断重试与压缩是否受阻。
- **启动恢复**：`SessionRuns.recoverInterruptedRuns()` 在主进程注册 IPC 前执行，将所有残留的 `running` 运行标记为 `interrupted`，把处于 `started` 状态的工具转入 `unknown_pending_reconcile`，令未应用的纠正过期，释放运行租约并清理全部过期租约。
- **显式崩溃和解**：`SqliteSessionStore.reconcileToolExecution()`（要求会话空闲）将账本行更新为 `reconciled_completed`、`reconciled_failed` 或 `reconciled_not_executed`，将可选的核查 `output` 存入 CAS 与 `ArtifactHandleStore`，记录 `reconciliation_evidence_json`（`note`、`actor`、`outcome`），追加 `tool_execution_reconciled` DAG 节点与审计记录，随后 [`replay.ts`](../../src/main/ai/session/journal/replay.ts) 即可将和解结果提供给后续重试。完整的回合与恢复流程见[会话运行时](session-runtime.zh-CN.md)。

## 会话分支、约束与上下文折叠

[`SqliteSessionStore`](../../src/main/ai/session/sqlite-session-store.ts) 直接在 `sessions.db` 上实现非破坏性对话树与分支隔离的上下文控制：

- **会话分支（`session_branches`）**：每个会话默认创建 `'main'` 分支。`branchSession(sessionId, targetNodeId, options)` 以 `fork_node_id = targetNodeId`（`head_node_id = targetNodeId`、`parent_branch_id = targetNode.branch_id`）分叉新分支，可选立即激活（激活要求会话空闲），并写入 `branch_created` 审计记录。`listBranches()` 按创建时间列出分支，`switchBranch()` 在会话空闲时切换 `sessions.active_branch_id`。
- **隔离的非 FIFO 约束（`session_constraints`）**：`recordConstraint()`、`listConstraints()`、`supersedeConstraint()` 与 `revokeConstraint()` 管理按分支隔离、带优先级的约束（`status IN ('active', 'superseded', 'revoked')`，由部分索引 `session_constraints_active` 索引）。将约束与普通对话消息流隔离可确保 FIFO 压缩或驱逐永远不会丢弃约束。调用 `branchSession()` 时，父分支上所有活跃约束会独立复制到子分支，此后各分支的替代或撤销互不影响。
- **可逆上下文折叠（`context_folds`）**：`recordContextFold()`、`listContextFolds()` 与 `revertContextFold()` 针对显式 `[start_sequence, end_sequence]` 区间（`CHECK(end_sequence >= start_sequence)`）持久化非破坏性摘要，将摘要正文存入 CAS（`summary_blob_digest`），保留引用的产物句柄（`retained_handles_json`），并在部分索引 `context_folds_active` 下记录 `estimated_saved_tokens`。撤销折叠仅将 `status` 更新为 `'reverted'`，不会删除底层 DAG 节点或 Blob。
- **投影快照（`projection_snapshots`）**：按 `(session_id, branch_id, projection_kind)` 缓存带版本及 `(through_tx, through_sequence)` 水位线的分支投影 Blob（`transcript`、`replay`、`diagnostics`），并配有自动 Blob 引用计数触发器。

## 规范化诊断与用量查询

由于步骤计数、Token 指标、工具结果、权限拒绝、纠正更新、检查点与压缩通知均保存在带索引的标量列中，统计查询完全无需扫描或截断原始 JSON 事件载荷：

- **会话诊断（[`src/main/ai/session/diagnostics.ts`](../../src/main/ai/session/diagnostics.ts)）**：`getSessionDiagnostics()` 与 `getSessionCacheDiagnostics()` 执行单条多 CTE SQL 查询（`step_stats`、`tool_stats`、`steering_stats`、`checkpoint_stats`、`notice_stats`），直接汇总 `runs`、`turns`、`model_steps`（`source_kind = 'model_step'`）、`tool_ledger`（`state IN ('settled', 'reconciled_completed', 'reconciled_failed')`）、`turn_steering`、`context_checkpoints` 与 `compaction_notices`。每次近期运行摘要均为精确值（`sampled: false`），没有任何事件条数或字节大小抽样截断。
- **全局用量统计（[`src/main/ai/session/usage.ts`](../../src/main/ai/session/usage.ts)）**：`readUsage(database, period)` 先通过 `WITH scoped_runs AS MATERIALIZED (...)`（命中 `runs_started_at` 索引 `ON runs(started_at, model_id)`）筛选时间窗口内的运行，再关联 `run_steps`、`run_tools` 与 `run_checkpoints` CTE，按 `(model, workspace)` 分组聚合精确的运行数、失败数、工具调用数、检查点数、步骤数、输入/输出 Token 以及提示词缓存（`cacheRead`、`cacheWrite`）总量。

## 辅助 JSON 文档

轻量级桌面配置与凭据使用 [`JsonDocument<T>`](../../src/main/data/atomic-json.ts) 持久化：它在单文档 Promise 队列上基于最新已提交的 `structuredClone` 快照串行化变更，写入同目录临时文件（`${filePath}.${randomUUID()}.tmp`，`flag: 'wx'`），在 POSIX 上显式执行 `chmod`（默认 `0o600`，Windows 忽略），再通过原子 `rename()` 替换目标文件。写入失败会保持内存中已提交快照不变以便重试。原子替换可防止应用崩溃留下半写文件，但不承诺断电级 `fsync` 持久性。

| 文件（`userData/...`） | 归属模块 | 限制与加固 | 存储内容 |
| --- | --- | --- | --- |
| `mcp-servers.json` | [`McpServers`](../../src/main/ai/mcp/servers.ts) | 加载上限 **16 MiB**（`16 * 1024 * 1024`）；`0o600` POSIX 权限；文件损坏或超限时失败关闭且不阻塞工作区启动 | 经审核的 MCP 服务器定义、缓存的工具发现目录、修订号与协商协议模式（同步至 `catalog.db`）。 |
| `workspace-projects.json` | [`Workspaces`](../../src/main/ai/workspace/workspaces.ts) | 默认 `0o600` POSIX 权限；模式 `version: 1` | 已注册项目根目录、默认项目 ID 与归档时间戳。 |
| `settings.json` | [`PreferencesStore`](../../src/main/desktop/preferences.ts) | 默认 `0o600` POSIX 权限；Zod 校验 | 桌面、技能、代理策略与工作区偏好设置。 |
| `preferences.json` | [`AppearancePreferences`](../../src/main/desktop/appearance-preferences.ts) | 默认 `0o600` POSIX 权限；旧主题迁移 | 外观偏好（`system` \| `light` \| `dark`）、主题预设与 Shiki 代码主题。 |
| `network.json` | [`SystemSettings`](../../src/main/ipc/system-settings.ts) | 默认 `0o600` POSIX 权限；回退至 `DEFAULT_TIMEOUTS` | 服务商网络超时覆写。 |
| `secrets.json` | [`secrets.ts`](../../src/main/ipc/secrets.ts) | `0o600` POSIX 权限；Electron `safeStorage` 密文 | 加密用户凭据库（`version: 1`，受 `MAX_SECRETS` 上限约束）。 |

主进程启动、IPC 设置处理器与优雅退出对这些存储的协调机制详见[桌面宿主](desktop-host.zh-CN.md)。
