# @mico/eval

[简体中文](README.zh-CN.md)

This package exercises the production [session factory](../coding-agent/src/create-agent-session.ts). Keep evaluation scenarios, grading, fault injection and report comparison here. Product code must run without the evaluator. Import helpers through the [public entry](src/index.ts).

## Choose a check

Start with `pnpm eval --suite harness-offline --out-dir test-results/calibration` to check the grader against known fixes and deliberate errors. Inspect `harness-offline.md` and `calibration.mismatches` in the JSON report. Treat live paired reports with `coverage.status` set to `incomplete` as diagnostic only.

- [`createTestHarness`](../coding-agent/src/testing.ts) is re-exported from `@mico/coding-agent/testing`. It creates a temporary workspace and a scripted provider from `@mico/ai-providers/testing`. Use trusted fixtures because this helper defaults to automatic approval. Set `policy.approval` to `'deny-all'` to match the production default. Call `await harness.cleanup()` when finished.
- [Runner](src/runner/paired-suite.ts) and [trial execution](src/execution/trial-execution.ts) run scenarios. [Grading](src/grading/grader.ts) and [statistics](src/statistics/inference.ts) assess the resulting evidence. Preserve failed attempts and distinguish unrun checks from failures.
- Run `pnpm --filter @mico/eval test` for package tests. From the root use `pnpm eval --suite harness-lint` for project instructions or `pnpm eval --suite context-offline` for local context probes.

Run `pnpm eval --suite coordination-offline` to check directed sharing and parent replies with three scripted workers. The [probe](../../scripts/eval/coordination-offline.mjs) checks the subscriber's model input and an independent worker's input, then verifies the patch. The report contains checks and counts without message bodies. Add `--out-dir test-results/coordination` to save the JSON.

Set `subagents: { enabled: true, managedDelegation: true, coordination: true }` on an evaluation arm to collect `metrics.coordination` when [coordination events](src/execution/subagent-telemetry.ts) occur. Counts distinguish queued findings, replies matched by ID, and messages included in a recipient's model input. Inclusion alone cannot show that a model acted on a message. A resumed assignment must establish its own workspace evidence and overlap.

Use `pnpm eval --suite code-mode-offline` for local `RunCode` checks. The `code-mode`, `ptc`, `multi-agent`, `auto-multi-agent` and `stamina-curve` coding suites use live providers. [Preview a model and effort matrix](../../docs/architecture/evaluation-and-verification.md#model-and-effort-matrix) before a paid run. The [automatic delegation test](../../scripts/eval/auto-multi-agent.test.mjs) covers the same fixtures offline with scripted responses.

**Cost boundary.** Always name the suite. The [CLI](../../scripts/eval/run.mjs) defaults to a billable baseline when the suite is omitted. See [evaluation and verification](../../docs/architecture/evaluation-and-verification.md) for setup, isolation, grading and recorded baselines.
