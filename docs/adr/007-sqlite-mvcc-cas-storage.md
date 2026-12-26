# ADR-007: SQLite MVCC, CAS blobs, and normalized multi-database storage

[简体中文](007-sqlite-mvcc-cas-storage.zh-CN.md) · [Storage and durability](../architecture/storage-and-durability.md)

- Status: Accepted
- Date: 2026-12-23
- Evidence: `b168bc4`, `827e13c`, `42d229a`, `163a4d3`, `40713a3`

## Context

Monolithic JSON event payloads forced scans for diagnostics and duplicated tool output. Process-local locks could not fence stale compaction writers after restart. Memory needed version history, while providers and catalogs required independent lifecycles.

## Decision

Open four SQLite stores through one `better-sqlite3` wrapper. Sessions, memory, catalogs and providers share WAL settings, POSIX file restrictions, immediate application transactions and checks for unknown migration IDs. Keep a separate migration ledger in each database. In `sessions.db` use transaction watermarks, fenced leases, normalized [replay](002-durable-journal-replay.md) records, content-addressed blobs and searchable artifact handles.

Keep approval grants, subagent runs and branch-local Code Mode state in the session database. Distinguish replay logs from committed key-value state. Each has its own lifecycle.

## Consequences

Indexed scalar columns support usage and diagnostics. Shared blobs reduce duplicate payloads and make reference accounting part of every schema change. A build that cannot recognize an applied migration stops before exposing the store.

## Rejected alternatives

Keeping a single JSON log would leave recovery dependent on payload scans. A single database for every domain would couple unrelated writer locks and retention policies.

## Evidence paths

[`SqliteDatabase`](../../src/main/data/sqlite-database.ts) · [`sessionMigrations`](../../src/main/data/sessions/migrations.ts) · [`SessionLeaseManager`](../../src/main/data/mvcc.ts) · [`CasBlobStore`](../../src/main/data/cas-blobs.ts) · [`ArtifactHandleStore`](../../src/main/data/artifact-handle-store.ts) · [`ProviderDatabase`](../../src/main/data/providers/database.ts) · [`MemoryDatabase`](../../src/main/data/memory/database.ts) · [`CatalogStore`](../../src/main/data/catalog/catalog-store.ts) · [`SqliteSessionStore`](../../src/main/ai/session/sqlite-session-store.ts) · [`CodeModeStoreRepo`](../../src/main/ai/session/stores/code-mode-repo.ts)
