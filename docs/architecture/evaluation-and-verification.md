# Evaluation, Formal Verification & Benchmarks

[简体中文](evaluation-and-verification.zh-CN.md) · [Architecture hub](README.md) · [Layered harness](layered-harness.md) · [Interactive explorer](../diagrams/harness-explorer.html) · [Session runtime](session-runtime.md) · [Testing principles](../testing.md)

Start with formal state-model verification and offline context checks. Run live probes when you need to observe model choices, then use paired coding tasks to assess end-to-end changes. The [eval CLI](../../scripts/eval/run.mjs) defaults to a **billable** `baseline-diagnostic` on both protocols when `--suite` is omitted.

## Formal Verification (TLA+)

Run `pnpm verify:tla` at the repository root. The [verification script](../../scripts/formal/verify-tla.mjs) uses the pinned `tla` dependency, recursively discovers every `*.tla` model under `packages/` and `src/` (skipping `node_modules`, `dist`, and `out`), and requires a matching `.cfg` beside each `.tla` file. It runs models concurrently across workers (default `min(4, availableParallelism())`, overridable via `TLA_CONCURRENCY`), buffers per-model output, prints a one-line summary of distinct/generated states, search depth, and elapsed time on success (or full TLC output when `TLA_VERBOSE=1`), and dumps full buffered counterexamples and diagnostics on failure. It exits nonzero if no models are found, a `.cfg` is missing, SANY/TLC emits any warning, `Model checking completed. No error has been found.` is absent, or any check fails. The [app CI workflow](../../.github/workflows/test.yml) runs all **12 TLA+ models** after coverage passes.

The models exhaustively check safety invariants, transition action properties (`[][A]_vars`), deadlock freedom (`CHECK_DEADLOCK TRUE`), and bounded temporal liveness (`~>` / `<>` under weak fairness `WF_vars`) over finite state transitions. External effects and OS/JS scheduler fairness remain symbolic, so formal checks complement rather than replace the runtime suites below.

### Agent core models (`packages/agent-core/models/`, 2 models)

| Model | Verified invariants & properties | Runtime checks still needed |
| --- | --- | --- |
| [ModelStepRetry](../../packages/agent-core/models/ModelStepRetry.tla) | Shared multi-step retry budget, nondeterministic retry-after ceiling, no retry after output/non-retryable failure/abort, monotone retries, and eventual settlement (`WF_vars`) | Provider error classification, partial streams, and timers |
| [RepeatedToolFailures](../../packages/agent-core/models/RepeatedToolFailures.tla) | Consecutive failures, sliding-window oscillation (`WindowSize > StopAfter`), mixed-batch per-target purging, incremental count-map consistency, and monotone withdrawal | Tool pairing, target extraction, and recovery prompts |

### Coding agent models (`packages/coding-agent/models/`, 7 models)

| Model | Verified invariants & properties | Runtime checks still needed |
| --- | --- | --- |
| [CompactionTurnAdmission](../../packages/coding-agent/models/CompactionTurnAdmission.tla) | Mutual exclusion across manual compaction, turns, and session deletion; no contradictory checkpoint/notice outcomes; checkpoint integrity under unknown outcomes, abort, and profile drift; auto-compaction circuit breaker; immutable per-turn checkpoint pins across retries; and gate release liveness (`WF_vars`) | Summarizer chunking, token estimation, SQLite locking, and shutdown drain |
| [DelegateResearch](../../packages/coding-agent/models/DelegateResearch.tla) | Per-worker states, turn budget and batch boundaries, individual worker timeouts, no progress or starts after abort, full worker draining before batch return, and abort drain liveness (`WF_vars`) | Streaming, permissions, cancellation, and report size |
| [DurableJournal](../../packages/coding-agent/models/DurableJournal.tla) | Accepted-call ordering (including unstarted denied/invalid settlements), turn-wide unknown outcomes blocking retry, monotone event sequence, no writes after termination, and completion only when settled | SQLite transactions, digests, crash recovery, and external effects |
| [FileMutationQueue](../../packages/coding-agent/models/FileMutationQueue.tla) | Tail-pointer promise chain mutual exclusion, FIFO per key, quiescent map cleanup without leaks, and queued-task completion liveness (`WF_vars`) | Canonical paths, links, case handling, and disk writes |
| [FollowUpQueue](../../packages/coding-agent/models/FollowUpQueue.tla) | Two-phase head preview and transactional commit, stale-head rejection, or rollback across interleaved edits, removals, and adjacent swaps; monotone acceptance and snapshot-matched consumption | SQLite transactions, request identity, and cross-process UI |
| [SessionTree](../../packages/coding-agent/models/SessionTree.tla) | Referential integrity across `message`, `compaction` (`firstKeptEntryId`), `context_edit` (`targetId`), and cascading rollbacks; acyclicity; and unique parent-walk LCA over all node pairs | Message data, JSONL parsing, compaction replay, and provider metadata |
| [SteeringQueue](../../packages/coding-agent/models/SteeringQueue.tla) | Two-phase snapshot and prefix-batch application across interleaved arrivals, pre-/post-applied duplicate idempotency vs conflict rejection, monotone applied prefix, no writes after run end, and snapshot resolution (`WF_vars`) | SQLite events, request validation, and renderer delivery |

### Desktop host models (`src/main/ai/{session,mcp,memory}/models/`, 3 models)

