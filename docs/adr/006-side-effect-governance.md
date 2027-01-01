# ADR-006: Host-owned side-effect governance

[简体中文](006-side-effect-governance.zh-CN.md) · [Tools, skills, and MCP](../architecture/tools-skills-mcp.md)

- Status: Accepted
- Date: 2026-12-17
- Evidence: `1b78bc2`, `f58a243`, `6b2c54e`, `63d936d`, `827e13c`, `42d229a`, `ec092bc`, `163a4d3`, `739abe3`, `ba7d2ff`

## Context

Tools can read or mutate project files, start processes and call reviewed MCP services. Memory writes also become durable inputs to future turns. The model must be able to propose work without becoming the authority that grants access.

## Decision

The host supplies policy, approvals and execution services. Bind interactive decisions to the requesting window and record decision provenance. Revalidate file targets after approval and MCP definitions before dispatch. Preserve session taint across compaction and enforce host-stamped provenance on memory writes.

Keep the requested sandbox scope independent from the approval strategy. Check actual OS containment before directly approving standard commands in Turbo mode. Apply governance to nested RunCode calls, and bound child registries by the parent permissions.

## Consequences

Eligible calls can use session rules, durable grants or an optional classifier. A hook requiring confirmation bypasses these paths. Authorization and dispatch must agree on the target even when settings change during review.

## Rejected alternatives

Model-selected endpoints and direct renderer filesystem access move authority across trust boundaries. Discovery alone cannot authorize later calls because the reviewed server or tool may change.

## Evidence paths

[`authorizeTool`](../../packages/coding-agent/src/governance/authorization/evaluator.ts) · [`taint-trifecta.ts`](../../packages/coding-agent/src/runtime/guards/taint-trifecta.ts) · [`ToolApprovals`](../../src/main/ai/session/approvals.ts) · [`AuthorizationLedger`](../../src/main/ai/session/authorization-ledger.ts) · [`revalidation.ts`](../../src/main/ai/mcp/revalidation.ts) · [`governance.ts`](../../packages/coding-agent/src/knowledge/memory/governance.ts) · [`McpCallRevalidation.tla`](../../src/main/ai/mcp/models/McpCallRevalidation.tla) · [`MemoryStoreMvcc.tla`](../../src/main/ai/memory/models/MemoryStoreMvcc.tla) · [`canAutoApprove`](../../packages/coding-agent/src/governance/authorization/permission-policy.ts)
