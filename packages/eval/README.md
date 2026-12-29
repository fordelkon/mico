# @mico/eval

[简体中文](README.zh-CN.md)

This package exercises the production [session factory](../coding-agent/src/presets/create-agent-session.ts). Keep evaluation scenarios, grading, fault injection and report comparison here. Product code must run without the evaluator. Import helpers through the [public entry](src/index.ts).

## Choose a check

Start with `pnpm eval --suite harness-offline --out-dir test-results/calibration` to check the grader against known fixes and deliberate errors. Inspect `harness-offline.md` and `calibration.mismatches` in the JSON report. Treat live paired reports with `coverage.status` set to `incomplete` as diagnostic only.

- [`createTestHarness`](../coding-agent/src/testing.ts) is shared with `@mico/coding-agent/testing`. It creates a temporary workspace and a scripted provider from `@mico/ai-providers/testing`. Use trusted fixtures because this helper defaults to automatic approval. Set `policy.approval` to `'deny-all'` to match the production default. Call `await harness.cleanup()` when finished.
- [Runner](src/runner.ts) and [trial execution](src/trial-execution.ts) run scenarios. [Grading](src/grader.ts) and [statistics](src/statistics.ts) assess the resulting evidence. Preserve failed attempts and distinguish unrun checks from failures.
- Run `pnpm --filter @mico/eval test` for package tests. From the root use `pnpm eval --suite harness-lint` for project instructions or `pnpm eval --suite context-offline` for local context probes.

Use `pnpm eval --suite code-mode-offline` for local `RunCode` checks. The `code-mode`, `ptc`, `multi-agent`, `auto-multi-agent` and `stamina-curve` coding suites use live providers. [Preview a model and effort matrix](../../docs/architecture/evaluation-and-verification.md#model-and-effort-matrix) before a paid run. The [automatic delegation test](../../scripts/eval/auto-multi-agent.test.mjs) covers the same fixtures offline with scripted responses.

**Cost boundary.** Always name the suite. The [CLI](../../scripts/eval/run.mjs) defaults to a billable baseline when the suite is omitted. See [evaluation and verification](../../docs/architecture/evaluation-and-verification.md) for setup, isolation, grading and recorded baselines.