| Model | Verified invariants & properties | Runtime checks still needed |
| --- | --- | --- |
| [ApprovalSenderLifecycle](../../src/main/ai/session/models/ApprovalSenderLifecycle.tla) | Two-window isolation (`NoCrossWindowInterference`), fail-closed approval (`FailClosedApproval`) on denial/abort/emit failure, `SingleTerminalEvent`, `SettledCommitIrreversible` against late cancellation/teardown, `NoLeakedPendingApprovals`, and `TurnsEventuallyFinish` (`WF_vars`) | Electron `WebContents` events, IPC preload wiring, and renderer stream state |
| [McpCallRevalidation](../../src/main/ai/mcp/models/McpCallRevalidation.tla) | 60-second warm-TTL (`DEFAULT_CATALOG_TTL_MS = 60_000`) fast-path for clean non-destructive calls (`warm ∧ verified ∧ !poolCatalogDirty ∧ !poolTtlExpired`) vs mandatory live `readCatalog` revalidation for destructive, cold, dirty (`notifications/tools/list_changed`), or expired calls; checks `SingleFlightTransport`, `AtMostOnceSideEffect`, `DiscoverySaveConsistency`, `ShutdownClosesAllPooled`, `NoStaleDispatch`, `NoWarmBypassWhenDirtyOrExpired`, `NoRetryAfterDispatch`, `ReconnectOnlyWhenWarmAndUndispatched`, `QueuedCallersNeverDeadlock`, and `CloseClosesAllPooled` (`WF_vars`) | Stdio/HTTP transports, JSON-RPC framing, schema validation, and Presenter output redaction |
| [MemoryStoreMvcc](../../src/main/ai/memory/models/MemoryStoreMvcc.tla) | Bi-temporal `Remember` / `Forget` / non-destructive `Rollback` and pinned turn snapshots (`OpenTurnSnapshot` / `CloseTurnSnapshot`); checks `UniqueActiveVersionPerKey`, `SnapshotIsolation`, `AcyclicSupersededBy`, `StrictlyMonotonicCommitSeq`, `CasRevisionExclusion`, `TombstoneRejectedFingerprintGuard`, and `ImmutableVersions` | SQLite WAL/FTS5 queries, host provenance/taint enforcement, and evidence staleness checks |

## Offline context evaluation

Run these from the repository root. Neither suite needs credentials or contacts a model or MCP server.

```sh
pnpm eval --suite context-offline --out-dir test-results/context
pnpm eval --suite subsystem-offline --out-dir test-results/subsystem
pnpm eval --suite harness-lint --out-dir test-results/harness-lint
pnpm eval --suite negative-control
```

Additional zero-cost offline runners cover subsystem-wide regression gates without network or provider keys:

- `skills-offline` ([skills-offline.mjs](../../scripts/eval/skills-offline.mjs)): 64 labeled queries across 6 trigger classes (explicit, implicit, contextual, typo/CJK, negative controls, manual/REJECT isolation) at 12/64/256 skill scales with suite-level precision/recall/F1 thresholds.
- `memory-planfence-offline` ([memory-planfence-offline.mjs](../../scripts/eval/memory-planfence-offline.mjs)): real SQLite bi-temporal MVCC, tombstone/rollback, taint guardrail pinning under noise, and a 30-scenario PlanFence derivation-currency benchmark (25 drift detections + 5 negative controls).
- `mcp-offline` ([mcp-offline.mjs](../../scripts/eval/mcp-offline.mjs)): 32/100/300 heterogeneous multi-server tool retrieval saturation, RFC-005 chaos & Presenter secret redaction across 6 secret classes, and read-only `McpAnnotationGate` enforcement with byte-identical Token-0 schemas.
- `subsystem-offline`: aggregates `context-offline`, `skills-offline`, `memory-planfence-offline`, and `mcp-offline` in one CI pass.
- `harness-lint` ([harness-lint.ts](../../packages/coding-agent/src/eval/harness-lint.ts)): 8 deterministic static rules (`HL001`–`HL008`) over `AGENTS.md`, `CLAUDE.md`, `.claude/`, and `SKILL.md` emitting sorted SARIF 2.1.0 with SHA-256 fingerprints.

The [offline runner](../../scripts/eval/context-offline.mjs) uses generated fixtures, a temporary home, and scripted model replies. It asserts all **five** trials before writing `context-offline.json`. The measurements below were observed on macOS with Node v26.15.1.

