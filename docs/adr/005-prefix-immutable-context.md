# ADR-005: Prefix-immutable context and safe compaction

- Status: Accepted
- Date: 2026-12-17
- Evidence: `025e622`, `e5bbe94`, `e51a3c4`

## Context

Long coding sessions exceed model input budgets. Arbitrary truncation can split tool exchanges, remove project constraints or invalidate a provider cache prefix. Retries also need a stable view of the context that was admitted.

## Decision

Pin the Ring-1 static prefix and latch step-specific dynamic references. Keep the accepted prefix immutable across a turn. Compact only from a verified checkpoint at a safe cut point that preserves tool-call/result pairs. Reuse a bounded hot-cache summary path and retain explicit file-operation and constraint sections.

## Consequences

Multi-turn requests are more reproducible and can reuse cached prefixes. Compaction preserves critical constraints and avoids orphaned tool results. The projection and eviction rules are more complex, and later observations can only shrink under the established monotonic policy.

## Rejected alternatives

Token-count truncation from the newest message was rejected because it can create invalid tool history. Rebuilding the entire prompt after every observation was rejected because it destroys cache stability and makes retries harder to compare.

## Evidence paths

`packages/coding-agent/src/context/`, `packages/coding-agent/src/runtime/compaction/`, `src/main/ai/session/journal/checkpoints.ts`, `packages/coding-agent/src/harness/compaction.ts`.
