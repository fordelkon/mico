# ADR-003: Layered agent host

[简体中文](003-layered-agent-host.zh-CN.md) · [Layered harness](../architecture/layered-harness.md)

- Status: Accepted
- Date: 2026-12-18
- Evidence: `e374d79`, `0cd0807`, `fb9e35e`, `0394c8b`, `ec092bc`, `4c3b914`

## Context

Desktop turns need SQLite durability, window-scoped approvals and shutdown coordination. Headless agents and deterministic tests need the same model and tool behavior without Electron or ambient desktop state. Keeping all behavior in the main process made reuse and testing expensive.

## Decision

Keep the provider adapters and policy-free model loop independent of Node and Electron. The Node-only coding agent accepts storage and policy through ports. Desktop `SessionHost` constructs `CodingAgent` with a SQLite store. Headless `createAgentSession` adapts the same runtime directly to `AgentSession` with in-memory storage and optional JSONL history. Evaluation consumes the public session factory from a separate package.

## Consequences

One implementation governs admission, tool execution and compaction. Host-specific persistence and approval still need separate tests. For example, the headless factory declines approval requests by default, while the test helper auto-approves by default in its temporary workspace.

## Rejected alternatives

A single desktop-specific agent implementation was rejected because it prevented deterministic harnesses and made host concerns inseparable from execution policy. Duplicating the loop for headless use was rejected because behavior would diverge.

## Evidence paths

[`SessionHost`](../../src/main/ai/session/session-host.ts) · [`CodingAgent`](../../packages/agent-runtime/src/runtime/coding-agent.ts) · [`createAgentSession`](../../packages/agent-runtime/src/presets/create-agent-session.ts) · [`AgentSession`](../../packages/agent-runtime/src/runtime/agent-session.ts) · [`SessionStore`](../../packages/agent-runtime/src/ports/index.ts) · [`createTestHarness`](../../packages/agent-runtime/src/testing.ts) · [`architecture/process-imports`](../../scripts/lint/architecture.mjs)
