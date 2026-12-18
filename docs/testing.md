# Testing Principles

Apply when writing, changing, reviewing, or auditing tests. Tests earn their cost by protecting observable behavior, invariants, or contracts. Lint carries mechanical rules; review carries judgment. Verification: [agent guide](agent-guide.md#verification).

## Authoring Gate

Answer all four before adding or changing a test:

1. What observable behavior, invariant, or contract does it protect?
2. What credible regression would fail it?
3. Why would existing coverage miss it? One primary owner proves each contract at its strongest boundary; another layer needs a distinct risk (transport, lifecycle). Extend table-driven cases first.
4. Does it need a test-only export, flag, wrapper, or hook? Test through the real boundary.

Missing an answer blocks authoring; code changes and coverage alone never justify a test. Screen against the rules below.

## Test Behavior, Not Implementation

- Assert observable behavior and invariants (including failure/edge cases) to survive refactors; inspect broken contracts after reorganization before rewriting or deleting.
- Assert delegation only at an explicit seam (`src/main/ipc/register.test.ts`).
- Regression fixes must fail pre-fix for the intended reason and pass post-fix once at the owner boundary (not every layer); disclose if baseline repro is unavailable.

## Low-Value Patterns and Retention

Reject tests that only:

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

- Write the scenario first. Each `it`/`test` starts with `user` as one Given/When/Then sentence (`user cannot place a duplicate order when resubmitting, then is charged only once`); `describe` names the unit/feature.
- Keep titles one line (≈80 chars), visible outcome in `then` (never mechanism), one scenario per test, refactor-resilient, never confirming existing code.

## Keep Dependencies Real

- Use real internals (in-memory SQLite, temp dirs, child processes). Stub browser APIs (clipboard, canvas, crypto) only at the seam with a comment.
- Replace unreachable externals with contract-typed fakes and validate that contract; type stubs (`vi.fn<() => void>()`). Prefer `createFauxChatProvider` (`@mico/ai-providers`) for scripted streams/errors and `createTestHarness` (`@mico/coding-agent`) for isolated temp-workspace agent runs.
- Inspect source/types—types alone do not prove faithful behavior. Fakes supply external inputs/failures via production interfaces without test-only seams.
- Use `vi.useFakeTimers()` + `vi.advanceTimersByTime*()` for timers, and deferreds, abort signals, or awaited iterators for concurrency—never sleep.

## Choose the Owning Boundary

- Prove contracts at the narrowest boundary with real internals; module protocol, migration, storage, and security tests need no E2E duplicate.
- E2E owns critical user journeys and cross-process integration, faking only external boundaries ([tests/e2e/README.md](../tests/e2e/README.md)).
- Focused runs aid iteration, not handoff; `package.json` and workflows own commands and CI routing.

## Audit Existing Tests

Keep discovery read-only; report evidence before editing. Inspect instructions, owners, entries, callers, callees, siblings, overlap, CI routing, and history; batch by owner.

Before deleting a candidate, record:

- Test name, location, and failure detected.
- Non-test callers of covered seams.
- Stronger remaining owner proof, or why none is needed.
- History and why the test/seam exists.
- Unlocked removal, risk, and validation command.

Missing evidence blocks deletion. In one batch, relocate retained regressions, consolidate setup/assertions, and drop obsolete test-only seams/dead paths. Keep uncertain candidates; never write restatement tests or chase deletion count. Never edit while Vitest runs. Report removed categories, simplifications, retained contracts, checks, gaps, and prod vs test line counts.

## Let Lint Carry the Mechanical Rules

`pnpm test:lint` runs `oxlint --deny-warnings` + check-only ESLint ([.oxlintrc.json](../.oxlintrc.json)):

| Standard | Enforcement |
| --- | --- |
| BDD titles | `anti-slop/require-bdd-test-title` — `user` prefix, `when`/`then`, 140-char cap |
| No module mocking | `anti-slop/no-module-mocking` — Vitest/Jest module mocking; typed stubs allowed |
| Deterministic waiting | `anti-slop/no-sleep-in-tests` — sleep helpers, member timers, `waitFor` timeouts |
| Vitest hygiene | `vitest/no-focused-tests`, `no-disabled-tests`, `no-identical-title`, `no-commented-out-tests`, `expect-expect`, `no-conditional-expect`, `no-test-prefixes`, `valid-title` |

Rules: [tools/oxlint/anti-slop](../tools/oxlint/anti-slop). Lint is syntactic; review enforces value, faithful fakes, timer coverage, and typed stubs. Colocate shared helpers (`packages/coding-agent/src/tools/test-helpers.ts`, `packages/ai-providers/src/__tests__/test-helpers.ts`) without caller flags.

## Coverage Gate

Run `pnpm test:coverage` for all five reports. CI runs parallel matrix jobs, uploads HTML/JSON summaries, and runs `pnpm --filter @mico/ui test:browser` in the UI job.

| Report | Command | Scope |
| --- | --- | --- |
| Application | `pnpm test:coverage:app` | App + agent packages (main, renderer, agent, SQLite). |
| Agent core | `pnpm --filter @mico/agent-core test:coverage` | Model loop, retry, text generation. |
| Coding agent | `pnpm --filter @mico/coding-agent test:coverage` | Tools, skills, context, conversation. |
| UI | `pnpm --filter @mico/ui test:coverage` | Shared UI components (no Storybook). |
| Providers | `pnpm --filter @mico/ai-providers test:coverage` | Provider adapters and protocols. |

Reports write `coverage/index.html` and `coverage/coverage-summary.json`; scopes overlap, so read separately. Vitest enforces statements, branches, functions, and lines—floors <80% hold baselines and rise with behavioral tests, keeping untested files in scope. See [agent-core](../packages/agent-core/README.md) and [coding-agent](../packages/coding-agent/README.md).

## Verify the Changed Contract

Apply [repository verification](agent-guide.md#verification). After audits, run `git diff --check` and `git diff --numstat` (prod/tooling vs tests). Run owning scripts/builds when dropping source inspections. For lint changes, prove fail on violation and pass on valid code. Report checks and gaps; green CI alone never proves every rule above.
