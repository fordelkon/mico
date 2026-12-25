# Storage and Durability

[简体中文](storage-and-durability.zh-CN.md) · [Architecture hub](README.md)

Mico's desktop main process owns all durable state under `app.getPath('userData')` (redirectable via `MICO_USER_DATA_DIR` for isolated and E2E runs). Persistence is split across **four WAL-mode SQLite databases** sharing a single hardened lifecycle wrapper, complemented by atomic POSIX-restricted JSON documents for small desktop settings and secrets.

For surrounding architecture, see [Layered Harness](layered-harness.md), [Session Runtime](session-runtime.md), [Context and Memory](context-and-memory.md#bi-temporal-mvcc-memory), [Tools, Skills, and MCP](tools-skills-mcp.md), [Desktop Host](desktop-host.md), and the formal safety invariants in [Evaluation and Verification](evaluation-and-verification.md#formal-verification-tla). Design rationale is recorded in [ADR-002](../adr/002-durable-journal-replay.md) and [ADR-007](../adr/007-sqlite-mvcc-cas-storage.md).

## Shared SQLite Engine

Every SQLite database opens through [`SqliteDatabase`](../../src/main/data/sqlite-database.ts), a thin `better-sqlite3` lifecycle owner that enforces identical runtime pragmas, transactional write serialization, and fail-closed schema verification.

| Mechanism | Configuration / Behavior | Rationale |
| --- | --- | --- |
| Write-ahead logging | `journal_mode = WAL`, `synchronous = NORMAL` | Concurrent readers never block writers; commits survive application crashes while avoiding per-transaction full `fsync` stalls (OS crash or power loss may roll back trailing WAL frames). |
| Referential integrity | `foreign_keys = ON` | Enforces `ON DELETE CASCADE` / `ON DELETE SET NULL` invariants across normalized tables and triggers blob ref-count decrements automatically. |
| Memory & I/O hardening | `mmap_size = 0`, `temp_store = MEMORY`, `cache_size = -16384` | Disables `mmap` to prevent macOS WAL/`-shm` `SIGBUS` faults, keeps temporary B-trees in RAM, and allocates a 16 MiB page cache. |
| Lock contention | `extraPragmas: ['busy_timeout = 5000']` | Applied by `sessions.db`, `memory.db`, and `catalog.db` (`memory.db` and `catalog.db` also assert `mmap_size = 0`). |
| Write serialization | `sqlite.transaction(operation).immediate()` (`BEGIN IMMEDIATE`) | Acquires the write lock upfront so monotonic sequence and watermark allocations never deadlock on deferred upgrades. |
| Fail-closed migrations | Per-store `*_schema_migrations` table | Runs each pending migration (`sql` plus optional `afterSql` backfill) atomically. Any applied migration ID unknown to the running build fails startup immediately and closes the handle rather than silently diverging. |
| Deterministic serialization | [`canonicalJson`](../../src/main/data/canonical-json.ts) | Sorts object keys recursively with `localeCompare` so persisted SHA-256 payload digests and CAS blob keys stay stable across runs. |

## Four SQLite Databases

[Main startup](../../src/main/main.ts) initializes the four databases in dependency order before exposing IPC handlers, and closes them deterministically during graceful shutdown. Every database except `providers.db` also supports the `':memory:'` path sentinel for fast, isolated unit tests.

```mermaid
flowchart TD
  Main["Main Process Composition (src/main/main.ts)"]
  Engine["SqliteDatabase Engine (WAL, BEGIN IMMEDIATE, Fail-Closed Migrations)"]
  JsonDocs["Auxiliary JsonDocument Stores (0o600 Atomic Rename)"]

  Main --> Engine
  Main --> JsonDocs

  Engine --> SessionsDB["sessions.db (MVCC, CAS, FTS5)"]
  Engine --> MemoryDB["memory/memory.db (0001_memory_mvcc_bitemporal, 0o600)"]
  Engine --> CatalogDB["catalog.db (0001_catalog_index, Skills and MCP FTS5)"]
  Engine --> ProvidersDB["providers.db (Drizzle ORM, 0001 to 0005)"]

  SessionsDB --> MVCC["MvccClock (mvcc_tx) and SessionLeaseManager (session_leases)"]
  SessionsDB --> Journal["Normalized Journal (session_nodes, turns, runs, model_steps, tool_ledger)"]
  SessionsDB --> Branches["Branches, Constraints, Context Folds, Audit Chain"]
  SessionsDB --> CAS["CasBlobStore (blobs, SHA-256, gzip above 2 KiB, ref_count triggers)"]
  CAS --> Artifacts["ArtifactHandleStore (24-hex handles, 4 KiB chunks, artifact_chunks_fts)"]
```

| Database & File Path | Owner & Migrations | Schema Inventory | Primary Responsibility & Notes |
| --- | --- | --- | --- |
| **`sessions.db`** (`userData/sessions.db`) | [`SessionDatabase`](../../src/main/data/sessions/database.ts) · [`migrations.ts`](../../src/main/data/sessions/migrations.ts) · `session_schema_migrations` | [Normalized tables and FTS5 schema](../../src/main/data/sessions/migrations.test.ts) | Turns, runs, tool results, branch history, approval decisions, user intents, usage, checkpoints, and working tasks. |
| **`memory.db`** (`userData/memory/memory.db`) | [`MemoryDatabase`](../../src/main/data/memory/database.ts) · [`migrations.ts`](../../src/main/data/memory/migrations.ts) · `memory_schema_migrations` · `0001_memory_mvcc_bitemporal` | **8 tables** (`memory_meta`, `memory_commits`, `memory_entries`, `memory_versions`, `memory_evidence`, `memory_tombstones`, `memory_relations`, `memory_recall_log`) + **`memory_fts`** (`unicode61 remove_diacritics 2`) | Bi-temporal MVCC persistent memory store with POSIX `0o600` hardening on `memory.db`, `-wal`, and `-shm`. See [Bi-Temporal MVCC Memory](context-and-memory.md#bi-temporal-mvcc-memory) for recall scoring, taint controls, and evidence drift. |
| **`catalog.db`** (`userData/catalog.db`) | [`CatalogDatabase`](../../src/main/data/catalog/database.ts) · [`CatalogStore`](../../src/main/data/catalog/catalog-store.ts) · [`migrations.ts`](../../src/main/data/catalog/migrations.ts) · `catalog_schema_migrations` · `0001_catalog_index` | **4 tables** (`catalog_revisions`, `skill_entries`, `mcp_servers`, `mcp_tools`) + **2 FTS5 tables** (`skills_fts`, `mcp_tools_fts`, `unicode61 remove_diacritics 2`) | Monotonic `skills` and `mcp` revisions, filesystem stat-cache (`dev`, `ino`, `mtime_ms`, `size`, `content_hash`), positive/negative description column split (BM25 searches query only positive columns so exclusions never boost hits), and negotiated MCP `protocol_mode` (`modern` \| `legacy`) pinned to `(server_id, revision)`. See [Tools, Skills, and MCP](tools-skills-mcp.md) for discovery, trust grading, and revalidation. |
| **`providers.db`** (`userData/providers.db`) | [`ProviderDatabase`](../../src/main/data/providers/database.ts) · [`migrations.ts`](../../src/main/data/providers/migrations.ts) · [`schema.ts`](../../src/main/data/providers/schema.ts) · `provider_schema_migrations` · `0001`–`0005` | **3 tables** (`providers`, `provider_models`, `provider_library_state`) | Drizzle ORM (`drizzle-orm/better-sqlite3`) provider and model library. Seeds the built-in `ollama` entry and singleton `provider_library_state` row (`id = 1`), and removes legacy `providers.json`. |

## CAS Blob Store and Artifact Handles

Large and repeated payloads inside `sessions.db` are externalized out of relational rows into [`CasBlobStore`](../../src/main/data/cas-blob-store.ts) (`blobs` table) and indexed for restart-durable retrieval by [`ArtifactHandleStore`](../../src/main/data/cas-blob-store.ts).

### Content-Addressed Blobs (`CasBlobStore`)

- **SHA-256 deduplication**: `putText()` hashes UTF-8 bytes (`sha256`). If the digest already exists in `blobs`, it increments `ref_count` and returns `{ deduplicated: true }` without rewriting payload bytes. `putJson()` validates input with `z.json()` and normalizes via [`canonicalJson`](../../src/main/data/canonical-json.ts) (`encoding = 'json'`).
- **Conditional gzip compression**: Payloads strictly larger than `GZIP_THRESHOLD_BYTES = 2 * 1024` (2 KiB) are compressed with `gzipSync()`. Compression is stored (`compression = 'gzip'`) **only** when the compressed buffer is strictly smaller than the raw UTF-8 buffer; otherwise raw bytes are stored with `compression = 'none'`.
- **Automatic SQLite ref-count triggers**: Ten referencing tables (`turns`, `runs`, `session_nodes`, `artifact_handles`, `model_steps`, `tool_ledger`, `tool_traces`, `context_checkpoints`, `context_folds`, `projection_snapshots`) install 16 `AFTER DELETE` and `AFTER UPDATE` triggers that decrement `blobs.ref_count = MAX(0, ref_count - 1)` whenever a row is deleted, cascaded from `DELETE FROM sessions`, or updated to a new digest. `retain()` and `release()` support explicit multi-reference inserts and conflict rollbacks.
- **Indexed garbage collection**: `pruneUnreferenced()` executes `DELETE FROM blobs WHERE ref_count <= 0`, backed by the partial index `blobs_ref_count` (`ON blobs(ref_count) WHERE ref_count <= 0`), and runs inside `SqliteSessionStore.deleteSession()`.
- **Fail-closed read verification**: [`readVerifiedBlob`](../../src/main/ai/session/journal/event-integrity.ts) recomputes SHA-256 over the decompressed text on read and throws on missing or corrupted blobs.

### Restart-Durable Artifacts (`ArtifactHandleStore`)

- Migration `0005_artifact_run_links` records every originating run for each deduplicated handle. Reads, previews, search, and pinning follow the [active branch and ancestor prefixes](../../src/main/data/sessions/branch-history.ts). The migration recovers origins from `tool_ledger.result_handle` and `artifact_handles.run_id`. Older artifacts with no known origin remain accessible on `main` only. New outputs written before settlement use the current run, or stay local to the current branch when no run is active.
- **Deterministic 24-hex handles**: `computeArtifactHandle(text)` computes `sha256(text, 'utf16le').slice(0, 24)`, matching `TurnObservations` in `@mico/coding-agent` so runtime observation handles resolve seamlessly after restarts.
- **Metadata and L0 previews**: `artifact_handles` stores `(session_id, handle)` mapped to `blob_digest`, `kind` (`tool_output`, `tool_error`, `archived_write_args`), `byte_length`, `utf16_length`, optional `run_id`/`tool_call_id`/`tool_name`, a surrogate-safe 256-character `l0_preview`, and `pinned_checkpoint_id` (indexed by partial index `artifact_handles_pinned`).
- **Line-aligned chunking and FTS5**: `put()` splits payload text into ~4 KiB (`CHUNK_TARGET_BYTES = 4 * 1024`) line-aligned UTF-8 chunks in `artifact_chunks` (safely slicing oversized single lines on surrogate boundaries) and mirrors them into external-content FTS5 (`artifact_chunks_fts`, `tokenize='unicode61'`) via `AFTER INSERT`/`DELETE`/`UPDATE` triggers.
- **Query and host bridge**: Exposes `pinHandles()`, `search()` (quoted-token FTS5 BM25 snippets with 1-based line ranges; default limit 10, max 100), `readLines()` (1-based clamped slices), `searchRegex()` (line-level regex scan, default max 50 matches), and `createObservationBackingStore(sessionId)`—surfaced to the agent through `SqliteSessionStore.getObservationBackingStore()`.

## MVCC Clock and Session Leases

[`src/main/data/mvcc.ts`](../../src/main/data/mvcc.ts) provides a single database-wide transaction clock and crash-tolerant lease fencing for `sessions.db`.

### Monotonic MVCC Watermarks (`MvccClock`)

`beginTx(db, { sessionId, actor, op, now })` inserts a row into `mvcc_tx` (`tx_id INTEGER PRIMARY KEY AUTOINCREMENT`) and returns a strictly monotonic `tx_id`; `currentTx(db)` returns `COALESCE(MAX(tx_id), 0)`. `MvccClock` exposes both static and instance facades over these primitives. Every durable session write—session creation, node appends, branch switches, leases, constraint updates, context folds, and audit records—stamps `tx_id` and advances `sessions.head_tx_id`, establishing one total order across projections, leases, and audits.

### Fenced Per-Session Leases (`SessionLeaseManager`)

`SessionLeaseManager` backs exclusive per-session operations with durable rows in `session_leases` (`PRIMARY KEY (session_id, lease_kind)`), replacing process-local mutex sets:

| Lease Kind | Default TTL | Owner / Acquisition Site | Fencing Behavior |
| --- | --- | --- | --- |
| `run` | `24 * 60 * 60_000` (24 hours) | [`SessionRuns`](../../src/main/ai/session/runs.ts) on `start` / `retry` | Paired with unique partial index `runs_one_running_per_session`; `runs.lease_epoch` stores the epoch and `finish()` releases with `leaseEpoch` fencing. |
| `compaction` | `5 * 60_000` (5 minutes) | [`SqliteSessionStore`](../../src/main/ai/session/sqlite-session-store.ts) `beginCompaction()` | Tracked locally in `compactionLeaseEpochs`, renewable via `renewCompactionLease()`, verified via `assertFencing()` inside `acceptContextCheckpoint()`, and released fenced in `endCompaction()`. |
| `delete` | `30_000` (30 seconds) | [`SqliteSessionStore`](../../src/main/ai/session/sqlite-session-store.ts) `deleteSession()` | Acquired inside the delete transaction after checking idle status and absence of active compaction leases; cascades away when the session row deletes. |

- **Monotonic fencing epochs**: `acquire()` / `acquireOrThrow()` atomically supersedes any expired lease (`expires_at <= now`) with a strictly higher `lease_epoch` minted from `mvcc_tx` (`op: lease_acquire:${leaseKind}`).
- **Fenced lifecycle**: `renew()` updates `expires_at` only when `(session_id, lease_kind, owner_id, lease_epoch)` still matches; `release()` accepts optional `ownerId` and `leaseEpoch` guards so stale holders cannot drop a successor's lease; `assertFencing()` fails closed when a lease is absent, superseded, or expired; `purgeExpired(now)` sweeps stale rows during startup recovery.

## Session Journal and Tool Ledger

`sessions.db` starts at [`0001_mvcc_session_store`](../../src/main/data/sessions/migrations.ts). The migration ledger identifies each migration by its full ID. The independent migrations `0005_artifact_run_links` and `0005_auto_classification_permission` share a numeric prefix. An installation with either migration applies the missing one before `0006_retained_intent_origins`. Reopening skips applied migrations. Unknown IDs, including `0001_runtime_log` from the older `runtime_events` schema, still stop startup.

The permission migration stores retained user intents, adds decision provenance and rationale, and extends auxiliary usage records to include classifier steps. Migration `0006_retained_intent_origins` adds a branch ID and optional run ID to each intent. Older rows keep their original content and hash and remain on `main` with no inferred run. A run association lets descendants inherit intents from the visible prefix of an ancestor. Intents without a run stay local to their branch.

| Layer | Tables in `sessions.db` | Role |
| --- | --- | --- |
| Coordination & CAS | `mvcc_tx`, `kind_registry`, `blobs`, `artifact_handles`, `artifact_run_links`, `artifact_chunks`, `artifact_chunks_fts` | Monotonic MVCC watermarks, kind vocabulary, content-addressed payloads, and FTS5-indexed tool output artifacts. |
| Permissions and usage | `retained_user_intents`, `authorization_decisions`, `durable_approvals`, `session_taint`, `auxiliary_model_steps` | Intent history, decision provenance, pending approval recovery, session taint, and auxiliary token usage. |
| Session & DAG | `sessions`, `session_leases`, `session_branches`, `session_nodes` | Session metadata, fenced leases, branch pointers, and the sequence-ordered DAG (`parent_node_id`, `branch_id`, `session_sequence`, `payload_digest`, `payload_blob_digest`). |
| Execution & Tooling | `turns`, `runs`, `model_steps`, `tool_ledger`, `tool_traces` | Pinned turn inputs, attempt lifecycle, accepted model steps with normalized token/cache counters, 8-state tool ledger, and externalized trace presentations. |
| Live Control & Recovery | `turn_steering`, `session_follow_ups`, `context_checkpoints`, `compaction_notices`, `working_tasks` | Durable mid-turn corrections, per-session follow-up queue, source-verified compaction checkpoints/notices, and latest task handoffs. |
| Context & Audit | `session_constraints`, `context_folds`, `projection_snapshots`, `audit_journal` | Branch-scoped non-FIFO constraints, reversible range folds, cached branch projections, and SHA-256 hash-chained audit logs. |

### Normalized Execution Journal

- **Append-only DAG nodes (`session_nodes`)**: [`SessionEventLog.appendNode()`](../../src/main/ai/session/journal/event-log.ts) executes inside `BEGIN IMMEDIATE`, allocates `COALESCE(MAX(session_sequence), 0) + 1` via `INSERT ... RETURNING session_sequence`, links `parent_node_id` to the active branch's `head_node_id`, advances `session_branches.head_node_id` and `sessions.head_tx_id`, and stamps canonical SHA-256 `payload_digest` values verified by [`event-integrity.ts`](../../src/main/ai/session/journal/event-integrity.ts).
- **Turns and Runs (`turns`, `runs`)**: [`SessionRuns`](../../src/main/ai/session/runs.ts) enforces request idempotency via `UNIQUE(session_id, request_id)` and `UNIQUE(turn_id, attempt)`, enforces single-flight execution via `UNIQUE INDEX runs_one_running_per_session ON runs(session_id) WHERE status = 'running'`, stores canonical execution profiles with `profile_digest`, pins each turn's `checkpoint_event_id`, and validates full replay (`getSessionReplay` in [`replay.ts`](../../src/main/ai/session/journal/replay.ts)) before committing turn admission.
- **Model steps (`model_steps`)**: Records `source_kind` (`model_step` \| `agent_step`), CAS `assistant_blob_digest`, provider continuation anchors (`continuation_provider`, `continuation_response_id`), optional normalized usage columns (`input_tokens`, `output_tokens`, `reasoning_tokens`, `cached_input_tokens`, `cache_write_tokens`, `total_tokens`), and `payload_digest`.
- **Externalized traces and transcript assembly**: [`tool_traces`](../../src/main/ai/session/journal/transcript.ts) separates compact `trace_meta_json` from CAS presentation blobs (`presentation_ref_json`, `presentation_blob_digest`), hydrating and digest-verifying diff/file presentations on read.
- **Hash-chained audit log (`audit_journal`)**: `SessionEventLog.recordAudit()` chains each entry's SHA-256 `entry_hash` over `prev_hash`, `tx_id`, target metadata, and canonical `details_json` for session lifecycle, branch creation, tool permission denials, reconciliations, checkpoints, constraints, and context folds.
- **Steering, follow-ups, checkpoints, and task handoffs**: [`SessionSteering`](../../src/main/ai/session/journal/steering.ts) (`turn_steering`) tracks `pending | applied | expired` corrections; [`SessionFollowUps`](../../src/main/ai/session/follow-ups.ts) (`session_follow_ups`) maintains an ordered per-session queue consumed atomically on turn admission; [`SessionCheckpoints`](../../src/main/ai/session/journal/checkpoints.ts) (`context_checkpoints`, `compaction_notices`) verifies settled turn boundaries and SHA-256 `source_digest` over covered `session_nodes` before accepting a checkpoint; `working_tasks` and partial index `tool_ledger_task_progress` index settled `RecordTaskProgress` handoffs.

### 8-State Tool Ledger and Explicit Crash Reconciliation

[`SessionToolJournal`](../../src/main/ai/session/journal/tool-journal.ts) tracks every tool call in `tool_ledger` (`PRIMARY KEY (run_id, step_index, tool_call_id)`) across **8 explicit states**:

| State | Meaning & Transition |
| --- | --- |
| `accepted` | Model step persisted; tool call arguments stored in CAS (`args_blob_digest`, `args_sha256`) before dispatch. |
| `started` | Tool execution recorded (`started_seq`, `started_at`) immediately before invoking external/workspace side effects. |
| `settled` | Tool finished cleanly or errored; complete output persisted to CAS + `ArtifactHandleStore` (`result_blob_digest`, `result_handle`, `is_error`, `error_kind`, `is_permission_denied`, `duration_ms`, `settled_seq`). |
| `recorded` | Tool result captured via an `agent_step_recorded` step write. |
| `unknown_pending_reconcile` | Run failed, cancelled, or crashed after `started` without durable settlement (`markUnsettledAsUnknown`). Blocks automatic retry and compaction acceptance until inspected. |
| `reconciled_completed` | Explicitly resolved as completed via `reconcileToolExecution()`. |
| `reconciled_failed` | Explicitly resolved as failed via `reconcileToolExecution()`. |
| `reconciled_not_executed` | Explicitly resolved as never executed via `reconcileToolExecution()`. |

- **O(1) unknown-outcome gate**: `SessionToolJournal.hasUnknown(turnId)` queries `tool_ledger INDEXED BY tool_ledger_turn_unknown` (partial index `ON tool_ledger(turn_id) WHERE state IN ('started', 'unknown_pending_reconcile')`) to gate retry and compaction in constant time.
- **Startup recovery**: `SessionRuns.recoverInterruptedRuns()` runs on main-process startup before IPC registration, marking every `running` run as `interrupted`, transitioning `started` tool calls to `unknown_pending_reconcile`, expiring pending steering rows, releasing run leases, and sweeping expired leases.
- **Explicit reconciliation**: `SqliteSessionStore.reconcileToolExecution()` (requiring an idle session) updates the ledger row to `reconciled_completed`, `reconciled_failed`, or `reconciled_not_executed`, stores optional operator `output` in CAS + `ArtifactHandleStore`, persists `reconciliation_evidence_json` (`note`, `actor`, `outcome`), appends a `tool_execution_reconciled` DAG node and audit record, and lets [`replay.ts`](../../src/main/ai/session/journal/replay.ts) feed the reconciled result into subsequent retries. For end-to-end turn and recovery flow, see [Session Runtime](session-runtime.md).

## Session Branching, Constraints, and Context Folds

[`SqliteSessionStore`](../../src/main/ai/session/sqlite-session-store.ts) implements non-destructive conversation trees and branch-isolated context controls directly on top of `sessions.db`:

- **Session branching (`session_branches`)**: Every session starts with branch `'main'`. `branchSession(sessionId, targetNodeId, options)` forks a new branch rooted at `fork_node_id = targetNodeId` (`head_node_id = targetNodeId`, `parent_branch_id = targetNode.branch_id`), optionally activating it (requiring an idle session), and appends a `branch_created` audit record. `listBranches()` enumerates branches in creation order, and `switchBranch()` switches `sessions.active_branch_id` when the session is idle.
- **Quarantined non-FIFO constraints (`session_constraints`)**: `recordConstraint()`, `listConstraints()`, `supersedeConstraint()`, and `revokeConstraint()` manage branch-scoped, prioritized constraints (`status IN ('active', 'superseded', 'revoked')`, indexed by partial index `session_constraints_active`). Storing constraints outside the conversational message stream protects them from FIFO compaction or eviction. When `branchSession()` forks a node, all active constraints on the parent branch are copied independently onto the child branch so later supersessions or revocations stay isolated per branch.
- **Reversible context folds (`context_folds`)**: `recordContextFold()`, `listContextFolds()`, and `revertContextFold()` persist non-destructive summaries over explicit `[start_sequence, end_sequence]` ranges (`CHECK(end_sequence >= start_sequence)`), storing summary text in CAS (`summary_blob_digest`), retaining referenced artifact handles (`retained_handles_json`), and tracking `estimated_saved_tokens` under partial index `context_folds_active`. Reverting a fold marks `status = 'reverted'` without removing underlying DAG nodes or blobs.
- **Projection snapshots (`projection_snapshots`)**: Stores versioned per-branch CAS snapshots (`transcript`, `replay`, `diagnostics`) keyed by `(session_id, branch_id, projection_kind)` with `(through_tx, through_sequence)` watermarks and automatic blob ref-count triggers.

## Normalized Diagnostics and Usage Queries

Because step counters, token metrics, tool outcomes, permission denials, steering updates, checkpoints, and compaction notices live in indexed scalar columns, reporting never scans or truncates raw JSON event logs:

- **Session diagnostics ([`src/main/ai/session/diagnostics.ts`](../../src/main/ai/session/diagnostics.ts))**: `getSessionDiagnostics()` and `getSessionCacheDiagnostics()` run a single multi-CTE SQL query (`step_stats`, `tool_stats`, `steering_stats`, `checkpoint_stats`, `notice_stats`) over `runs`, `turns`, `model_steps` (`source_kind = 'model_step'`), `tool_ledger` (`state IN ('settled', 'reconciled_completed', 'reconciled_failed')`), `turn_steering`, `context_checkpoints`, and `compaction_notices`. Every recent run summary is exact (`sampled: false`) with zero event-count or byte-size sampling caps.
- **Global usage reporting ([`src/main/ai/session/usage.ts`](../../src/main/ai/session/usage.ts))**: `readUsage(database, period)` scopes eligible runs via `WITH scoped_runs AS MATERIALIZED (...)` (using index `runs_started_at` on `runs(started_at, model_id)`) before joining `run_steps`, `run_tools`, and `run_checkpoints` CTEs to aggregate exact runs, failures, tool calls, checkpoints, steps, input/output tokens, and prompt-cache (`cacheRead`, `cacheWrite`) totals grouped by `(model, workspace)`.

## Auxiliary JSON Documents

Small desktop configuration and credential stores use [`JsonDocument<T>`](../../src/main/data/atomic-json.ts), which serializes mutations on a per-document promise queue against the latest committed `structuredClone` snapshot and writes via sibling temporary files (`${filePath}.${randomUUID()}.tmp`, `flag: 'wx'`) followed by explicit POSIX `chmod` (default `0o600`, ignored on Windows) and atomic `rename()`. Failed writes leave the committed in-memory snapshot intact for retry. Atomic file replacement prevents half-written files on application crashes, though it does not guarantee power-loss `fsync` durability.

| File (`userData/...`) | Owner | Limits & Hardening | Stored State |
| --- | --- | --- | --- |
| `mcp-servers.json` | [`McpServers`](../../src/main/ai/mcp/servers.ts) | **16 MiB** size cap (`16 * 1024 * 1024`) on load; `0o600` POSIX mode; fails closed on corrupt/oversized files without blocking workspace startup | Reviewed MCP server definitions, cached tool discovery catalogs, revisions, and negotiated protocol modes (synced into `catalog.db`). |
| `workspace-projects.json` | [`Workspaces`](../../src/main/ai/workspace/workspaces.ts) | `0o600` POSIX mode (default); schema `version: 1` | Registered project roots, default project ID, and archived timestamps. |
| `settings.json` | [`PreferencesStore`](../../src/main/desktop/preferences.ts) | `0o600` POSIX mode (default); Zod-validated | Desktop, skills, agent policy, and workspace preferences. |
| `preferences.json` | [`AppearancePreferences`](../../src/main/desktop/appearance-preferences.ts) | `0o600` POSIX mode (default); legacy theme migration | Appearance preference (`system` \| `light` \| `dark`), theme presets, and Shiki code themes. |
| `network.json` | [`SystemSettings`](../../src/main/ipc/system-settings.ts) | `0o600` POSIX mode (default); fallback to `DEFAULT_TIMEOUTS` | Provider network timeout overrides. |
| `secrets.json` | [`secrets.ts`](../../src/main/ipc/secrets.ts) | `0o600` POSIX mode; Electron `safeStorage` ciphertext | Encrypted user secrets vault (`version: 1`, bounded by `MAX_SECRETS`). |

For how main-process startup, IPC settings handlers, and graceful quit coordinate these stores, see [Desktop Host](desktop-host.md).
