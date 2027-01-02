# Storage and Durability

[简体中文](storage-and-durability.zh-CN.md) · [Architecture hub](README.md) · [Recovery map](../diagrams/mico-durability-recovery.html) · [ADR-002](../adr/002-durable-journal-replay.md) · [ADR-007](../adr/007-sqlite-mvcc-cas-storage.md)

The desktop stores its own data under Electron's `userData` directory. [Startup](../../src/main/main.ts) resolves a [path registry](../../src/main/desktop/paths.ts) and opens services before registering IPC. Set `MICO_USER_DATA_DIR` to a separate directory for an isolated run. If a database contains an unknown migration, preserve the directory and open it with a compatible build.

**Which record answers the question?** Locate the turn first. A retry keeps its turn ID and creates another run ID. To check one effect, match the run, step index and tool call ID in the [tool journal](../../src/main/ai/session/journal/tool-journal.ts). To decide whether the turn can be retried, [recovery](../../src/main/ai/session/lifecycle/runs.ts) checks unresolved starts across the turn. A chat preview cannot answer either question.

## Shared SQLite Engine

[`SqliteDatabase`](../../src/main/data/sqlite-database.ts) opens all four stores with `better-sqlite3`. Each accepts `:memory:` for isolated tests. For on-disk databases the wrapper applies owner-only POSIX permissions (`0600`) to the database and any existing WAL and shared-memory sidecars. Windows skips this chmod step.

- WAL with `synchronous = NORMAL` supports concurrent reads during writes. Committed changes survive an application crash. A power loss can roll back recent commits.
- The wrapper enables foreign keys, sets `busy_timeout = 5000`, disables memory mapping, configures `auto_vacuum = INCREMENTAL` on newly created databases, caches prepared statements per connection, and uses in-memory temporary storage with a 16 MiB default page cache target (`64 MiB` for `sessions.db`). Its application transaction helper uses `BEGIN IMMEDIATE`.
- Each store keeps a separate migration ledger. Startup checks every recorded ID against the available list. It applies each missing migration's SQL, optional backfill and ledger entry in one transaction. An unknown ID or a migration error closes the handle and aborts initialization.

## Four SQLite Databases

[![Which desktop database owns a record?](../diagrams/mico-system-context.svg)](../diagrams/mico-system-context.html)

