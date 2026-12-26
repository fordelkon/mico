# ADR-009: Formal TLA+ protocol verification

[简体中文](009-formal-tla-protocol-verification.zh-CN.md)

- Status: Accepted
- Date: 2026-12-23
- Evidence: `e0d2df5`, `b14c06e`, `3248574`, `827e13c`, `42d229a`, `8fba26e`

## Context

Mico coordinates concurrent state machines across turn admission, retry loops, durable journaling, MVCC memory commits, file mutation queues, follow-up and steering queues, window-scoped approvals, and pooled MCP revalidation. Unit and integration tests exercise chosen schedules, but they miss rare interleavings across cancellation, crashes, stale approvals, and revision races.

## Decision

Colocate executable `.tla` and `.cfg` pairs beside each protocol owner. The [model inventory](../architecture/evaluation-and-verification.md#formal-verification-tla) lists bounded properties and runtime checks. [CI](../../.github/workflows/ci.yml) runs `pnpm verify:tla` in the formal and offline job. The [runner](../../scripts/formal/verify-tla.mjs) discovers the pairs, checks them concurrently and rejects missing configurations, warnings, nonzero exits or missing completion markers.

## Consequences

Bounded exhaustive state-space checking catches race conditions, deadlocks, and invariant violations before code ships, and colocation keeps specs coupled to protocol changes during review. Maintaining models alongside code adds review effort, and bounded TLC configurations verify protocol logic rather than TypeScript implementation fidelity, so models complement rather than replace unit and E2E tests.

## Rejected alternatives

Relying solely on randomized or integration tests was rejected because crash and multi-window interleavings remain easy to miss. Storing specs in a central detached directory was rejected because specs drift rapidly when separated from their owning modules.

## Evidence paths

[`scripts/formal/verify-tla.mjs`](../../scripts/formal/verify-tla.mjs), [`packages/agent-core/models/`](../../packages/agent-core/models/), [`packages/coding-agent/models/`](../../packages/coding-agent/models/), [`src/main/ai/mcp/models/McpCallRevalidation.tla`](../../src/main/ai/mcp/models/McpCallRevalidation.tla), [`src/main/ai/memory/models/MemoryStoreMvcc.tla`](../../src/main/ai/memory/models/MemoryStoreMvcc.tla), [`src/main/ai/session/models/ApprovalSenderLifecycle.tla`](../../src/main/ai/session/models/ApprovalSenderLifecycle.tla), [Evaluation and Verification](../architecture/evaluation-and-verification.md).