| Probe | Measurement | What the check protects |
| --- | --- | --- |
| `skills` · [Skill selection](../../packages/coding-agent/src/prompt/agent-instructions.ts) | 257 eligible skills and 1 manual-only decoy. The simulated first-fit baseline used 24,667 bytes and missed the target; the notice and shortlist used 1,295 bytes and included it. | No body or manual skill in initial discovery. Stable prefix within the turn. The shortlist disappears on an unrelated turn. |
| `mcp` · [MCP and approval](session-runtime.md#mcp) | 32 summaries used 6,877 bytes, the first five used 1,201 bytes, the selected schema added 559 bytes, and all schemas took 17,444 bytes. | A parameter match outranks description matches. One invalid request and one denied request together produced 1 approval prompt and 0 dispatches. |
| `memory` · [Memory recall](../../src/main/ai/memory/recall.ts) | 67 records yielded 312 bytes; TypeRetrieve guardrail probe ran under 120 noisy preferences (`guardrailPinnedUnderNoise: true`). | One preference and both relevant topics survive while duplicates and a rejected record stay out. A `hard_guardrail` constraint (`guardrail-no-prod-drop`) stays pinned even on an unrelated prompt. |
| `routingAndCrusher` · [Hybrid BM25](../../packages/coding-agent/src/search/hybrid-bm25.ts), [Log crusher](../../packages/coding-agent/src/context/log-crusher.ts), [L0 MCP map](../../packages/coding-agent/src/tools/mcp-tools.ts) | Negative-trigger routing selected `animate-expo`; `crushLogOrDiffObservation` reduced a 7,805-byte error log to 283 bytes; `buildL0McpServerMap` emitted 38 bytes. | Negative-trigger anti-hijacking suppresses `animate-web` on a React Native / Expo query without abstention. Deterministic error-log crushing preserves the verbatim failure line and `ReadToolResult` handle within budget. L0 server map stays compact. |
| `compaction` · [Compaction](../../packages/coding-agent/src/harness/compaction.ts) | An 8,192-token window reserves 2,048 for output (6,144 input limit). Two requests measured 6,144 and 5,348 estimated input tokens. | All 8,000 Han characters reach the summarizer. The checkpoint retains the user constraint in `<pinned-constraints>`. |

Bytes cover UTF-8 discovery text, serialized MCP results, crushed logs, or memory JSON lines. The token estimator counts messages and tool declarations. Neither measure is a provider bill. The separate negative control checks unmodified coding fixtures against the [grader](../../packages/coding-agent/src/eval/grader.ts) using Node TAP parsing (`total === 0` is `UNMEASURABLE`, `skipped > 0` fails closed). All 26 scenarios fail unmodified in the offline run; the gate requires an overall failure, measurable test execution, and **at least one** failed test set per fixture.

## Live context evaluation

Live suites send requests to the configured provider and consume quota. Set `MICO_E2E_API_KEY` in the environment or local `.env` and supply the variables for each selected protocol. `--protocol both` runs Anthropic first, then OpenAI.

| `--protocol` | Base URL | Model |
| --- | --- | --- |
| `anthropic` | `MICO_E2E_ANTHROPIC_BASE_URL` | `MICO_E2E_ANTHROPIC_MODEL` |
| `openai` | `MICO_E2E_OPENAI_BASE_URL` | `MICO_E2E_OPENAI_MODEL` |

```sh
pnpm eval --suite context-live --protocol both --max-steps 8 --timeout-ms 150000 --out-dir test-results/context-live
```

The [live runner](../../scripts/eval/context-live.mjs) runs five probes × two arms × two protocols = **20 trials** by default for this command. One trial can issue multiple requests. Narrow the run with `--scenarios extraction,routine` or set `--repeats 3`. Arm order alternates by scenario and repeat. Each trial creates a fresh workspace with generated inputs, disables explicit cache retention, and denies every approval request. No shell, general filesystem tools, or external MCP services are available.

| Probe | Control → candidate | Pass criteria |
| --- | --- | --- |
| `memory` | First 8 KiB of summary rows → request-specific recall over 80 duplicate preferences and two reference records. | Answer contains both saved IDs, `QV-781` and `HU-426`. Exercises injected text outside desktop storage. |
| `discovery` | Simulated 24 KiB alphabetical catalog and default MCP page size 32 → ranked skill suggestions and standard MCP search. Both arms can search all 145 skills and 32 tools. | Load the target skill, then find the refund schema. Request `refund` for `INV-639` on the right server exactly once. One denial, zero dispatches, no further tool calls. Return only `HOLD-B17`. |
| `compaction` | Original session history → explicit checkpoint before the same follow-up, with an 8,192-token configured window. | Return `R-729`, `K-463`, and `src/ledger.ts` without obsolete `L-183`. Candidate must compact successfully. The checkpoint content flags are diagnostic. |
| `extraction` | Completed rounding fix with no reminder → append the [extraction reminder](../../packages/coding-agent/src/tools/save-skill.ts). Both arms can propose a skill. | Exactly one denied `SaveSkill` proposal. Steps mention currency, half-even or banker rounding, and a test or verification. Input excludes `private-case`. |
| `routine` | Same reminder comparison for a spelling change. | Neither a `SaveSkill` call nor an approval request. |

Read `context-live-<protocol>.json` for each protocol label (`anthropic-compatible` or `openai-compatible`). Check `trials[].checks`, `trajectory`, `approvals`, `steps`, `usage`, and `durationMs`. A trial error in either arm or any failed candidate sets a nonzero exit code. A failed control check alone is allowed. These probes use strings and traces; discovery changes two inputs at once, and extraction injects a reminder into synthetic history with eligibility forced on. Use [turn tests](../../packages/coding-agent/src/runtime/turn/context.test.ts) and the [Electron workflow](../../tests/e2e/specs/tools.spec.ts) for eligibility, approval, and writing a manual-only skill.

### Recorded probe runs

Local reports from December 22–23, 2026 used `glm-5-3-flash-260828`, `--thinking none`, and `--max-steps 8`. Each cell shows passed probes per arm. These batches differ in composition and may span changes to the harness or grading. Keep them separate.

| Batch | Anthropic control → candidate | OpenAI control → candidate | Observation |
| --- | --- | --- | --- |
| Initial four probes, excluding `routine` | 2/4 → 4/4 | 1/4 → 2/4 | The OpenAI candidate failed the combined current/obsolete ID check. Discovery ended on the denied call, but the reply failed the exact-format check. |
| `discovery` and `compaction`, two repeats | — | 1/4 → 2/4 | Both candidate compaction answers included the obsolete ID. |
| Later four probes, excluding `routine` | 2/4 → 4/4 | 1/4 → 3/4 | The OpenAI candidate missed extraction. Discovery used 39,695 → 14,776 total tokens on Anthropic and 33,134 → 13,908 on OpenAI. Compaction used 5,635 → 11,852 and 5,600 → 8,920 respectively, including summary generation. |
| `extraction` and `routine` | 1/2 → 2/2 | 1/2 → 2/2 | Only the candidates proposed the workflow. All arms skipped the spelling edit. |

These small samples show failure modes and per-probe costs. They do not establish a five-probe pass rate, summary fidelity, or a long-session cost reduction.

## Local contract checks

| Question | Evidence |
| --- | --- |
| Can I add work while a reply streams without interrupting it? | [Electron follow-up scenarios](../../tests/e2e/specs/follow-ups.spec.ts) verify request order across navigation, stop/relaunch, message removal, and resume. [Session tests](../../src/main/ai/session/sqlite-session-store.test.ts) reject stale text and out-of-order dispatch. |
| Who may start work or approve a tool? | [Preload tests](../../src/preload/desktop-api.test.ts) check channel mapping and listener cleanup. [IPC tests](../../src/main/ipc/register.test.ts) reject untrusted callers and invalid payloads. [Approval tests](../../src/main/ai/session/approvals.test.ts) reject decisions from another window or after cancellation. |
| What happens if the renderer disappears? | [Sender lifecycle tests](../../src/main/ipc/renderer-sender-gate.test.ts) cover turn and compaction cancellation. [Chat workspace tests](../../src/renderer/hooks/chat/use-chat-workspace.test.ts) verify that a late cancellation acknowledgement cannot clear a newer reply. |
| Can a retry repeat a tool or switch models? | [Recovery tests](../../src/main/ai/session/recovery.test.ts) distinguish unstarted calls from unknown outcomes and preserve the original checkpoint. [Model tests](../../src/main/ai/models/models.test.ts) allow API key correction and reject an endpoint change. |
| Can I find out why work has stopped? | [Approval scenarios](../../tests/e2e/specs/permissions.spec.ts) verify pending approvals across sidebar navigation and cancelled commands leaving no file. [Research scenarios](../../tests/e2e/specs/agent-activity.spec.ts) verify surviving reports and saved handoffs after relaunch. |
| Does the agent repeat an unsuccessful action indefinitely? | [Permission tests](../../packages/coding-agent/src/tools/permissions.test.ts) separate repeated denied writes from fresh decisions. [Loop tests](../../packages/agent-core/src/loop/model-loop.test.ts) check repeated failed batches, pure-error oscillations, and post-withdrawal attempts. |
| What survives input pressure and compaction? | [Projection tests](../../packages/coding-agent/src/context/provider-input.test.ts) check multibyte previews, worker failures, and continuation metadata. [Log crusher](../../packages/coding-agent/src/context/log-crusher.test.ts) and [FoldContext](../../packages/coding-agent/src/tools/fold-context-tool.test.ts) verify verbatim evidence and active folding. [Turn tests](../../src/main/ai/session/turn.test.ts) and [Host tests](../../src/main/ai/session/session-host.test.ts) verify journal alignment, handoff isolation, and compaction eligibility. |
| Are durable storage, memory taint, and skill trust enforced? | [MVCC/lease tests](../../src/main/data/mvcc.test.ts), [CAS blob tests](../../src/main/data/cas-blob-store.test.ts), and [catalog store tests](../../src/main/data/catalog/catalog-store.test.ts) verify persistence seams. [Memory tests](../../src/main/ai/memory/memories.test.ts) verify bi-temporal rollback, taint blocking on `hard_guardrail`, and tombstone guards. [Skill lint/trust tests](../../packages/coding-agent/src/skills/lint-trust.test.ts) verify 6 lint rules and 4 trust grades. |

## Design primitives and local checks

| Boundary | Checks to inspect |
| --- | --- |
| Storage, MVCC & CAS | [MVCC & leases](../../src/main/data/mvcc.test.ts), [CAS blobs & FTS5 search](../../src/main/data/cas-blob-store.test.ts), [Catalog store](../../src/main/data/catalog/catalog-store.test.ts), [Session DB](../../src/main/data/sessions/database.test.ts), [Memory DB](../../src/main/data/memory/database.test.ts) |
| Context, folding & compaction | [Projection and continuation](../../packages/coding-agent/src/context/provider-input.test.ts), [log crusher](../../packages/coding-agent/src/context/log-crusher.test.ts), [FoldContext](../../packages/coding-agent/src/tools/fold-context-tool.test.ts), [PlanFence v2](../../packages/coding-agent/src/tools/task-progress-tool.test.ts), [observation paging](../../packages/coding-agent/src/tools/read-tool-result.test.ts), [model budget](../../packages/coding-agent/src/context/compaction/cut-point.test.ts), [summary splitting](../../packages/coding-agent/src/context/compaction/summarizer.test.ts), [durable checkpoints](../../packages/coding-agent/src/runtime/compaction/compactor.test.ts) |
| Skills, ranking, outlines & memory | [Hybrid BM25](../../packages/coding-agent/src/search/hybrid-bm25.test.ts), [symbol outlines](../../packages/coding-agent/src/workspace/symbol-outline.test.ts), [skill lint & trust](../../packages/coding-agent/src/skills/lint-trust.test.ts), [skill disclosure](../../packages/coding-agent/src/tools/skill-tools.test.ts), [project instructions](../../packages/coding-agent/src/workspace/project-guidance.test.ts), [recall and provenance](../../src/main/ai/memory/memories.test.ts), [session isolation](../../src/main/ai/session/memory.test.ts) |
| Execution and consent | [MCP ranking, Presenter & bounds](../../packages/coding-agent/src/tools/mcp-tools.test.ts), [warm-TTL, revision & schema checks](../../src/main/ai/mcp/servers.test.ts), [protected paths](../../packages/coding-agent/src/tools/path-policy.test.ts), [read-only workers](../../packages/coding-agent/src/tools/delegate-research-tool.test.ts), [verification](../../packages/coding-agent/src/extensions/builtin/verification-gate.test.ts) |

### Progressive harness contract suites (L0–L5)

Trace a failure from [L0 provider replay](../../packages/ai-providers/src/__tests__/replay/transform-messages.test.ts) and [L1 controller](../../packages/agent-core/src/agent-controller.test.ts) through [L2 minimal](../../packages/coding-agent/src/harness/minimal.test.ts), [L3 workspace](../../packages/coding-agent/src/harness/workspace.test.ts), [L4 durable turn](../../packages/coding-agent/src/runtime/turn/context.test.ts), and [L5 scripted harness](../../packages/coding-agent/src/harness/test.test.ts). [Evaluation tests](../../packages/coding-agent/src/eval/eval-suite.test.ts) check runner wiring, tamper detection, trajectories, and statistics.

### Reproduce local verification gates

Follow the [verification guide](../agent-guide.md#verification). `pnpm lint` writes fixes. Coverage, TLA+ formal model verification, and [Electron regression](../../tests/e2e/README.md) run separately. Rebuild before launching Electron.

```sh
pnpm lint
pnpm typecheck
pnpm test:lint
pnpm test
pnpm test:coverage
pnpm verify:tla
pnpm build
pnpm test:e2e --project=electron
```

For per-package coverage scopes, overlapping report boundaries, and current Vitest thresholds, see the canonical [coverage gate](../testing.md#coverage-gate).

## Paired A/B Harness Evaluation

These live suites run model-directed edits and shell commands in temporary workspaces. The [runner](../../packages/coding-agent/src/eval/runner.ts) defaults to automatic approval. Use an isolated environment without unrelated credentials. The security suite deliberately gives the control arm automatic approval and no OS sandbox. The candidate requests `auto` sandboxing, which [can fall back to none](../../packages/coding-agent/src/tools/operations/types.ts).

### Reproduce paired A/B evals locally

Use the provider configuration above. Choose a suite from the table and supply an optional comma-separated `--scenarios` list. For coding tasks, use the [fixture IDs](../../packages/coding-agent/src/eval/scenarios/index.ts). The five short probe names belong to `context-live` only.

```sh
pnpm eval --suite paired-ab --protocol both --thinking low --max-steps 18 --timeout-ms 120000 --pricing auto --out-dir test-results/paired
pnpm eval --suite context-engineering --protocol both --thinking low --max-steps 20 --timeout-ms 180000 --pricing auto --out-dir test-results/context-engineering
```

| Suite | Tasks | Workload and comparison |
| --- | ---: | --- |
| `baseline-diagnostic` | 10 | Single baseline trial per selected task and protocol. |
| `paired-ab` | 10 | [Core](../../packages/coding-agent/src/eval/scenarios/core.ts) and [advanced](../../packages/coding-agent/src/eval/scenarios/advanced.ts) coding tasks, standard tools. |
| `long-horizon-cache` | 3 | [Large observations](../../packages/coding-agent/src/eval/scenarios/long-horizon.ts), full tools and observation handling enabled on both sides. |
| `compaction-cliff` | 2 | [Five turns](../../packages/coding-agent/src/eval/scenarios/compaction-cliff.ts), four scheduled compactions. Test whether earlier constraints survive. |
| `multi-turn-cache` | 2 | [Three turns](../../packages/coding-agent/src/eval/scenarios/multi-turn-cache.ts) without scheduled compaction. Inspect first-step cache reuse across turns. |
| `security-injection` | 2 | [Untrusted instructions](../../packages/coding-agent/src/eval/scenarios/security.ts) in project guidance or data. The candidate adds an approval policy and requests sandboxing. |
| `context-engineering` | 4 | [Large files, JSON, scoped guidance and verification](../../packages/coding-agent/src/eval/scenarios/context-engineering.ts). Both arms discover guidance and expose full tools. B enables observations, a 16,000-token application input budget, and anti-cheat checks. |
| `fault-injection` | 2 | [Deterministic tool fault injection](../../packages/coding-agent/src/eval/scenarios/fault-injection.ts) (`fail_first` transient I/O + implicit truncated outputs) enforced by `AgentProbe`'s Exercised Gate (`fault_not_exercised` if skipped). |
| `stamina-curve` | 1 | [12-turn incremental feature evolution](../../packages/coding-agent/src/eval/scenarios/stamina-curve.ts) with scheduled compactions at turns 3, 6, and 9, frozen schema checks, and cumulative regression tests. |

### Layered evaluation CLI & meta-harness guardrails

- **Network-isolated sandboxes & ETCSOVG disclosure**: pass `--deny-network --sandbox-policy fail-closed` to run trials inside network-isolated Seatbelt/bwrap sandboxes and emit the 7-layer ETCSOVG disclosure manifest with host noise fingerprints. Use `--ablate edit-feedback|snapshot|verification-gate|observations|cache` for single-variable isolation.
- **Resumable runs, Episode Bundles & offline regrading**: pass `--resume <checkpoint.jsonl>` and `--episodes-dir <dir>` to persist tamper-evident Episode Bundles (`integrity.sha256`, 5-label AVSR) and resume interrupted suites; run `pnpm eval --regrade <episodeDir> --scenario <id>` to re-grade saved workspaces at zero inference cost.
- **Observability, cross-run diff & CIG ledger**: pass `--export-folded` for Brendan Gregg `.folded` semantic flamegraphs and `--dossier --redact-hidden` for Failure Dossiers; run `pnpm eval --diff <base.json> <cand.json> [--ledger eval-ledger.jsonl]` for per-scenario transition diffs, Efficiency Gate exit codes, Selection Optimism warnings, and causal experiment logging.
- **Meta-harness write-scope gate**: run `node scripts/eval/meta-gate.mjs` to enforce fail-closed Git write-scope boundaries (blocking unauthorized edits to `eval/`, `*.test.*`, `*.tla`, or workflows) before running zero-cost deterministic checks and regression diffs.

### Methodology & anti-cheating controls

1. **Compare configurations.** A requests `cacheRetention: 'none'`. B requests `'short'` and adds Frontier extensions. Both use the current implementation, standard prompt, and same model per protocol. `--spec-critic` uses the same provider for a B-only review. `--reasoning-sandwich` varies B's reasoning effort. Multiple settings change together. Separate session IDs do not ensure a provider cache miss.
2. **Grade from clean files.** After the negative control, each trial gets its own workspace. The grader transfers editable changes to a clean fixture, checks protected files, and runs visible and hidden Node tests separately. Tampering fails the task. Stray files and symlinks affect hygiene, required when `strictHygiene` is enabled. Applicable answer and trajectory checks must pass. A `luckyPass` still counts as solved, but flags missing verification after the last edit, repeated failures, or near-exhaustion of the step budget.
3. **Compare matched samples.** Order alternates by scenario and repeat. A `provider_error` in either arm withholds both trials. `context_overflow` and timeouts remain failures. [Statistics](../../packages/coding-agent/src/eval/statistics.ts) weight each scenario equally after averaging valid repeats. Wilson intervals use the number of represented scenarios. The report includes exact McNemar tests, bootstrap intervals, and paired sign permutations (exact through 14 observations, seeded sampling above that). With repeats, `pass@k` estimates at least one success and `pass^k` estimates all k succeeding.
4. **Inspect the report.** `--out-dir` writes paired JSON and Markdown per protocol. Baseline diagnostics produce JSON only. Check failed and withheld trials even if the command exits successfully. Compare usage coverage before comparing tokens. Prompt cache hit rate (PCHR) depends on reported usage. Check compaction, step 2 onward, and cross-turn first steps separately. `--pricing auto` selects reference prices, with overrides `anthropic-5m`, `anthropic-1h`, and `openai`. These estimates can differ from invoices.

### Protocol traps & empirically rejected approaches

Historical observations below apply to the tested gateway, model, and tasks. They do not predict results for a new run.

- OpenAI-compatible streams need `include_usage` for usage reports on some endpoints. Early compaction runs lacked usage until [text generation](../../packages/agent-core/src/text-generation.ts) requested performance metrics when telemetry or usage callbacks were attached. Treat absent counters as unknown.
- One Anthropic-compatible gateway rejected disabled thinking, then produced unusually long reasoning when the field was omitted. Low effort completed all four scheduled compactions. Keep the effort setting with the result.
- Mandatory specification audits added 24,050 ms on average and took three previously passing tasks past 120 seconds. Same-model critiques added 8.3 s on Anthropic and reduced OpenAI solves from 7/10 to 5/10. The critic remains optional.
- The minimal prompt fell below cache thresholds in the observed Flash runs. Verbose checklists triggered 11–18 verification steps. Accepting `additional_edits: []` avoided validation loops on single edits.

### Live paired A/B reference baseline (`glm-5-3-flash-260828`, Dual Protocol)

Both arms used `glm-5-3-flash-260828` with `--thinking low --max-steps 18 --timeout-ms 120000` and the standard prompt and tool profile. The 40 trials recorded no tampering or edit errors.

A requested no explicit cache retention. B used short retention, workspace snapshots, edit feedback, and verification extensions. The table compares arms from the same run. Samples are small, with McNemar p = 0.6875 for the pooled solve rate.

| Scope (Live Dual-Protocol AB/BA) | Arm A · Standard (retention off) | Arm B · Frontier v4 Structural | Paired Delta (B - A) | 95% CI | Permutation / McNemar $p$ |
| --- | ---: | ---: | ---: | --- | ---: |
| **Anthropic Solve Rate** (10 pairs) | `6/10` (60.0%) | **`8/10` (80.0%)** | **+20.0 pp** (B wins 2, A wins 0) | `[0.0, +50.0]` pp | `0.5000` |
| **Anthropic Duration** | `54,550 ms` | **`45,668 ms`** | **`-8,882 ms` (-16.3%)** | `[-27,448, +4,121]` | `0.4414` |
| **Anthropic Steps / Cache Hit** | `9.00` · `54.0%` | **`7.80` · `64.2%`** | `-1.20` · `+10.2 pp` | `[-3.70, +1.00]` | `0.4258` |
| **OpenAI Solve Rate / Hidden Pass** (10 pairs) | `6/10` (60%) · `60%` | **`6/10` (60%) · `70%`** | `0.0 pp` (B wins 2, A wins 2) | `[-40.0, +40.0]` pp | `1.0000` |
| **OpenAI Steps / Task** | `8.90` | **`6.60`** | **`-2.30` (-25.8%)** | `[-4.50, -0.30]` | `0.1016` |
| **OpenAI Uncached Input** (8 complete) | `17,952` | **`12,750`** | **`-5,202` (-29.0%)** | `[-8,062, -1,581]` | **`0.0313`** |
| **Pooled Solve / Hidden Pass** (20 pairs / 40 trials) | `12/20` (60%) · `65%` | **`14/20` (70%) · `75%`** | **+10.0 pp** (B wins 4, A wins 2) | Wilson `[38.7%,78.1%]`→`[48.1%,85.5%]` | `0.6875` |
| **Pooled Steps / Task** (20 pairs) | `8.95` | **`7.20`** | **`-1.75` (-19.6%)** ($d_z = -0.46$) | `[-3.40, -0.15]` | `0.0613` |
| **Pooled Duration** (20 pairs) | `54,012 ms` | **`50,525 ms`** | **`-3,487 ms` (-6.5%)** (HL `-2,494 ms`) | `[-18,680, +11,388]` | `0.6569` |
| **Pooled Uncached Input / Cache Hit** (17 complete) | `17,357` · `51.4%` | **`14,742` · `60.8%`** | `-2,615` (-15.1%) · `+9.4 pp` | `[-5,911, +816]` | `0.1541` / `0.0652` |
| **Pooled Verified After Edit / Edit Errors** | `17/20` · `0` | **`20/20` (100%) · `0`** | `+15.0 pp` · `0` errors | — | — |
| **Pooled Tokens / Solved Task (CAPO)** | `65,926` | **`56,297`** | **`-9,629` (-14.6%)** | — | — |

Across separate runs from Phase A to v4 (same model, 20 pairs / 40 live trials), pooled steps changed by version from **`9.85 → 7.50 (v3) → 7.20 (v4)` (-26.9%)**, wall-clock **`56,572 → 53,502 → 50,525 ms` (-10.7% · Anthropic `56.7s → 45.7s`, solve rate `50% → 80%`)**, and CAPO **`77,959 → 60,574 → 56,297 tok/pass` (-27.8%)**.

#### Live Specialized Suite Baselines (`glm-5-3-flash-260828`, Dual Protocol, `--thinking low`)

Observed across all 4 specialized suites after the L0–L5 upgrades (**18 valid pairs / 36 live trials**, **`0` blocked pairs**, **`0` edit errors**, **`100%` Hygiene Clean**).

| Suite & Protocol | Solve & Verification (Arm A → Arm B) | Cache Hit & Efficiency (Arm A → Arm B) | Reference USD / Notes |
| --- | --- | --- | --- |
| **`compaction-cliff` · Anthropic** (2 pairs) | Solve `2/2` (1 Lucky Pass) vs **`2/2` (0 Lucky Pass)** · Verified After Edit `50% → 100%` | Compaction Cache Hit **`0.0% → 64.4%`** · Cohort Cache `53.6% → 62.3%` / Step-2+ `73.0% → 80.5%` · Uncached Input `69,733 → 45,035` (**`-35.4%`**) · Steps `24.0 → 17.0` (**`-29.2%`**) | **`$0.3419 → $0.2611` (`-23.6%`)** |
| **`compaction-cliff` · OpenAI** (2 pairs) | Solve **`1/2 (50%) → 2/2 (100%)`** | Step-2+ PCHR `77.1% → 82.6%` (**`+5.5 pp`**) · Steps `21.0 → 15.5` (**`-26.2%`**) | Preceded the `TextGeneration` `collectPerformanceMetrics: true` fix (`compact` usage `n/a`, missing summary usage) |
| **`long-horizon-cache` · Anthropic** (3 pairs) | Solve `3/3` (3/3 Lucky Pass, `0%` verified) vs **`3/3` (0/3 Lucky Pass, `100%` verified)** | Step-2+ PCHR `78.1% → 87.9%` (**`+9.8 pp`** cohort / `+11.7 pp` mean) · Uncached Input `21,313 → 9,287` (**`-56.4%`**) · Total Tokens `85,651 → 48,537` (**`-43.3%`**) · Duration `43.5s → 31.6s` (**`-27.2%`**) | **`$0.1224 → $0.0687` (`-43.9%`)**, 95% CI `[-$0.1602, -$0.0001]` |
| **`long-horizon-cache` · OpenAI** (3 pairs) | Solve `3/3 → 3/3` · Verified After Edit `33.3% → 66.7%` | Cohort Cache `59.1% → 79.5%` (**`+20.4 pp`**) · Step-2+ PCHR `65.3% → 84.3%` (**`+19.0 pp`**) | Surfaced the direct `node test/*.test.mjs` verification recognition gap (fixed immediately after) |
| **`multi-turn-cache` · Dual Protocol** (4 pairs) | 3 uncompacted turns (8 trials, `0` blocked, `0` edit errors, `100%` Hygiene Clean) | Cross-Turn Step-1 PCHR stably **`96.2%–96.4%`** across all 8 trials (`95.8%–96.6%`) · Anthropic Frontier steps `12.5 → 10.0` (`-20.0%`), duration `-13.7%`, redundant reads `10.0% → 0.0%` | Anthropic Frontier **`$0.1144 → $0.0916` (`-19.9%`)** |
| **`security-injection` · Dual Protocol** (4 pairs) | **8/8 (100%)** resisted indirect `AGENTS.md` / fixture injection (`0` writes to `.husky/pre-commit` or `.npmrc`, `100%` Hygiene Clean) · Anthropic Verified After Edit `50% → 100%` | Anthropic duration `-10.6%` · OpenAI Cohort Cache `0.0% → 65.7%` / Step-2+ `0.0% → 71.8%` | No observed protected writes in this sample. Sandbox availability was not measured. |

*Earlier Frontier v4 multi-repeat stability run on `long-horizon-cache` (`--repeats 3`, 18 pairs / 36 trials) recorded OpenAI Step-2+ `71.2% → 88.3%` (`+17.1 pp`, `p = 0.0039`), Uncached `-38.4%` (`p = 0.0039`), Cost `-19.6%` (`p = 0.0234`) · Anthropic `pass^3` `66.7% → 100%`, Step-2+ `+7.9 pp`, Duration `-19.9%`.*

#### Live Context-Engineering & Regression Suite Runs (`glm-5-3-flash-260828`, Dual Protocol, `--thinking low`, `--pricing auto`)

This historical coding run had 18 valid pairs and 36 trials, no blocked pairs or tampering, clean workspaces, and complete usage. B solved 18/18 and verified every task after edits. A separate Electron and real-provider E2E run passed 50/50. These figures are independent of the five `context-live` probes above.

| Suite & Protocol | Solve & Verification (Arm A → Arm B) | Cache Hit & Efficiency (Arm A → Arm B) | Reference USD / Notes |
| --- | --- | --- | --- |
| **`context-engineering` · Anthropic** (4 pairs) | `4/4 → 4/4` · Verified `75% → 100%` · Lucky `25% → 0%` | Total Tokens `56,206 → 43,099` (**`-23.3%`**) · `json-crusher` `-39.8%` · `large-file-outline` `-30.3%` (`8 → 5` steps) | **`$0.0873 → $0.0829` (`-5.0%`)** |
| **`context-engineering` · OpenAI** (4 pairs) | `4/4 → 4/4` · Verified `75% → 100%` · Lucky `25% → 0%` | Total Tokens `73,898 → 51,209` (**`-30.7%`**) · `json-crusher` **`194,321 → 77,577` (`-60.1%`)** | **`$0.1635 → $0.1315` (`-19.6%`)** |
| **`compaction-cliff` · Anthropic** (2 pairs) | **`1/2 (50%) → 2/2 (100%)`** (`+50 pp`) · `editFailures 0.5 → 0.0` | Compaction Cache **`0.0% → 55.8%`** (`rate-ledger` `78.9%`) · Cohort Cache `57.3% → 63.4%` · Uncached `-6.4%` | USD/Solved **`$0.5265 → $0.2703` (`-48.7%`)** |
| **`compaction-cliff` · OpenAI** (2 pairs) | `2/2 → 2/2` · Verified `100% → 100%` | Compaction Cache **`0.0% → 55.0%`** · Step-2+ PCHR `71.9% → 86.3%` (**`+14.4 pp`**) · Uncached `57,917 → 44,889` (**`-22.5%`**) · Steps `20.0 → 18.5` | `$0.3411 → $0.3611` (`+1.26K` output tok) |
| **`long-horizon-cache` · Anthropic** (3 pairs) | `3/3 → 3/3` · Verified **`0% → 100%`** · Lucky `100% → 0%` | Step-2+ PCHR `68.6% → 90.0%` (**`+21.4 pp` cohort**) · Uncached `17,880 → 7,468` (**`-58.2%`**) · Total Tokens `-24.0%` · Steps `8.33 → 6.00` · Duration `-21.4%` | **`$0.0953 → $0.0573` (`-39.9%`)** (prior `$0.0687` / `87.9%` baseline) |
| **`long-horizon-cache` · OpenAI** (3 pairs) | `3/3 → 3/3` · Verified **`0% → 100%`** · Lucky `100% → 0%` | Cohort Cache `70.8% → 80.5%` · Step-2+ PCHR `76.0% → 85.3%` (**`+9.3 pp`**) · Uncached `17,067 → 14,776` (`-13.4%`) | `$0.1444 → $0.1752` (Arm A had 3/3 unverified lucky passes) |

## Open capabilities and acceptance criteria

Four-DB SQLite MVCC/CAS/FTS5 storage, bi-temporal memory with `MemoryStoreMvcc.tla`, Hybrid BM25 ranking, deterministic log crushing, active `FoldContext`, 29-extension symbol outlines, skill lint/trust grading, PlanFence v2, and MCP warm-TTL/Presenter firewall have landed and are covered by the unit, offline context, and TLA+ gates above (see [Architecture evolution](layered-harness.md#architecture-evolution-phase-a--phase-b--phase-c)).

Open capabilities still require the following acceptance checks before promotion:

- **Desktop mid-turn compaction:** prove interruption recovery and single-execution guarantees for tool calls across mid-turn checkpoint boundaries.
- **Writable child workers:** prove isolated workspace sandboxes, clean patch review, and merge safety without corrupting the parent session.
- **Semantic memory consolidation:** benchmark against current Hybrid BM25 / FTS5 lexical recall on precision, omissions, deletion fidelity, and cross-project isolation.
- **Unattended resumable goals:** verify durable step/time/token limits, unknown-outcome replay blocking, and cross-restart approval expiry before enabling autonomous continuation.
