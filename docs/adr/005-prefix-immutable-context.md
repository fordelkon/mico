# ADR-005: Prefix-immutable context and safe compaction

[简体中文](005-prefix-immutable-context.zh-CN.md) · [Context and memory](../architecture/context-and-memory.md)

- Status: Accepted
- Date: 2026-12-17
- Evidence: `025e622`, `e5bbe94`, `e51a3c4`, `057890a`, `ec092bc`, `35537f5`

## Context

Long coding sessions exceed model input budgets. Arbitrary truncation can split tool exchanges, remove project constraints or invalidate a provider cache prefix. Retries also need a stable view of the context that was admitted.

## Decision

Construct the static prefix once per attempt and admit optional references in a stable order. Insert new scoped guidance after tool exchanges. [Observation reduction](008-hybrid-retrieval-and-context-folding.md) can change projected history, so invalidate incompatible provider continuation IDs. Summarize at safe boundaries and verify the source before advancing a durable checkpoint.

Capture the parent prefix for a compatible subagent fork before appending the transient runtime meter. A worker can compact its own history without advancing the parent checkpoint.

## Consequences

Stable inputs can reuse a provider cache. Safe cuts keep tool calls and results paired. Working history can shrink mid-turn while durable coverage advances only through eligible completed turns.

## Rejected alternatives

Dropping messages solely by token count can orphan tool results. Rebuilding the prefix after every observation reduces reuse and makes retries harder to compare.

## Evidence paths

[`ring-assembly.ts`](../../packages/coding-agent/src/runtime/context/ring-assembly.ts) · [`optional-references.ts`](../../packages/coding-agent/src/runtime/context/optional-references.ts) · [`step-preparer.ts`](../../packages/coding-agent/src/runtime/step/preparer.ts) · [`replay-anchors.ts`](../../packages/coding-agent/src/context/replay/replay-anchors.ts) · [`compactor.ts`](../../packages/coding-agent/src/runtime/compaction/compactor.ts) · [`CompactionRepo`](../../src/main/ai/session/stores/compaction-repo.ts) · [`CompactionTurnAdmission.tla`](../../packages/coding-agent/models/CompactionTurnAdmission.tla) · [`compaction.ts`](../../packages/coding-agent/src/agents/orchestration/policies/compaction.ts)
