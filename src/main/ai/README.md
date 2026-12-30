# Desktop AI host

[简体中文](README.zh-CN.md)

[Main startup](../main.ts) resolves [paths](../desktop/paths.ts), initializes storage and services, then constructs [`SessionHost`](session/session-host.ts). Before [IPC registration](../ipc/register.ts), it recovers interrupted parent runs, workers and active goals and expires stale approvals. Shutdown drains the agent before closing the databases.

Import each domain through its `index.ts`. Within `src/main/ai`, `session` composes the other domains and supplies storage and [turn policy](session/agent-policy.ts) to `CodingAgent` from [`@mico/agent-runtime`](../../../packages/agent-runtime/README.md). Main owns persistence and [`@mico/protocol`](../../../packages/protocol/src/index.ts) owns transport types. `memory`, `workspace` and `mcp` use [`@mico/plugin-knowledge`](../../../packages/plugin-knowledge/README.md) and [kernel primitives](../../../packages/coding-agent/src/primitives.ts) directly, without loading the assembled runtime.

| Change | Start here | Follow through |
| --- | --- | --- |
| Turn admission, retry or recovery | [Sessions](session/index.ts) → [SQLite store](session/sqlite-session-store.ts) | [Runs](session/runs.ts), [replay](session/journal/replay.ts), [unknown tool outcomes](session/tool-recovery.ts) |
| Session actions, branch or compaction | [Actions](session/session-actions.ts) | [Domain repositories](session/stores/), [verified checkpoints](session/journal/checkpoints.ts) |
| Tool policy or permission prompts | [Per-turn policy](session/agent-policy.ts) | [Window ownership](session/approvals.ts), [durable approvals](session/durable-approvals/), [authorization and taint](session/authorization-ledger.ts) |
| Sandbox modes and durable grants | [Policy](session/agent-policy.ts) | [Grant repository](session/stores/approval-grants-repo.ts), [grant management and containment status](session/session-host.ts) |
| Subagents and worktrees | [Worker store](session/stores/subagent-runs-repo.ts) | [Orchestration](../../../packages/plugin-subagents/src/orchestration/), [worktree manager](session/worktree-manager.ts) |
| Code Mode | [Branch store and replay](session/stores/code-mode-repo.ts) | [RunCode](../../../packages/plugin-code-mode/src/tools/run-code-tool.ts), [nested calls](../../../packages/plugin-code-mode/src/nested-runner.ts) |
| Run inspection or accounting | [Diagnostics](session/diagnostics.ts) | [Step projections](session/context-projections/), [auxiliary model usage](session/auxiliary-usage.ts), [global usage](session/usage.ts) |
| Model selection or provider edits | [Models](models/index.ts) | [Provider library](models/provider-library.ts), [codec](models/provider-library-codec.ts), [live cache](models/provider-cache.ts) |
| Project selection or skills | [Workspaces](workspace/index.ts) | [Inspector](workspace/inspector/), [skill manager](workspace/skill-manager.ts), [importer](workspace/skill-importer.ts) |
| Persistent memory | [Memories](memory/index.ts) | [Turn snapshot](memory/context-snapshot.ts), [recall](memory/recall/), [writes](memory/mutations.ts), [evidence](memory/evidence.ts) |
| MCP discovery or dispatch | [Servers](mcp/index.ts) | [Catalog](mcp/catalog.ts), [pool](mcp/pool.ts), [revalidation](mcp/revalidation.ts), [transport](mcp/connection.ts) |

`SessionHost.agent` is the shared `CodingAgent` instance. `SessionHost.sessions` exposes a subset of the same SQLite store to desktop callers. Route approval responses through `SessionHost.respondToPermission` so the requesting window retains ownership. Scheduled read-only turns cannot resolve interactive approvals.

[Desktop host](../../../docs/architecture/desktop-host.md) · [Storage and recovery](../../../docs/architecture/storage-and-durability.md) · [Context and memory](../../../docs/architecture/context-and-memory.md) · [Tools and MCP](../../../docs/architecture/tools-skills-mcp.md)
