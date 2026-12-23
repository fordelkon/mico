# ADR-007: SQLite MVCC, CAS blobs, and normalized multi-database storage

- Status: Accepted
- Date: 2026-12-23
- Evidence: `b168bc4`, `827e13c`, `42d229a`

## Context

Storing raw session events as monolithic JSON rows and keeping memory or catalog indexes in ad-hoc JSON files forced full-payload scans for diagnostics, duplicated large tool outputs across retries and traces, left compaction and run locks process-local, and lacked bi-temporal history or crash-reconcilable tool states.

## Decision

Establish four WAL-mode SQLite databases behind [`SqliteDatabase`](../../src/main/data/sqlite-database.ts) (`sessions.db`, POSIX-hardened `memory.db`, `catalog.db`, and Drizzle-backed `providers.db`) with fail-closed unknown-migration checks, `BEGIN IMMEDIATE` writes, and `mmap_size = 0`. In `sessions.db`, adopt a clean v1 normalized schema (`0001_mvcc_session_store`, 24 tables/virtual tables, no legacy `runtime_events`) combining monotonic `mvcc_tx` watermarks, epoch-fenced `session_leases`, a SHA-256 `CasBlobStore` with `> 2 KiB` gzip and automatic ref-count triggers, FTS5-indexed `ArtifactHandleStore` handles, DAG branching with quarantined `session_constraints` and `context_folds`, an 8-state `tool_ledger` with explicit crash reconciliation, and exact CTE diagnostics/usage queries. Full schema details live in [Storage and Durability](../architecture/storage-and-durability.md).

## Consequences

Diagnostics and usage reports are exact (`sampled: false`) without scanning payloads, repeated tool outputs and presentations deduplicate automatically, stale compaction or run writers are fenced across restarts, and unknown tool outcomes can be reconciled explicitly rather than stalling a session permanently. The normalized schema increases write-path coordination across tables and triggers, and schema evolution remains strictly forward-only with fail-closed startup on unrecognized migrations.

## Rejected alternatives

Keeping a single append-only `runtime_events` JSON table with sampling heuristics was rejected because payload bloat degraded diagnostics and blocked O(1) unknown-tool checks, branching, and CAS deduplication. Merging sessions, memory, catalog, and providers into one SQLite file was rejected because each domain has distinct write contention, retention, backup, and POSIX permission requirements.

## Evidence paths

[`src/main/data/sqlite-database.ts`](../../src/main/data/sqlite-database.ts), [`src/main/data/cas-blob-store.ts`](../../src/main/data/cas-blob-store.ts), [`src/main/data/mvcc.ts`](../../src/main/data/mvcc.ts), [`src/main/data/sessions/migrations.ts`](../../src/main/data/sessions/migrations.ts), [`src/main/data/memory/database.ts`](../../src/main/data/memory/database.ts), [`src/main/data/catalog/catalog-store.ts`](../../src/main/data/catalog/catalog-store.ts), [`src/main/ai/session/sqlite-session-store.ts`](../../src/main/ai/session/sqlite-session-store.ts), [`src/main/ai/session/diagnostics.ts`](../../src/main/ai/session/diagnostics.ts), [`src/main/ai/session/usage.ts`](../../src/main/ai/session/usage.ts).
