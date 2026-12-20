# TLA-ts state models

The repository keeps small, independent state models under `packages/*/models`. They check invariants that otherwise require long abstract sequence tests.

| Model | Invariants | Runtime tests that remain necessary |
| --- | --- | --- |
| `coding-agent/models/DelegateResearch.tla` + `.cfg` | Per-turn worker budget, settlement accounting, abort draining | Provider streams, permissions, cancellation and report bounds |
| `agent-core/models/ModelStepRetry.tla` + `.cfg` | Attempt bound, retry-after ceiling, no retry after output, abort terminality | Provider error classification, partial streams and fake-timer scheduling |
| `coding-agent/models/FileMutationQueue.tla` + `.cfg` | Per-key FIFO progress, one active mutation per key, settled tails after success or failure | Canonical path resolution, symlinks, case behavior and real filesystem effects |
| `agent-core/models/RepeatedToolFailures.tla` + `.cfg` | Consecutive failure thresholds, sliding-window oscillation, target-scoped clearing and monotone tool withdrawal | Provider tool/result pairing, exact target extraction and user-facing recovery prompts |
| `coding-agent/models/SteeringQueue.tla` + `.cfg` | FIFO pending receipts, idempotent duplicate delivery, prefix-only application and terminal expiry | SQLite event persistence, request validation and renderer delivery |
| `coding-agent/models/FollowUpQueue.tla` + `.cfg` | Bounded ordered queue, idempotent add, adjacent swap and head-checked consumption | SQLite transactions, request identity and cross-process follow-up UI |
| `coding-agent/models/SessionTree.tla` + `.cfg` | Parent existence, acyclic branches, valid leaves and chronological LCA differences | Message payloads, JSONL parsing, compaction replay and provider metadata |
| `coding-agent/models/DurableJournal.tla` + `.cfg` | Accepted-call ordering, start/settle inclusion, terminal write exclusion and unknown-outcome retry gate | SQLite transactions, payload digests, crash recovery and provider/tool effects |

The models intentionally keep external effects symbolic. Their invariants are safety checks over finite state transitions. Runtime, persistence, provider, filesystem and end-to-end tests remain the owners of asynchronous scheduling and external effects.

The project pins `tla` in `devDependencies`. Run `pnpm verify:tla` to discover and check every `.tla` file under `packages/*/models` with a neighboring `.cfg` file. The app coverage job in `.github/workflows/test.yml` runs this command for pull requests, main pushes and release validation, sharing its dependency installation with the application tests. TLA-ts checks state transitions and does not provide the runtime worker scheduler or fairness guarantees.
