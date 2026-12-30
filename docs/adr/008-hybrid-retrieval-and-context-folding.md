# ADR-008: Hybrid BM25 retrieval and non-destructive context folding

[简体中文](008-hybrid-retrieval-and-context-folding.zh-CN.md) · [Context and memory](../architecture/context-and-memory.md)

- Status: Accepted
- Date: 2026-12-23
- Evidence: `057890a`, `42d229a`, `827e13c`, `b168bc4`, `ec092bc`, `163a4d3`, `ba7d2ff`

## Context

Substring matching misses bilingual identifiers and typos. It can even rank a skill because its description explicitly excludes the user's topic. Repeated reads and long logs also consume the model's input budget.

## Decision

Use hybrid BM25 for skill and MCP discovery. Score positive and exclusion terms separately, favor exact identifiers and abstain on insufficient evidence. Memory uses a separate ranking path with snapshot visibility, evidence drift and bounded recall slots. Reduce projected observations and fold completed explorations while retaining available artifacts by handle. Check the [summary boundary](005-prefix-immutable-context.md) and estimated cache rebuild cost before soft compaction.

Exclude RunCode calls marked as workspace mutations from automatically discovered exploration spans. Keep spilled results addressable through observation handles.

## Consequences

Search runs locally. Agents can retrieve retained evidence with `ReadToolResult`. Shrinking a prefix requires invalidating stale continuation anchors, and a current-head search index cannot faithfully answer every historical query.

## Rejected alternatives

An external vector service adds a dependency for local queries. Mutating stored history during folding would remove evidence needed for audit and replay. Summarizing every large result would add model calls even when a bounded preview is enough.

## Evidence paths

[`hybrid-bm25.ts`](../../packages/coding-agent/src/search/hybrid-bm25.ts) · [`slot-selector.ts`](../../src/main/ai/memory/recall/slot-selector.ts) · [`scorer.ts`](../../src/main/ai/memory/recall/scorer.ts) · [`TurnObservations`](../../packages/coding-agent/src/context/observations/observations.ts) · [`compression`](../../packages/coding-agent/src/context/compression/) · [`FoldContext`](../../packages/coding-agent/src/tools/fold-context-tool.ts) · [`folds-repo.ts`](../../src/main/ai/session/stores/folds-repo.ts) · [`economics.ts`](../../packages/coding-agent/src/context/compaction/economics.ts) · [`computeFoldableSpans`](../../packages/coding-agent/src/context/observations/foldable-spans.ts)
