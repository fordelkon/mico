# @mico/agent-core

[简体中文](README.zh-CN.md) · [Architecture & walkthroughs](../../docs/harness-architecture.md) · [Interactive explorer](../../docs/diagrams/harness-explorer.html)

Level-1 policy-free core runtime running model turns and stateful agent sessions against any `ChatProvider` from [`@mico/ai-providers`](../ai-providers/README.md). **Hard boundary**: runtime source MUST remain free of Node built-ins, filesystem access, and storage (enforced by `architecture/process-imports`). For workspace tools, approvals, extensions, and compaction, see [`@mico/coding-agent`](../coding-agent/README.md).

## Entry points

| Export | Ownership & scope | Use when |
| --- | --- | --- |
| `runModelLoop` | Stateless single-run loop; caller owns `messages`, `ExecutionJournal`, and `prepareStep` | Durable hosts (`CodingAgent`), custom orchestration, external stores |
| `createAgentController` | Stateful L1 controller over `runModelLoop`; owns in-memory messages or external `AgentHistoryPort`, single-flight lock, `steer()` / `followUp()` queues (`'all' \| 'one-at-a-time'`), `subscribe()`, `abort()`, `waitForIdle()`, `reset()` | Headless agents, L2/L3 harness composition (`AgentHistoryPort`), lightweight non-FS subagents |
| `TextGeneration` | Single-shot bounded text (`generate()`, `dispose()`, `drain()`) | Titles, summaries, or other tool-free bounded text |

See [harness-architecture.md](../../docs/harness-architecture.md#level-1-stateful-core-controller-micoagent-core) for usage examples and [src/index.ts](src/index.ts) for exact exports.

## Loop invariants and silent traps

- **Immutability & step budget**: `runModelLoop` never mutates caller `messages`. Reaching positive integer `maxSteps` throws `StepLimitError` before preparing or dispatching another step.
- **Truncated tool calls (`finishReason: 'length'`)**: Never dispatched to `registry`. Every truncated tool call settles immediately as an error (`errorKind: 'execution'`) so the model can retry concisely. Text-only `length` responses run at most one bounded continuation before throwing `OutputTokenLimitError`.
- **Real-time settlement without double-emit**: When `registry.executeBatch` calls `callbacks.onExecutionSettled`, each tool triggers `journal.recordToolExecutionSettled`, `onToolResult`, `tool_execution_end`, and its UI chunk immediately while `AgentStep.toolResults` and replayed `tool` history stay in assistant submission order. Custom `ToolExecutionPort`s omitting `onExecutionSettled` still settle at batch end without double-emitting.
- **Reasoning replay preservation**: Redacted, signed, or metadata-carrying reasoning parts stay on assistant messages even when visible `text` is empty.
- **Zero-ALS `TelemetryContext` & strict `null` vs `0` usage**: Pass `createTelemetryCollector().context` for content-free `turn` / `model_step` / `tool_execution` spans, TTFT, and `NullableUsageSummary` (`complete | partial | missing`). Unavailable usage fields remain strictly `null`, never coerced to `0`. `AgentController` sets `collectPerformanceMetrics = true` on `PreparedStepInput` so OpenAI-compatible endpoints report streaming usage.
- **Step preparation & steering commit order**:
  - `prepareStep(history, toolsAllowed)` builds each logical request once (`messages`, `tools`, `toolChoice`, `thinkingEffort`, `cacheRetention`, `sessionId`, `maxTokens`, `temperature`, `collectPerformanceMetrics`); transport retries reuse that exact request before any chunk arrives. When `toolsAllowed` is `false` and `cacheRetention !== 'none'`, `runModelLoop` preserves `tools` with `toolChoice: 'none'` so the cached prefix stays warm.
  - `prepareNextStep({ step, history, lastStep, toolsAllowed })` runs asynchronously between steps with real `toolsAllowed` and snapshotted steering already visible in `history` (for mid-turn compaction). **Trap**: `steering.apply()` commits synchronously ONLY after BOTH `prepareNextStep` and `prepareStep` succeed.
  - `onAfterStep(step, { history, usage })` runs after `onStep`; return `{ action: 'stop' }` to finish cleanly, or `{ action: 'continue', continuationPrompt? }` to inject an attributed continuation (synced to `AgentController` via `continuation_injected`).
- **Repeated failure guard**: 3 identical consecutive all-error tool batches inject a recovery prompt; 5 set `toolsAllowed = false` and request a summary (`ToolLoopError` if ignored). Sliding-window tracking detects cross-tool interleaved oscillations (e.g. `Edit(fail) -> Read(ok) -> Edit(same fail)`) without resetting on unrelated read successes, while any batch success resets the consecutive all-failing streak and same-tool discovery batches clear that tool's polling history.

## Controller & bounded text contracts

- **External history composition (`AgentHistoryPort`)**: Higher-level harnesses (`createMinimalHarness`, `createWorkspaceHarness`) inject `SessionTree`-backed `getMessages`, `append`, optional `replace`/`flush`/`reset`, plus `onBeforeRun`/`onBeforePass`/`onAfterRun` directly into `createAgentController` instead of duplicating queue/steering/abort loops.
- **Queue semantics**: `steer(text)` delivers at the next settled step; `followUp(text)` drains automatically on clean completion and pauses on abort or error; `continue()` resumes from a `user`, `tool`, or queued `assistant` tail; `clearQueues()` discards queued items.
- **`TextGeneration`**: Rejects tool calls, incomplete streams, and output exceeding `maxOutputChars` (`TextGenerationRejected`). Cancel in-flight work with `dispose()` and await settlement with `drain()`.

## Verify this package

Run `pnpm --filter @mico/agent-core test`, `pnpm --filter @mico/agent-core typecheck`, or `pnpm --filter @mico/agent-core test:coverage` from the workspace root.
