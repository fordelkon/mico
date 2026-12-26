# ADR-007 SQLite 多库、MVCC 与内容寻址存储

[English](007-sqlite-mvcc-cas-storage.md) · [存储与持久化](../architecture/storage-and-durability.zh-CN.md)

- 状态：已采纳
- 日期：2026-12-23
- 提交：`b168bc4`, `827e13c`, `42d229a`, `163a4d3`, `40713a3`

## 背景

大块 JSON 事件使诊断依赖扫描，工具输出重复存储。进程内锁无法在重启后隔离失效的压缩写入者。记忆需要版本历史，供应商和目录则需要独立生命周期。

## 决策

四个 SQLite 存储通过统一的 `better-sqlite3` 封装打开。会话、记忆、目录和供应商共享 WAL 配置、POSIX 文件权限、立即写事务和未知迁移检查。各库独立登记迁移。`sessions.db` 使用事务水位、代际租约、规范化[重放记录](002-durable-journal-replay.zh-CN.md)、内容寻址存储和可检索的产物句柄。

授权、子代理运行和分支级代码模式状态均保存在会话库中。重放日志与已提交的键值状态各有独立生命周期。

## 影响

带索引的标量列支持用量统计和诊断。共享 Blob 减少重复数据，结构变动时必须同步维护引用计数。程序遇到无法识别的已执行迁移会在开放存储前停止。

## 未采用的方案

单一 JSON 日志仍需扫描载荷才能恢复。将所有领域合并到一个数据库会耦合无关的写锁与保留策略。

## 实现依据

[`SqliteDatabase`](../../src/main/data/sqlite-database.ts) · [`sessionMigrations`](../../src/main/data/sessions/migrations.ts) · [`SessionLeaseManager`](../../src/main/data/mvcc.ts) · [`CasBlobStore`](../../src/main/data/cas-blobs.ts) · [`ArtifactHandleStore`](../../src/main/data/artifact-handle-store.ts) · [`ProviderDatabase`](../../src/main/data/providers/database.ts) · [`MemoryDatabase`](../../src/main/data/memory/database.ts) · [`CatalogStore`](../../src/main/data/catalog/catalog-store.ts) · [`SqliteSessionStore`](../../src/main/ai/session/sqlite-session-store.ts) · [`CodeModeStoreRepo`](../../src/main/ai/session/stores/code-mode-repo.ts)
