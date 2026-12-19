# TLA-ts state models

The repository keeps small, independent state models under `packages/*/models`. They check invariants that otherwise require long abstract sequence tests.

| Model | Invariants | Runtime tests that remain necessary |
| --- | --- | --- |
| `coding-agent/models/DelegateResearch.tla` + `.cfg` | Per-turn worker budget, settlement accounting, abort draining | Provider streams, permissions, cancellation and report bounds |
| `agent-core/models/ModelStepRetry.tla` + `.cfg` | Attempt bound, retry-after ceiling, no retry after output, abort terminality | Provider error classification, partial streams and fake-timer scheduling |
| `coding-agent/models/FileMutationQueue.tla` + `.cfg` | Per-key FIFO progress, one active mutation per key, settled tails after success or failure | Canonical path resolution, symlinks, case behavior and real filesystem effects |

The next candidates are `RepeatedToolFailures`, steering/follow-up queue algebra, and `SessionTree` parent/LCA structure. Their protocol, persistence and payload tests stay in place until a model is wired into CI and covers the same contract.

The project pins `tla` in `devDependencies`. Run `pnpm verify:tla` to check all native TLA+ specs. Each `.cfg` file supplies the finite constants and invariant list for its neighboring `.tla` module. TLA-ts checks state transitions and does not provide the runtime worker scheduler.
