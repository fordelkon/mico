# Architecture Decision Records

[简体中文](README.zh-CN.md)

Start with the boundary you plan to change. Each decision points to its implementation and the commits that introduced or materially changed it.

| ADR | Decision | Status | Primary views |
| --- | --- | --- | --- |
| [ADR-001](001-typed-ipc-boundary.md) | Use schema-driven IPC as the only renderer-to-main boundary | Accepted | [Desktop Host](../architecture/desktop-host.md) |
| [ADR-002](002-durable-journal-replay.md) | Persist intent and settlements for replayable turns | Accepted | [Storage and Durability](../architecture/storage-and-durability.md), [Session Runtime](../architecture/session-runtime.md) |
| [ADR-003](003-layered-agent-host.md) | Share turn execution and inject desktop storage and policy | Accepted | [Layered Harness](../architecture/layered-harness.md) |
| [ADR-004](004-provider-normalization.md) | Normalize provider protocols behind bounded negotiation | Accepted | [Provider Protocols](../architecture/provider-protocols.md) |
| [ADR-005](005-prefix-immutable-context.md) | Keep a stable context prefix and compact only at safe checkpoints | Accepted | [Context and Memory](../architecture/context-and-memory.md), [Session Runtime](../architecture/session-runtime.md) |
| [ADR-006](006-side-effect-governance.md) | Gate external side effects with host-owned approval and revalidation | Accepted | [Tools, Skills, and MCP](../architecture/tools-skills-mcp.md), [Desktop Host](../architecture/desktop-host.md) |
| [ADR-007](007-sqlite-mvcc-cas-storage.md) | Back sessions, memory, providers, and catalogs with MVCC SQLite and CAS blobs | Accepted | [Storage and Durability](../architecture/storage-and-durability.md) |
| [ADR-008](008-hybrid-retrieval-and-context-folding.md) | Combine hybrid BM25 retrieval with non-destructive context folding | Accepted | [Context and Memory](../architecture/context-and-memory.md), [Tools, Skills, and MCP](../architecture/tools-skills-mcp.md) |
| [ADR-009](009-formal-tla-protocol-verification.md) | Colocate executable TLA+ protocol models beside owners and verify them in CI | Accepted | [Evaluation and Verification](../architecture/evaluation-and-verification.md) |
| [ADR-010](010-minimal-agent-kernel-and-plugins.md) | Separate a 6-concept agent kernel from five composable `@mico/plugin-*` packages | Superseded by [ADR-011](011-unified-coding-agent-and-code-mode.md) | [Layered Harness](../architecture/layered-harness.md) |
| [ADR-011](011-unified-coding-agent-and-code-mode.md) | Converge onto 7 packages with standalone `@mico/code-mode` below a unified `@mico/coding-agent` | Accepted | [Layered Harness](../architecture/layered-harness.md), [Tools, Skills, and MCP](../architecture/tools-skills-mcp.md) |

## Record format

Each ADR states the context, decision, status, consequences, rejected alternatives, and evidence. A later decision that reverses one of these records must mark the old record as superseded instead of deleting its history.