| File under `userData` | Owner and schema | What belongs here |
| --- | --- | --- |
| `sessions.db` | [SessionDatabase](../../src/main/data/sessions/database.ts) · [SQL](../../src/main/data/sessions/migrations.ts) | Journal, leases, approvals, task graph, goals, projections, usage and tool artifacts. |
| `memory/memory.db` | [MemoryDatabase](../../src/main/data/memory/database.ts) · [SQL](../../src/main/data/memory/migrations.ts) | [Bi-temporal memory](context-and-memory.md#bi-temporal-mvcc-memory), evidence, tombstones, recall settings and FTS5. |
| `catalog.db` | [CatalogDatabase](../../src/main/data/catalog/database.ts) · [SQL](../../src/main/data/catalog/migrations.ts) | [Skill metadata](../../src/main/data/catalog/skills-index.ts) and [MCP definitions](../../src/main/data/catalog/mcp-index.ts), revision counters and search indexes. The approved server configurations live in `mcp-servers.json`. |
| `providers.db` | [ProviderDatabase](../../src/main/data/providers/database.ts) · [SQL](../../src/main/data/providers/migrations.ts) | [Provider library](../../src/main/ai/models/provider-library.ts), model parameters and selection. Startup seeds a disabled Ollama entry and singleton library state if absent, then removes legacy `providers.json` on disk. |

## CAS Blob Store and Artifact Handles

The journal uses two identifiers. A blob digest locates bytes in `blobs`. An artifact handle identifies retrievable text within a session. Keep the encodings distinct.

- [`CasBlobStore`](../../src/main/data/sessions/cas-blobs.ts) hashes UTF-8 text with SHA-256. JSON passes through [canonical serialization](../../src/main/data/canonical-json.ts). Existing digests gain a reference. Values over 2 KiB use `Z_BEST_SPEED` gzip only when it saves space, and verified immutable payloads are cached in a 32 MiB in-memory LRU. [Journal reads](../../src/main/ai/session/persistence/integrity.ts) verify the decompressed payload against its digest.
- Delete and update triggers release references. Explicit retains and releases balance multiple uses and conflicting inserts. [Session deletion](../../src/main/ai/session/lifecycle/session-crud.ts) prunes unreferenced blobs. When adding a referring column, check its migration triggers and deletion path together.
- [`ArtifactHandleStore`](../../src/main/data/sessions/artifact-handle-store.ts) uses the first 24 hex digits of SHA-256 over UTF-16LE text. It records a bounded preview and indexes [line-aligned chunks](../../src/main/data/sessions/artifact-chunker.ts) of about 4 KiB in FTS5. [`ReadToolResult`](../../packages/coding-agent/src/tools/context/read-tool-result.ts) can page, slice lines, filter with a regex or search for keywords.
- Migration `0005_artifact_run_links` records every originating run for each deduplicated handle. Reads, previews, search, and pinning follow the [active branch and ancestor prefixes](../../src/main/data/sessions/branch-history.ts). The migration recovers origins from `tool_ledger.result_handle` and `artifact_handles.run_id`. Older artifacts with no known origin remain accessible on `main` only. New outputs written before settlement use the current run, or stay local to the current branch when no run is active.

## MVCC Transactions and Session Leases

[`beginTx` and `currentTx`](../../src/main/data/sessions/mvcc.ts) allocate and read increasing `mvcc_tx.tx_id` watermarks across `sessions.db`. [`SessionLeaseManager`](../../src/main/data/sessions/mvcc.ts) uses these as epochs. An expired lease can be replaced by a higher epoch. Renewal checks the owner and epoch, and releases can be fenced so a stale holder cannot release its successor's lease.

| Lease Kind | Default TTL | Owner / Acquisition Site | Fencing Behavior |
| --- | --- | --- | --- |
| `run` | `24 * 60 * 60_000` (24 hours) | [`SessionRuns`](../../src/main/ai/session/lifecycle/runs.ts) on `start` / `retry` | Paired with unique partial index `runs_one_running_per_session`; `runs.lease_epoch` stores the epoch and `finish()` releases with `leaseEpoch` fencing. |
| `compaction` | `5 * 60_000` (5 minutes) | [`CompactionRepo`](../../src/main/ai/session/lifecycle/compaction.ts) `beginCompaction()` | Tracked locally in `compactionLeaseEpochs`, renewable via `renewCompactionLease()`, verified via `assertFencing()` inside `acceptContextCheckpoint()`, and released fenced in `endCompaction()`. |
| `delete` | `30_000` (30 seconds) | [`SessionCrudRepo`](../../src/main/ai/session/lifecycle/session-crud.ts) `deleteSession()` | Acquired inside the delete transaction after checking idle status and absence of active compaction leases; cascades away when the session row deletes. |

## Session Journal and Tool Ledger

`sessions.db` starts at [`0001_mvcc_session_store`](../../src/main/data/sessions/migrations.ts). The migration ledger identifies each migration by its full ID. The independent migrations `0005_artifact_run_links` and `0005_auto_classification_permission` share a numeric prefix. An installation with either migration applies the missing one before `0006_retained_intent_origins`. Reopening skips applied migrations. Unknown IDs, including `0001_runtime_log` from the older `runtime_events` schema, still stop startup.

The permission migration stores retained user intents, adds decision provenance and rationale, and extends auxiliary usage records to include classifier steps. Migration `0006_retained_intent_origins` adds a branch ID and optional run ID to each intent. Older rows keep their original content and hash and remain on `main` with no inferred run. A run association lets descendants inherit intents from the visible prefix of an ancestor. Intents without a run stay local to their branch.

These [session migrations](../../src/main/data/sessions/migrations.ts) separate authorization, worker state and Code Mode from the parent run's tool ledger.

| Migration | Durable contract |
| --- | --- |
| `0007_governance_modes_and_grants` | Adds `sandbox_mode` and `approval_mode` to sessions, approval mode and grant ID to authorization decisions, and sensitivity, turn and declassification fields to `session_taint`. [`approval_grants`](../../src/main/ai/session/governance/approval-grants/store.ts) stores turn, session, workspace and global grants, including matcher, expiry, usage and revocation. Matchers can carry a canonical working directory or MCP schema digest. |
| `0008_subagent_runs_and_events` | [`subagent_runs`](../../src/main/ai/session/subagents/store.ts) links each worker to the session, branch and parent runs. It tracks budgets, history references, context mode, result and worktree state. `subagent_events` orders updates by run and sequence. `subagent_steering` tracks pending, applied and expired messages. |
| `0009_code_mode_store_and_replay` | [`code_mode_store`](../../src/main/ai/session/code-mode/store.ts) keys JSON by session, branch and key. [Store limits](../../packages/code-mode/src/ports/store.ts) bound a value to 64 KiB, a scope to 64 keys and the total to 512 KiB. `code_mode_replay_logs` links the tool call, code hash, epoch and status to a CAS log. |
| `0010_turbo_approval` | Adds `turbo` to session and worker approval modes and preserves the original mode on historical authorization decisions. |
| `0011_subagent_notices` | [Background notices](../../src/main/ai/session/subagents/store.ts) persist for new top-level background settlements when direct `SpawnAgent` or `WaitAgents` is enabled and no exit hook can filter the report. Delivery requires matching session, branch, model profile and policy. The parent acknowledges delivery when recording a model step or successful direct wait. Historical runs are not backfilled. |
| `0012_subagent_parent_wait` | Runs and events support `waiting_parent` separately from approval. Restart recovery closes interrupted waits. Saved messages remain available for review. |
| `0013_subagent_workspace_and_task_nodes` | Widens `subagent_runs.isolation_mode` to accept `shared-workspace`, adds `subagent_runs.task_node_id`, and adds `role`, `assigned_run_id`, and `isolation_mode` to `working_task_nodes` for [task graph](../../src/main/ai/session/planning/task-graph.ts) orchestration. Column additions check `PRAGMA table_info` so databases initialized before this migration upgrade idempotently. |
| `0014_subagent_assignments` | Adds `subagent_runs.assignment_id` to distinguish successive assignments on a resumed run. Historical rows keep `NULL`. Runs and events accept `needs_decision`. Pending steering on inactive runs expires. |
| `0015_subagent_run_identity` | Uses `subagent_runs.id` and `subagent_events.subagent_run_id` to identify a run. Removes the redundant worker identifier and converts saved histories to version 2 with an explicit output format and an `isolated` or `fork` context. |

The [worker loop](../../packages/coding-agent/src/agents/orchestration/execution/runner.ts) marks only the steering IDs in the prepared step as applied. Messages that arrive during preparation remain pending for a later step. Inclusion in a model request gives no guarantee that the model followed the instruction. Settlement and requeue both expire unused steering.

[`SqliteSessionStore`](../../src/main/ai/session/store/sqlite-session-store.ts) recovers parent attempts before workers. Workers in `queued`, `running`, `waiting_approval`, `waiting_parent` or `wrapping_up` become `aborted`. Recovery clears their pending approval IDs, expires pending steering and appends audit entries. Saved events remain available for review. A settled `needs_decision` run requires an explicit [resume](tools-skills-mcp.md#subagent-orchestration). Review any `waiting_merge` run separately.

### Turn admission and settlement

1. [`SessionRuns`](../../src/main/ai/session/lifecycle/runs.ts) binds a turn to input, an execution profile and a checkpoint. The database enforces unique request IDs per session, unique attempt numbers per turn and at most one running attempt per session. [`beginTurn`](../../src/main/ai/session/lifecycle/turn-coordinator.ts) consumes a queued head, marks the request and creates the execution handle in one transaction. Failure rolls back all three. A repeated request can retrieve its original receipt but cannot acquire another execution handle.
2. [`SessionEventLog`](../../src/main/ai/session/persistence/event-log.ts) appends ordered `session_nodes` linked to the branch head. [Writers](../../src/main/ai/session/persistence/event-log-writers.ts) maintain the normalized records. [Replay](../../src/main/ai/session/journal/replay.ts) rebuilds model history. The [transcript](../../src/main/ai/session/persistence/transcript-codec.ts) assembles display data separately.
3. [Steering](../../src/main/ai/session/journal/steering.ts) records corrections to an active turn. [Follow-ups](../../src/main/ai/session/journal/follow-ups.ts) queue separate turns. [Checkpoints](../../src/main/ai/session/journal/checkpoints.ts) verify coverage and source digest. Mid-turn acceptance additionally rejects any `accepted`, `started` or `unknown_pending_reconcile` tool in the session.

For a top-level call with a durable approval, [settlement](../../src/main/ai/session/lifecycle/turn-coordinator.ts) records the known result and trace even if the approval expires before settlement. The approval becomes `expired`. Both authorization witnesses remain empty on replay. A storage error rolls back the transaction, so recovery still requires review of an unsettled start.

### 7-State Tool Ledger and Explicit Crash Reconciliation

[![What blocks retry after interruption?](../diagrams/mico-durability-recovery.svg)](../diagrams/mico-durability-recovery.html)

[`SessionToolJournal`](../../src/main/ai/session/journal/tool-journal.ts) tracks every tool call in `tool_ledger` (`PRIMARY KEY (run_id, step_index, tool_call_id)`) across **7 explicit states**:

| State | Meaning & Transition |
| --- | --- |
| `accepted` | Model step persisted; tool call arguments stored in CAS (`args_blob_digest`, `args_sha256`) before dispatch. |
| `started` | Tool execution recorded (`started_seq`, `started_at`) immediately before invoking external/workspace side effects. |
| `settled` | Tool finished cleanly or errored; complete output persisted to CAS + `ArtifactHandleStore` (`result_blob_digest`, `result_handle`, `is_error`, `error_kind`, `is_permission_denied`, `duration_ms`, `settled_seq`). |
| `unknown_pending_reconcile` | Run failed, cancelled, or crashed after `started` without durable settlement (`markUnsettledAsUnknown`). Blocks automatic retry and compaction acceptance until inspected. |
| `reconciled_completed` | Explicitly resolved as completed via `reconcileToolExecution()`. |
| `reconciled_failed` | Explicitly resolved as failed via `reconcileToolExecution()`. |
| `reconciled_not_executed` | Explicitly resolved as never executed via `reconcileToolExecution()`. |

**After a crash**, startup marks running attempts interrupted, turns unsettled starts into unknown outcomes, expires pending steering, releases run leases and sweeps expired leases. [Goal recovery](../../src/main/ai/session/goals/recovery.ts) accounts for interrupted child runs and returns verifying goals to active for re-verification. [Durable approvals](../../src/main/ai/session/governance/durable-approvals/) expire stale requests.

**Before retry**, the latest attempt must be failed or interrupted and the session idle. The indexed `hasUnknown` check covers `started` and `unknown_pending_reconcile` across the turn. The host verifies settlement digests before allowing retry.

**During review**, [tool recovery](../../src/main/ai/session/journal/tool-recovery.ts) offers one pending outcome at a time, including older turns. A stale confirmation fails if the run, step or call ID has changed. [Reconciliation](../../src/main/ai/session/journal/tool-journal-reconcile.ts) updates the ledger and appends a journal node and audit entry. [Tool replay](../../src/main/ai/session/journal/tool-journal-replay.ts) uses the recorded result, note or outcome text. Resolving a call does not dispatch it.

## Session Branching, Constraints, and Context Folds

- [Branches](../../src/main/ai/session/lifecycle/branches.ts) fork from an existing node. An explicit parent must still point at the requested head. Activating or switching branches requires an idle session. The fork gets independent copies of active [constraints](../../src/main/ai/session/planning/constraints.ts) and the [task graph](../../src/main/ai/session/planning/task-graph.ts), including edges.
- [Context folds](../../src/main/ai/session/planning/folds.ts) store a summary, sequence range and retained handles. Reverting an overlay leaves the source history intact.
- [Step projections](../../src/main/ai/session/observability/projections/writer.ts) key `model_step_projections` by run and step. The [manifest](../../src/main/ai/session/observability/projections/manifest.ts) can reference CAS text and tools via `projection_blob_refs`. These snapshots explain what the model saw. Replay reads the journal.

## Normalized Diagnostics and Usage Queries

[Session diagnostics](../../src/main/ai/session/observability/diagnostics.ts) aggregate normalized step, tool, steering and checkpoint rows. Recent run summaries are bounded in count and unsampled. [Usage](../../src/main/ai/session/observability/usage.ts) groups primary and [auxiliary](../../src/main/ai/session/observability/auxiliary-usage.ts) model work by model and workspace. Auxiliary steps contribute tokens without adding primary runs.

## Auxiliary JSON Documents

Small desktop configuration and credential stores use [`JsonDocument<T>`](../../src/main/data/atomic-json.ts), which serializes mutations on a per-document promise queue against the latest committed `structuredClone` snapshot and writes via sibling temporary files (`${filePath}.${randomUUID()}.tmp`, `flag: 'wx'`) followed by explicit POSIX `chmod` (default `0o600`, ignored on Windows) and atomic `rename()`. Failed writes leave the committed in-memory snapshot intact for retry. Atomic file replacement prevents half-written files on application crashes, though it does not guarantee power-loss `fsync` durability.

| File (`userData/...`) | Owner | Limits & Hardening | Stored State |
| --- | --- | --- | --- |
| `mcp-servers.json` | [`McpServers`](../../src/main/ai/mcp/servers.ts) | **16 MiB** size cap (`16 * 1024 * 1024`) on load; `0o600` POSIX mode; fails closed on corrupt/oversized files without blocking workspace startup | Reviewed MCP server definitions, cached tool discovery catalogs, revisions, and negotiated protocol modes (synced into `catalog.db`). |
| `workspace-projects.json` | [`Workspaces`](../../src/main/ai/workspace/workspaces.ts) | `0o600` POSIX mode (default); schema `version: 1` | Registered project roots, default project ID, and archived timestamps. |
| `settings.json` | [`PreferencesStore`](../../src/main/desktop/settings/preferences.ts) | `0o600` POSIX mode (default); Zod-validated | Desktop, skills, agent policy, and workspace preferences. |
| `preferences.json` | [AppearancePreferences](../../src/main/desktop/settings/appearance.ts) | `0600` | Appearance, presets and code themes. |
| `network.json` | [SystemSettings](../../src/main/desktop/settings/system-settings.ts) | `0600` | Provider timeout settings. |
| `secrets.json` | [SecretVault](../../src/main/security/secret-vault.ts) | `0600` | Electron `safeStorage` ciphertext. |
| `tasks.json` | [TaskScheduler](../../src/main/desktop/tasks/scheduler.ts) | `0600` | Scheduled tasks and execution state. |
