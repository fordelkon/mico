# ADR-008: Hybrid BM25 retrieval and non-destructive context folding

- Status: Accepted
- Date: 2026-12-23
- Evidence: `057890a`, `42d229a`, `827e13c`, `b168bc4`

## Context

Expanding skill catalogs, MCP tool sets, and multi-thousand-record memory stores broke naive substring matching on bilingual identifiers, typos, and negative applicability clauses ("do not use for X"). Meanwhile, long exploratory turns accumulated bulky JSON logs and superseded file reads that exhausted input budgets and triggered expensive KV-cache-invalidating compactions even when raw outputs were already durable off-prompt ([ADR-005](005-prefix-immutable-context.md)).

## Decision

Standardize skill, MCP, prompt-shortlisting, and memory ranking on a zero-dependency multilingual Hybrid BM25 engine ([`hybrid-bm25.ts`](../../packages/coding-agent/src/search/hybrid-bm25.ts) and SQLite FTS5 prefiltering in [`recall.ts`](../../src/main/ai/memory/recall.ts)) combining NFKC identifier splitting, English stemming, CJK bigrams, a 20-token 2-char technical allowlist, 1-edit Damerau-Levenshtein tolerance, 40-char `1.25x` proximity boosts, dual-column negative-trigger penalties (`lambda = 1.5`), and evidence-first abstention (`abstained`, `corpusMissing`, `disambiguationHints`). Pair retrieval with a 4-stage non-destructive observation lifecycle: durable SQLite CAS handles (`ReadToolResult`), deterministic JSON/diff/grep/log crushers, sawtooth pressure eviction (`75%` / `85%`), zero-LLM superseded-exploration snipping (`snipSupersededExplorations`), model-initiated `FoldContext` overlays persisted in `context_folds`, and a protocol-aware cache-rebuild ROI gate before automatic compaction. Full contracts live in [Context and Memory](../architecture/context-and-memory.md).

## Consequences

Retrieval runs in sub-millisecond local CPU time without embedding models or external vector services, suppresses false-positive negative triggers, and lets agents stop retrying absent topics. Non-destructive folding and crushing reclaim substantial headroom while keeping durable history intact and raw evidence queryable via `ReadToolResult`, deferring full LLM compaction until positive KV-cache ROI or hard window limits apply. The design adds deterministic ranking, latch, and Responses-anchor invalidation invariants that must stay aligned across projection and compaction paths.

## Rejected alternatives

Shipping local embedding models or external vector databases was rejected because it adds heavy binary/runtime dependencies, nondeterministic recall drift, and poor exact-identifier / negative-clause precision. Mutating journal history in place during folding or eagerly invoking an LLM summarizer on every large tool output was rejected because it destroys auditability, burns extra latency/tokens, and invalidates warm prompt-cache prefixes.

## Evidence paths

[`packages/coding-agent/src/search/hybrid-bm25.ts`](../../packages/coding-agent/src/search/hybrid-bm25.ts), [`packages/coding-agent/src/context/provider-input.ts`](../../packages/coding-agent/src/context/provider-input.ts), [`packages/coding-agent/src/context/smart-crusher.ts`](../../packages/coding-agent/src/context/smart-crusher.ts), [`packages/coding-agent/src/context/log-crusher.ts`](../../packages/coding-agent/src/context/log-crusher.ts), [`packages/coding-agent/src/context/observations.ts`](../../packages/coding-agent/src/context/observations.ts), [`packages/coding-agent/src/tools/fold-context-tool.ts`](../../packages/coding-agent/src/tools/fold-context-tool.ts), [`packages/coding-agent/src/context/compaction/cut-point.ts`](../../packages/coding-agent/src/context/compaction/cut-point.ts), [`src/main/ai/memory/recall.ts`](../../src/main/ai/memory/recall.ts), [`src/main/data/cas-blob-store.ts`](../../src/main/data/cas-blob-store.ts).
