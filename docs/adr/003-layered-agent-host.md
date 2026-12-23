# ADR-003: Layered agent host

- Status: Accepted
- Date: 2026-12-18
- Evidence: `e374d79`, `0cd0807`, `fb9e35e`

## Context

Desktop turns need SQLite durability, window-scoped approvals and shutdown coordination. Headless agents and deterministic tests need the same model and tool behavior without Electron or ambient desktop state. Keeping all behavior in the main process made reuse and testing expensive.

## Decision

Keep provider adapters, the policy-free model loop and environment-neutral coding-agent harnesses in workspace packages. Compose them in a durable L4 desktop host that supplies persistence, models, approvals, memory and MCP. Enforce the package dependency direction with architecture lint rules.

## Consequences

The same execution substrate serves desktop, headless and test hosts. Boundaries are testable and changes to storage or UI do not have to leak into the model loop. The package graph and public contracts create additional seams that must remain stable.

## Rejected alternatives

A single desktop-specific agent implementation was rejected because it prevented deterministic harnesses and made host concerns inseparable from execution policy. Duplicating the loop for headless use was rejected because behavior would diverge.

## Evidence paths

[`packages/ai-providers/`](../../packages/ai-providers/), [`packages/agent-core/`](../../packages/agent-core/), [`packages/coding-agent/src/runtime/`](../../packages/coding-agent/src/runtime/), [`packages/coding-agent/src/harness/`](../../packages/coding-agent/src/harness/), [`src/main/ai/session/session-host.ts`](../../src/main/ai/session/session-host.ts), [`scripts/lint/architecture.mjs`](../../scripts/lint/architecture.mjs).
