# Testing Principles

[简体中文](testing.zh-CN.md) · [Project verification](agent-guide.md#verification) · [Coverage](#coverage-gate)

Use this guide when writing, reviewing or auditing tests. Protect observable behavior, invariants and contracts. Lint enforces mechanical rules. Review determines whether the test detects a credible regression.

## Authoring Gate

Consider these questions before adding or changing a test.

1. What observable behavior, invariant, or contract does it protect?
2. What credible regression would fail it?
3. Why would existing coverage miss it? One primary owner proves each contract at its strongest boundary. Another layer needs a distinct risk (transport, lifecycle). Extend table-driven cases first.
4. Does it need a test-only export, flag, wrapper, or hook? Test through the real boundary.

Answer every question before proceeding. A code change or a coverage gap alone does not justify adding a test.

## Verify observable behavior

- Check outcomes and failure cases that should survive a refactor. Investigate broken contracts after reorganization before rewriting or deleting tests.
- Assert delegation only at an explicit boundary such as [IPC registration](../src/main/ipc/register.test.ts).
- Prove the regression once at the owning boundary. It must fail before the fix for the intended reason and pass afterward. Disclose when baseline reproduction is unavailable.

## Low-Value Patterns and Retention

Reject a test whose only purpose fits one of these patterns.

- Run code without asserting outcomes, self-compare, or copy identities.
- Mirror fixtures, inventories, manifests, exports, or source text instead of testing contracts.
- Repeat private predicates or delegation shapes proved at a real boundary.
- Replay shared helpers per provider or duplicate one contract across layers.
- Preserve test-only exports, globals, wrappers, or dead production paths.
- Compute expected values via the unit under test, or use fakes implementing asserted behavior.
- Manufacture receipts, persistence results, or callback order owned by production.
- Restate capability flags without exercising delivery or acknowledgement.
- Pass negative controls via an unrelated guard, or check storage the path never writes.
- Promise behavior in names/fixtures that assertions never exercise.

Retain public API, protocol, config, migration, storage, security, platform, default, package, release, and architecture contracts, observable ordering, and credible regressions. Source inspection is valid as the cheapest refactor-resilient guard for an externally meaningful key, byte, or path. Static or slow runtime alone never justifies deletion. Treat baseline failures in retained tests as product bugs—never delete to pass.

## Write the Scenario, Then the Code

- Write the scenario first. Each `it`/`test` starts with `user` as one Given/When/Then sentence (`user cannot place a duplicate order when resubmitting, then is charged only once`). `describe` names the unit/feature.
- Keep titles one line (≈80 chars), visible outcome in `then` (never mechanism), one scenario per test, refactor-resilient, never confirming existing code.

## Keep Dependencies Real

- Use real internals (in-memory SQLite, temp dirs, child processes). Stub browser APIs (clipboard, canvas, crypto) only at the seam with a comment.
- Replace unavailable external services with contract-typed fakes. Validate their contract and type stubs such as `vi.fn<() => void>()`.
- Inspect source/types—types alone do not prove faithful behavior. Fakes supply external inputs/failures via production interfaces without test-only seams.
- Use `vi.useFakeTimers()` + `vi.advanceTimersByTime*()` for timers, and deferreds, abort signals, or awaited iterators for concurrency—never sleep.

| Need | Helper | Scope |
| --- | --- | --- |
| Scripted streams and errors | [`createFauxChatProvider`](../packages/ai-providers/src/faux-provider.ts) | Import from `@mico/ai-providers/testing`. |
| Kernel and selected plugins | [`createKernelTestHarness`](../packages/coding-agent/src/testing.ts) | Import from `@mico/coding-agent/testing`. It exercises selected plugins through `createSession`. |
| Assembled runtime and eval | [`createTestHarness`](../packages/agent-runtime/src/testing.ts) | Import from `@mico/agent-runtime/testing` or its re-export in `@mico/eval`. It calls `createAgentSession`. |

Both helpers use a scripted provider in a temporary workspace and auto-approve requests by default. For denial tests, pass `policy: 'deny-all'` to the kernel helper or `policy: { approval: 'deny-all' }` to the runtime helper. Await `cleanup()` even on failure.

## Choose the Owning Boundary

- Prove contracts at the narrowest boundary with real internals. Module protocol, migration, storage, and security tests need no E2E duplicate.
- E2E owns critical user journeys and cross-process integration, faking only external boundaries ([tests/e2e/README.md](../tests/e2e/README.md)).
- Use focused runs during iteration. Finish with the required project checks. Scripts and workflows own commands and CI routing.

Separate runtime, persistence and evaluation risks. [RunCode tests](../packages/agent-runtime/tests/tools/code-mode/run-code-tool.test.ts) exercise approval replay, nested calls and store commits. [Orchestration tests](../packages/agent-runtime/tests/agents/orchestration/orchestration.test.ts) and [budget tests](../packages/agent-runtime/tests/agents/orchestration/budget-and-compaction.test.ts) cover delegation, wrap-up and waiting. Cross-restart assertions belong in the [SQLite repository tests](../src/main/ai/session/stores/). [Code Mode](../packages/eval/src/code-mode.test.ts) and [multi-agent](../packages/eval/src/multi-agent.test.ts) evaluations exercise combined scenarios.

### Which layer would catch the regression?

| Layer | Failure it can expose | What to keep |
| --- | --- | --- |
| Static checks | Invalid imports, disabled tests, unsafe test setup | [Lint rules](../tools/oxlint/anti-slop) and the architecture checks. A second inventory of names adds little. |
| Bounded protocol model | A rare ordering admits a second owner, loses a result or leaves a waiter stuck | [TLA+ models](architecture/evaluation-and-verification.md#formal-verification-tla) with explicit bounds and fairness assumptions. Check a broken transition in a disposable copy to see whether the property rejects it. |
| Module or component | Wrong classification, ordering, focus or keyboard interaction | [Registry tests](../packages/plugin-governance/src/tools/registry.test.ts) check the result and trace from one call. [NumberInput](../packages/ui/src/__tests__/components/composites/number-input.test.tsx) owns step, clamp, repeat and reset. A renderer re-export adds no new behavior. |
| Storage or process integration | A correct protocol is implemented with the wrong SQL predicate, transaction boundary or transport event | Keep [lease epochs](../src/main/data/mvcc.test.ts) separate from [checkpoint admission and replay](../src/main/ai/session/sqlite-session-store.test.ts). Exercise catalog invalidation over [real stdio](../src/main/ai/mcp/servers.test.ts). |
| Desktop journey | A working feature fails across IPC, window ownership or relaunch | [Electron scenarios](../tests/e2e/README.md) cover visible outcomes. Renderer tests still own local interactions such as [row click targets](../src/renderer/components/settings/settings-controls.test.tsx). |
| Evaluation | Retrieval loses a relevant tool at scale or the agent chooses the wrong action across steps | Use [offline probes](architecture/evaluation-and-verification.md#offline-context-evaluation) for deterministic fixtures. Live model choices require a separate, billable run. |

**Example.** For an interrupted turn, vary how many calls still need review and in which order they resolve in the model. Use SQLite to confirm that the first answer leaves retry blocked, the last one unlocks eligible chat turns and replay preserves call order. Keep [goal recovery](../src/main/ai/session/research-goal.test.ts) because its resolved attempts must return through Goals. A copied query with a forced index cannot detect a wrong turn ID supplied by the caller.

## Audit Existing Tests

Keep discovery read-only. Report evidence before editing. Inspect instructions, owners, entries, callers, callees, siblings, overlap, CI routing, and history. Batch by owner.

Record the following evidence before deleting a candidate.

- Test name, location, and failure detected.
- Non-test callers of covered seams.
- Stronger remaining owner proof, or why none is needed.
- History and why the test/seam exists.
- Unlocked removal, risk, and validation command.

Missing evidence blocks deletion. In one batch, relocate retained regressions, consolidate setup/assertions, and drop obsolete test-only seams/dead paths. Keep uncertain candidates. Never write restatement tests or chase deletion count. Never edit while Vitest runs. Report removed categories, simplifications, retained contracts, checks, gaps, and prod vs test line counts.

## Let Lint Carry the Mechanical Rules

`pnpm test:lint` runs `oxlint --deny-warnings` + check-only ESLint ([Oxlint configuration](../.oxlintrc.json)).

| Standard | Enforcement |
| --- | --- |
| BDD titles | `anti-slop/require-bdd-test-title` — `user` prefix, `when`/`then`, 140-char cap |
| No module mocking | `anti-slop/no-module-mocking` — Vitest/Jest module mocking. Typed stubs allowed |
| Deterministic waiting | `anti-slop/no-sleep-in-tests` — sleep helpers, member timers, `waitFor` timeouts |
| Vitest hygiene | `vitest/no-focused-tests`, `no-disabled-tests`, `no-identical-title`, `no-commented-out-tests`, `expect-expect`, `no-conditional-expect`, `no-test-prefixes`, `valid-title` |

[Lint rules](../tools/oxlint/anti-slop) check syntax. Review test value, fidelity of fakes, timer coverage and stub types. Colocate shared helpers with the [tools](../packages/agent-runtime/tests/tools/test-helpers.ts), [runtime](../packages/agent-runtime/src/runtime/test-helpers.ts) or [provider tests](../packages/ai-providers/src/__tests__/test-helpers.ts) they serve. Avoid per-caller switches.

## Memory search benchmark

Run `pnpm exec vitest bench --run src/main/ai/memory/memories.bench.ts` to measure search over 2,000 records. The benchmark checks the target result and a 100 ms p99 budget. The CI app job runs it separately after coverage. The regular suite covers current and historical search results.

## Coverage Gate

The [root scripts](../package.json) run application coverage first with `pnpm test:coverage`, then check the twelve workspace packages separately with workspace concurrency set to one. The [CI matrix](../.github/workflows/ci.yml) runs five jobs in parallel. Protocol, the assembled runtime, all five plugins and eval run as part of the app job in CI and have separate checks locally.

| Report and configuration | Command | CI job |
| --- | --- | --- |
| [Application](../vitest.config.mts) | `pnpm test:coverage:app` | `app` |
| [Agent core](../packages/agent-core/vitest.config.ts) | `pnpm --filter @mico/agent-core test:coverage` | `agent-core` |
| [Agent kernel](../packages/coding-agent/vitest.config.ts) | `pnpm --filter @mico/coding-agent test:coverage` | `coding-agent` |
| [Assembled runtime](../packages/agent-runtime/vitest.config.ts) | `pnpm --filter @mico/agent-runtime test:coverage` | No separate job |
| [Governance](../packages/plugin-governance/vitest.config.ts) | `pnpm --filter @mico/plugin-governance test:coverage` | No separate job |
| [Code Mode](../packages/plugin-code-mode/vitest.config.ts) | `pnpm --filter @mico/plugin-code-mode test:coverage` | No separate job |
| [Context](../packages/plugin-context/vitest.config.ts) | `pnpm --filter @mico/plugin-context test:coverage` | No separate job |
| [Knowledge](../packages/plugin-knowledge/vitest.config.ts) | `pnpm --filter @mico/plugin-knowledge test:coverage` | No separate job |
| [Subagents](../packages/plugin-subagents/vitest.config.ts) | `pnpm --filter @mico/plugin-subagents test:coverage` | No separate job |
| [UI](../packages/ui/vitest.config.ts) | `pnpm --filter @mico/ui test:coverage` | `ui` |
| [Providers](../packages/ai-providers/vitest.config.ts) | `pnpm --filter @mico/ai-providers test:coverage` | `providers` |
| [Protocol](../packages/protocol/vitest.config.ts) | `pnpm --filter @mico/protocol test:coverage` | No separate job |
| [Evaluation](../packages/eval/vitest.config.ts) | `pnpm --filter @mico/eval test:coverage` | No separate job |

The root report includes main, renderer, shared, protocol, agent core, kernel, runtime, all five plugins and evaluation sources. The main test project also executes preload and script tests, but those sources fall outside the root coverage include list. `pnpm test` runs the root projects followed by UI and provider unit tests. The CI UI job also runs `pnpm --filter @mico/ui test:browser` in Chromium.

Read each report separately because scopes overlap. The root and packages configured for HTML and JSON summaries write `coverage/index.html` and `coverage/coverage-summary.json` under their own directories. CI uploads reports for successful jobs. The root, the four standalone CI packages and `@mico/agent-runtime` set statement, branch, function and line thresholds. Protocol, eval and the five plugins have no separate thresholds. Keep untested files in scope and raise lower baselines through behavioral coverage.

## Verify the Changed Contract

Apply [repository verification](agent-guide.md#verification). After audits, run `git diff --check` and `git diff --numstat` (prod/tooling vs tests). Run owning scripts and builds when dropping source inspections. For lint changes, prove fail on violation and pass on valid code. Report checks and gaps. Green CI alone never proves every rule above.
