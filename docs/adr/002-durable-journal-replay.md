# ADR-002: Durable journal and replay

[简体中文](002-durable-journal-replay.zh-CN.md) · [Storage and durability](../architecture/storage-and-durability.md)

- Status: Accepted
- Date: 2026-12-18
- Evidence: `2aee22e`, `e28a3e6`, `f4d0cc3`, `c086952`, `b168bc4`, `163a4d3`, `40713a3`

## Context

Model steps and tools can be interrupted by cancellation, renderer loss, process failure or provider errors. Repeating a tool after a crash can duplicate an external side effect. Display state also needs to remain useful while the provider stream is still active.

## Decision

Pin a turn to its source checkpoint and execution profile. Append ordered journal nodes and track tool intent, starts and settlements in the normalized [session store](007-sqlite-mvcc-cas-storage.md). Publish final outcomes after settlement. Startup marks interrupted attempts and identifies tools that started without a durable result. Retry must wait for explicit reconciliation of those calls.

Track subagent activity independently. Startup aborts active workers and expires their pending steering. A worktree awaiting merge keeps its review state.

## Consequences

Replay preserves call order and uses recorded outcomes. Reviewing a pending call requires matching the run, step and tool call IDs. Operators must determine whether the external action took effect when no result was recorded.

## Rejected alternatives

A visible transcript loses intent, partial work and integrity metadata. Repeating the whole turn can duplicate completed tools.

## Evidence paths

[`SessionRuns`](../../src/main/ai/session/runs.ts) · [`SessionEventLog`](../../src/main/ai/session/journal/event-log.ts) · [`SessionToolJournal`](../../src/main/ai/session/journal/tool-journal.ts) · [`SessionCheckpoints`](../../src/main/ai/session/journal/checkpoints.ts) · [`manageToolRecovery`](../../src/main/ai/session/tool-recovery.ts) · [`tool-journal-reconcile.ts`](../../src/main/ai/session/journal/tool-journal-reconcile.ts) · [`tool-journal-replay.ts`](../../src/main/ai/session/journal/tool-journal-replay.ts) · [`DurableJournal.tla`](../../packages/coding-agent/models/DurableJournal.tla) · [`SubagentRunsRepo`](../../src/main/ai/session/stores/subagent-runs-repo.ts)

