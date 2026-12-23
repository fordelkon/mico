# Desktop AI Host

[Main startup](../main.ts) initializes [`SessionDatabase`](../data/sessions/database.ts), [`CatalogDatabase`](../data/catalog/database.ts)/[`CatalogStore`](../data/catalog/catalog-store.ts), models, workspaces, MCP servers, and [`Memories`](memory/index.ts) (backed by [`MemoryDatabase`](../data/memory/database.ts)), then wires them into [`SessionHost`](session/session-host.ts). Startup recovers interrupted runs and purges expired leases before [registering IPC handlers](../ipc/register.ts). Import each AI module through its `index.ts`.

| Public entry | Where to make a change |
| --- | --- |
| [SessionHost](session/index.ts) | [SQLite session operations](session/sqlite-session-store.ts), [run lifecycle](session/runs.ts), [window-scoped approvals](session/approvals.ts), [run diagnostics](session/diagnostics.ts), and [usage queries](session/usage.ts) |
| [Models](models/index.ts) | [Model discovery and profile resolution](models/models.ts), [saved provider settings](models/provider-library.ts), and [live provider reuse](models/provider-cache.ts) |
| [Workspaces](workspace/index.ts) | [Project registration, workspace selection, and skill catalog sync](workspace/workspaces.ts) into [`CatalogStore`](../data/catalog/catalog-store.ts) |
| [Memories](memory/index.ts) | [Bi-temporal MVCC records](memory/memories.ts) on [`MemoryDatabase`](../data/memory/database.ts), [recall](memory/recall.ts), and [evidence verification](memory/evidence.ts) |
| [McpServers](mcp/index.ts) | [Reviewed server settings and catalog sync](mcp/servers.ts), [connections](mcp/connection.ts), and [approved tool calls](../../../docs/architecture/session-runtime.md#mcp) |

## Execution and Durable Storage Primitives

- `SessionHost.agent` runs turns through [`@mico/coding-agent`](../../../packages/coding-agent/README.md); `SessionHost.sessions` exposes desktop session operations on the same [`SessionStore`](../../../packages/coding-agent/src/session/session-store.ts) used by the agent.
- Permission responses go through `SessionHost.respondToPermission` so only the requesting window can resolve an approval.
- Session persistence coordinates through [`MvccClock` and `SessionLeaseManager`](../data/mvcc.ts) (`mvcc_tx`, epoch-fenced `run`/`compaction`/`delete` leases) and externalizes payloads and FTS5-indexed observation handles in [`CasBlobStore` and `ArtifactHandleStore`](../data/cas-blob-store.ts).
- High-scale skill and MCP tool indexes live in [`CatalogDatabase`](../data/catalog/database.ts) and [`CatalogStore`](../data/catalog/catalog-store.ts) (`catalog.db`); persistent bi-temporal memory lives in [`MemoryDatabase`](../data/memory/database.ts) (`memory.db`, POSIX `0o600`).

## Architecture References

- [Storage and Durability](../../../docs/architecture/storage-and-durability.md) — four SQLite WAL databases, CAS blobs, MVCC leases, tool ledger, and JSON stores.
- [Desktop Host](../../../docs/architecture/desktop-host.md) — IPC boundary, window-scoped approvals, and graceful quit.
- [Tools, Skills, and MCP](../../../docs/architecture/tools-skills-mcp.md) — skill discovery, trust grading, catalog FTS5, and MCP dispatch revalidation.
- [Main AI Modules](../../../docs/design.md#main-ai-modules) — process boundaries, replay invariants, and shutdown contracts.
