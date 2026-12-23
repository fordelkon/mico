# ADR-006: Host-owned side-effect governance

- Status: Accepted
- Date: 2026-12-17
- Evidence: `1b78bc2`, `f58a243`, `6b2c54e`, `63d936d`, `827e13c`, `42d229a`

## Context

Tools can read or mutate project files, start processes and call reviewed MCP services. Memory writes also become durable inputs to future turns. The model must be able to propose work without becoming the authority that grants access.

## Decision

Keep permission policy, approvals, path containment, target revalidation and execution in host-owned services. Bind approval responses to the requesting window. Verify reviewed MCP definitions again before dispatch, pool only revision-pinned connections, and protect memory writes with anti-poisoning and evidence checks.

Evolution (`827e13c`, `42d229a`): Memory writes now enforce host-stamped provenance and taint hardening over bi-temporal MVCC SQLite (`MemoryStoreMvcc.tla`), and MCP pooling adds warm TTL and `catalogDirty` revalidation (`McpCallRevalidation.tla`) alongside skill trust grading.

## Consequences

External effects have an explicit review path and can fail closed when a hook, path check, connection or evidence check is invalid. Approval latency and state-management complexity increase, and the host must keep authorization and execution snapshots aligned.

## Rejected alternatives

Model-selected endpoints and direct renderer filesystem access were rejected because they move authority across trust boundaries. A single approval at discovery time was rejected because targets and reviewed definitions can change before dispatch.

## Evidence paths

[`packages/coding-agent/src/tools/`](../../packages/coding-agent/src/tools/), [`packages/coding-agent/src/skills/trust.ts`](../../packages/coding-agent/src/skills/trust.ts), [`src/main/ai/session/approvals.ts`](../../src/main/ai/session/approvals.ts), [`src/main/ai/mcp/servers.ts`](../../src/main/ai/mcp/servers.ts), [`src/main/ai/mcp/models/McpCallRevalidation.tla`](../../src/main/ai/mcp/models/McpCallRevalidation.tla), [`src/main/ai/memory/memories.ts`](../../src/main/ai/memory/memories.ts), [`src/main/ai/memory/models/MemoryStoreMvcc.tla`](../../src/main/ai/memory/models/MemoryStoreMvcc.tla), [`src/main/ipc/renderer-sender-gate.ts`](../../src/main/ipc/renderer-sender-gate.ts).
