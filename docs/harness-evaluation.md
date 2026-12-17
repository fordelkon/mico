# Evaluating long coding sessions

[简体中文](harness-evaluation.zh-CN.md) · [Architecture](harness-architecture.md) · [Interactive explorer](diagrams/harness-explorer.html) · [Execution guide](agent-harness.md)

Mico's [session lifecycle](design.md#main-ai-modules) defines the current behavior. The checks below distinguish delivery, recovery and presentation from the quality of a model's decisions. A scripted provider can reproduce a timing race. It cannot tell us whether a model would choose the right next action.

## What the local checks establish

| Question | Evidence |
| --- | --- |
| Can I add work while a reply streams without interrupting it? | [Electron follow-up scenarios](../tests/e2e/specs/follow-ups.spec.ts) check the actual order of user requests received by the local endpoint across navigation. A second scenario stops, relaunches, removes a message and resumes. [Session tests](../src/main/ai/conversation/runtime.test.ts) reject stale text and out-of-order dispatch. |
| Can I find out why work has stopped? | [Approval scenarios](../tests/e2e/specs/permissions.spec.ts) return to a waiting conversation through the sidebar and check that the cancelled command left no file. [Research scenarios](../tests/e2e/specs/agent-activity.spec.ts) keep one worker running while another fails and inspect the surviving report and saved handoff after relaunch. |
| Does the agent repeat an unsuccessful action indefinitely? | [Permission tests](../packages/coding-agent/src/tools/permissions.test.ts) distinguish a repeated denied write from a new decision. [Loop tests](../packages/agent-core/src/model-loop.test.ts) check repeated failed batches and attempts to keep calling tools after withdrawal. Changing arguments or succeeding can reset the guard. |
| What survives input pressure? | [Projection tests](../packages/coding-agent/src/context/provider-input.test.ts) check multibyte previews, worker failures and continuation metadata. [Turn tests](../src/main/ai/conversation/turn.test.ts) compare the model input with the journal and check handoff isolation. [Host tests](../src/main/ai/conversation/conversations.test.ts) check that a settled prefix remains eligible for compaction after a budget stop. |

## Decisions for interactive work

We used [Awesome Harness Engineering](https://github.com/ai-boost/awesome-harness-engineering) as an index of integration, observability and orchestration patterns. The following choices reuse the desktop's existing approval flow, tool registry and journal. Each one has a local check that can fail independently of the model's judgement.

| Design question | Decision and evidence |
| --- | --- |
| How should an expanding tool catalog affect a request? | [Anthropic's tool search design](https://www.anthropic.com/research/advanced-tool-use) suggests deferring definitions until the model needs them. Mico adds two tools to eligible project turns. The search tool reads selected definitions locally in bounded pages. [Tool tests](../packages/coding-agent/src/tools/mcp-tools.test.ts) check pagination and filtering. |
| What happens if a server changes while approval is pending? | The MCP host checks the saved revision and compares the server and tool definition after approval. [Host tests](../src/main/ai/mcp/servers.test.ts) cover stale definitions, response bounds, cancellation, modern HTTP and legacy stdio. The [Electron scenario](../tests/e2e/specs/mcp.spec.ts) checks discovery, opt-in, denial, one approved call and persistence against an independent HTTP endpoint. See [supported transports and limits](mcp.md). |
| What can we learn from a run without exporting conversations? | [OpenAI's harness account](https://openai.com/index/harness-engineering/) emphasizes making application behavior observable. Mico reads local attempt counts, timing and reported usage on demand. [Diagnostics tests](../src/main/ai/conversation/diagnostics.test.ts) check unavailable data, denials, repeats and omission of private content. A completed attempt only describes execution. Scoring task quality requires checking the actual outcome as described in [Anthropic's evaluation guide](https://www.anthropic.com/research/demystifying-evals-for-ai-agents). |
| What can we recover after an interruption? | [Recovery tests](../src/main/ai/conversation/recovery.test.ts) reopen a SQLite file without a final assistant snapshot, then verify the ordering of recorded text, a correction and tool results across retry. Output that was still in flight and never recorded cannot be reconstructed. |

[OpenAI's workflow guide](https://developers.openai.com/blog/mastering-codex-remote-for-engineering) and [VS Code's chat controls](https://code.visualstudio.com/docs/chat/chat-overview#_send-messages-while-a-request-is-running) distinguish a queued request from a correction to ongoing work. Mico keeps the existing shortcut for queuing and makes steering explicit. The two actions have different delivery boundaries. [Electron steering scenarios](../tests/e2e/specs/steering.spec.ts) inspect the external request after an approval, check where a correction appears between text blocks, and verify that stopped work cannot silently forward an unused correction. [Host scenarios](../src/main/ai/conversation/conversations.test.ts) cover stale targets, duplicate IDs, tool pairing and retry.

[Anthropic's long-running agent study](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) motivates keeping progress available when a session resumes. Mico surfaces the latest handoff at the top of the conversation. It preserves individual worker failures beside surviving reports and shows dependencies in a read sequence without displaying discarded intermediate results. A handoff describes what the agent recorded. Users should verify the underlying files and test outcomes before relying on it.

Following [W3C disclosure guidance](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/) and [status message guidance](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html), controls expose expansion state and feedback stays separate from keyboard focus. The [Electron activity scenarios](../tests/e2e/specs/agent-activity.spec.ts) exercise keyboard expansion, partial failure and restart. [Context scenarios](../tests/e2e/specs/compaction.spec.ts) check that manual compaction preserves unsent input.

## Coding agent review, December 12, 2026

The [design primitives in Awesome Harness Engineering](https://github.com/ai-boost/awesome-harness-engineering#design-primitives) guided this review. Each row links the underlying work and a local check. Thresholds are Mico policies. Published scores and savings belong to the respective authors' workloads.

| Area and source | Local decision and evidence |
| --- | --- |
| Agent loop and verification · [LangChain's loop detection and verification](https://www.langchain.com/blog/improving-deep-agents-with-harness-engineering) | The failure guard counts failed batches. Successful edits need a separate signal. [Turn tests](../src/main/ai/conversation/turn.test.ts) verify a reminder after three consecutive single-file changes without an intervening check. It consumes spare space and cannot authorize or execute anything. Whether the model follows it requires a separate outcome evaluation. |
| Planning and handoffs · [Planfence](https://arxiv.org/abs/2609.03340), [Anthropic on long-running agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) | A recent plan may still reflect superseded instructions. Mico uses the journal order of applied corrections and saved handoffs as a local invalidation signal. [Replay tests](../src/main/ai/conversation/runtime-replay.test.ts) distinguish pending, expired, applied and subsequently refreshed plans. There is no inferred dependency graph. |
| Context delivery · [SoL-Pi ObservationPack](https://github.com/NVlabs/SoL-Pi), [Scroll](https://arxiv.org/abs/2608.21690) | The [projection](../packages/coding-agent/src/context/provider-input.ts) substitutes a reference for duplicate or oversized evidence. [Paging tests](../packages/coding-agent/src/tools/read-tool-result.test.ts) check Unicode boundaries, invalid offsets and isolation. The index addresses the existing replay strings, without a second disk archive or a code execution service. |
| Compaction · [Pi cut points](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/compaction.ts), [Compaction Cliff](https://arxiv.org/abs/2608.22752), [Governance Decay](https://arxiv.org/abs/2606.22528) | [Summary planning](../packages/coding-agent/src/context/summary-input-plan.test.ts) prefers complete exchanges. An oversized exchange can include the first result fragment with the call. [Compactor tests](../packages/coding-agent/src/conversation/compaction.test.ts) check fixed checkpoint cost during overflow recovery and model changes between batches. Authorization stays in the tool layer. Summary instructions cannot guarantee fact retention. |
| Tool design · [Pi Read](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/tools/read.ts), [Anthropic on tool responses](https://www.anthropic.com/research/writing-tools-for-agents) | [Read](../packages/coding-agent/src/tools/file-tools.test.ts) scans bounded windows and returns a line offset. A single line over 256 KiB must be skipped. [Bash](../packages/coding-agent/src/tools/bash-tool.test.ts) retains the beginning and end of long output. Handles can recover only what a tool returned. |
| Skills and MCP · [OpenAI on skill routing](https://developers.openai.com/blog/skills-shell-tips), [Anthropic on deferred discovery](https://www.anthropic.com/research/advanced-tool-use) | Discovery descriptions have no system role. [Skill search](../packages/coding-agent/src/tools/skill-tools.test.ts) pages metadata without bodies or manual-only skills. [MCP search](../packages/coding-agent/src/tools/mcp-tools.test.ts) ranks exact names ahead of incidental matches. [Structured previews](../packages/coding-agent/src/context/provider-input.test.ts) keep whole entries and flag omissions. |
| Permissions and human review · [OWASP Excessive Agency](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/) | [Approval tests](../packages/coding-agent/src/tools/permissions.test.ts) cover edits to project instructions and supported project skill directories, including in `acceptEdits` mode. Shell scheduling is a concurrency hint. Commands still require review and run without an OS sandbox. |
| Memory and state · [Anthropic on memory layers](https://www.anthropic.com/research/components-of-agent-memory), [LongMemEval](https://arxiv.org/abs/2410.10813) | [Retrieval tests](../src/main/ai/memory/memories.test.ts) cover competing scopes, Chinese near matches, technical identifiers, full-width keys, long pastes and byte limits. [Conversation tests](../src/main/ai/conversation/memory.test.ts) check stale summaries after deletion. Lexical retrieval makes no guarantee on paraphrases. |
| Task orchestration · [Isolated worker context](https://www.langchain.com/blog/organizing-context-in-a-multi-agent-harness), [programmatic tool calling](https://www.anthropic.com/research/advanced-tool-use) | [Workers](../packages/coding-agent/src/tools/delegate-research-tool.test.ts) receive a remaining read allowance and bounded evidence. [Read programs](../packages/coding-agent/src/tools/tool-program.test.ts) reject invalid step dependencies before the first read or approval. Each resolved operation still passes its own authorization checks. |
| Observability, debugging and recovery · [OpenAI's agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/), [fault injection study](https://arxiv.org/abs/2611.23353) | [Display reconstruction](../packages/coding-agent/src/conversation/display.test.ts) separates repeated stream IDs around tools. [Cancellation tests](../packages/coding-agent/src/conversation/turn.test.ts) release admission when a read-only lookup stalls. The underlying lookup can finish later. Side effects still drain. [Turn tests](../src/main/ai/conversation/turn.test.ts) inspect provider requests, model input counters, approvals, file contents and the SQLite journal across retries. |

### Reproduce the pressure checks

Run `pnpm exec vitest run packages/coding-agent/src/context/provider-input.test.ts src/main/ai/conversation/turn.test.ts` from the workspace root. These scenarios use real local storage and scripted provider responses. They follow the [outcome and trace checks in OpenAI's evaluation guide](https://developers.openai.com/blog/eval-skills).

* With two identical 16,384-byte observations surrounding a changed one, the older duplicate takes at most 128 bytes. The changed output and latest copy remain intact even with a reused call ID. The full duplicate can be retrieved by handle. This saves at least 16,256 bytes of projected output in this fixture.
* With a 12,000-token application budget and 65,009 ASCII characters in one `Write`, the next model step previously stopped. The current test injects a transport failure on that step. It checks one approval, the resulting file, identical retry inputs, the original call in the journal and a successful lookup of the end of the archived input.
* With a 100-token budget, the retrieved page must still parse and resume at the first omitted UTF-16 position. With a changed file on disk, a lookup must return the original observation.

These checks establish deterministic delivery and recovery. Real model success, cache hit rates, latency and cost need controlled provider runs. The existing [diagnostics privacy tests](../src/main/ai/conversation/diagnostics.test.ts) keep content out of run summaries.

### Progressive mini-harness verification layer

Alongside the SQLite and Electron checks, the [progressive harness architecture](harness-architecture.md) adds zero-network unit and behavioral suites for each foundation layer (L0–L5):

| Layer / capability | Verified contract and local tests |
| --- | --- |
| L0 `createFauxChatProvider` & `transformMessages` | [Faux provider tests](../packages/ai-providers/src/__tests__/faux-provider.test.ts) check scripted turns, dynamic factories, mid-stream errors, per-chunk abort, and simulated prefix caching. [Replay transform tests](../packages/ai-providers/src/__tests__/transform-messages.test.ts) verify orphan tool-call closure, cross-provider reasoning stripping, and deterministic tool-call ID sanitization. |
| L1 `createAgentController` & loop guards | [Controller tests](../packages/agent-core/src/agent-controller.test.ts) and [loop tests](../packages/agent-core/src/model-loop.test.ts) verify `maxSteps` / `StepLimitError`, truncated tool-call guards, real-time per-tool settlement emission, steering/follow-up queues, and immutable caller history. |
| L2/L3/L5 progressive harnesses (`createTestHarness`) | [Minimal harness](../packages/coding-agent/src/harness/minimal-harness.test.ts), [workspace harness](../packages/coding-agent/src/harness/workspace-harness.test.ts), and [test harness](../packages/coding-agent/src/harness/test-harness.test.ts) verify 4-tool zero-discovery runs, isolated temp workspaces, `AgentEvent`/usage capture, branching, JSONL persistence, and mid-turn cut-point auto-compaction. |
| `SessionTree` & cut-point compaction | [SessionTree](../packages/coding-agent/src/session/session-tree.test.ts), [JSONL store](../packages/coding-agent/src/session/jsonl-session-store.test.ts), [in-memory store](../packages/coding-agent/src/session/memory-session-store.test.ts), and [cut-point tests](../packages/coding-agent/src/context/cut-point.test.ts) verify append-only branching, non-destructive `context_edit`, tool-pair-safe cut points, and cumulative `<read-files>` / `<modified-files>` tracking. |
| `ExtensionRunner` fail-closed hooks | [Extension runner tests](../packages/coding-agent/src/extensions/runner.test.ts) verify custom tools, prompt sections (`buildSystemPrompt` checked in [prompt tests](../packages/coding-agent/src/prompt/system-prompt.test.ts)), hook timeouts, and fail-closed `onToolCall` blocking on thrown errors. |
| High-fidelity `Edit` & mutation serialization | [Edit diff tests](../packages/coding-agent/src/tools/edit-diff.test.ts) verify BOM/CRLF preservation, exact-first with conservative fuzzy fallback, and windowed unified diffs. [File mutation queue tests](../packages/coding-agent/src/tools/file-mutation-queue.test.ts) verify same-path write/edit serialization without blocking unrelated paths. |

### Reproduce the desktop checks

Run the following from the workspace root. The [Electron fixture](../tests/e2e/README.md) starts a built app with isolated storage and a local scripted endpoint. The selected scenarios cover tool execution, skills, approvals, context, MCP, workers, steering, follow-ups and persistence.

```sh
pnpm --filter @mico/coding-agent test
pnpm test
pnpm test:coverage
pnpm build
pnpm test:e2e --project=electron tests/e2e/specs/tools.spec.ts tests/e2e/specs/agent-activity.spec.ts tests/e2e/specs/steering.spec.ts tests/e2e/specs/permissions.spec.ts tests/e2e/specs/mcp.spec.ts tests/e2e/specs/compaction.spec.ts tests/e2e/specs/follow-ups.spec.ts tests/e2e/specs/persistence.spec.ts --reporter=list
```

For the current Phase A baseline, `pnpm test` passed **1,794** tests across the workspace: **1,407** in the application suite (including **418** `@mico/coding-agent` and **65** `@mico/agent-core` tests, counted once in the total), **148** `@mico/ui` tests, and **239** `@mico/ai-providers` tests. All five `pnpm test:coverage` reports met their thresholds: `@mico/coding-agent` measured **89.79%** line / **77.76%** branch coverage, `@mico/agent-core` **97.33%** line, `@mico/ai-providers` **98.30%** line, `@mico/ui` **96.72%** line, and the application report **89.78%** line / **80.02%** branch. The 23 selected Electron E2E scenarios were last verified on December 12, 2026 (against the `1,349`-test baseline recorded below) and should be rerun locally after `pnpm build` for full desktop E2E confirmation.

### Historical measurements

On December 12, 2026 (prior to the Phase A progressive harness refactor), the workspace test command passed **1,349** tests, including **270** `@mico/coding-agent` tests (counted once inside the application suite). All five coverage reports met their thresholds, with the `@mico/coding-agent` package report measuring **87.06%** line coverage and **74.71%** branch coverage, and all 23 selected Electron scenarios passed.

The December 10 review compared the earlier projection and batch planner against `e484102a`. The values below predate the current handle index and edit projection. Use the pressure checks above for current behavior.

| Earlier fixture | Baseline | December 10 result |
| --- | ---: | ---: |
| Projected output bytes for 24 successful rounds of Read, Grep, Glob and Bash, each returning 16,384 ASCII bytes | 393,216 | 107,520 |
| Estimated tokens for that request with one user message and no tool definitions | 98,478 | 27,054 |
| Median batch selection time for 2,000 short user messages | 674.25 ms | 17.36 ms |

The earlier projection kept six recent results and 512 bytes of each older one. Each planner input was `Evidence ` followed by its zero-based index, with `Summarize.`, a 12,000-token budget and no previous summary. Both versions reached the same cumulative counts of 750, 1,491 and 2,000 records. The measurements used Node 24.19.0 on an Intel Core Ultra 9 275HX, two warm-ups per version and five timed runs per version in alternating order. Timing covered batch selection alone.

## Live Paired A/B Harness Evaluation, December 17, 2026

Guided by a full review of [Awesome Harness Engineering](https://github.com/ai-boost/awesome-harness-engineering) (~645 curated entries across 2025–2026 primary sources), Mico now ships **Phase B M3** (zero-ALS `TelemetryContext` + `NullableUsageSummary` in `packages/agent-core/src/telemetry.ts`) and **Phase C M2** (the Paired A/B Harness Eval Suite in `packages/coding-agent/src/eval/` with CLI entry `pnpm eval`).

### Methodology & Anti-Cheating Controls

- **Zero-network offline regressions vs. live paired benchmarks**: Deterministic CI tests in [`eval-suite.test.ts`](../packages/coding-agent/src/eval/eval-suite.test.ts), [`middleware.test.ts`](../packages/coding-agent/src/harness/middleware.test.ts), and [`telemetry.test.ts`](../packages/agent-core/src/telemetry.test.ts) run offline via `createFauxChatProvider`. Live benchmarks run separately via `pnpm eval` against `.env` credentials (never logged or traced).
- **10 pre-seeded multi-file defect repositories** (`EVAL_SCENARIOS` in [`scenarios.ts`](../packages/coding-agent/src/eval/scenarios.ts)): `lru-ttl-cache`, `csv-rfc4180`, `semver-ranges`, `dag-scheduler`, `template-xss-engine`, `module-graph-bundler`, `ini-config-merger`, `token-bucket-limiter`, `unified-diff-applier`, and `sql-query-builder`.
- **Negative-control & tamper-proof hidden grading** ([`grader.ts`](../packages/coding-agent/src/eval/grader.ts)): Every seeded repo must fail on unmodified code before any trial starts (**10/10 verified**). After a trial ends, only editable `src/` files are copied onto a pristine checkout, any workspace test modification is flagged (`testTampered`), and both pristine visible tests and read-only hidden tests execute directly via `execFile(node, ['--test', ...])` with zero shell pipes masking exit codes.
- **Counterbalanced AB/BA interleaving & isolated cache keys** ([`runner.ts`](../packages/coding-agent/src/eval/runner.ts)): Even scenarios run A→B and odd scenarios run B→A with unique per-trial `sessionId`s so arms never bleed KV cache into each other. Unavailable usage stays strictly `null` (`usageStatus: 'complete' | 'partial' | 'missing'`), never coerced to `0`.
- **Exact small-sample statistics** ([`statistics.ts`](../packages/coding-agent/src/eval/statistics.ts)): Wilson 95% CIs, exact two-sided McNemar binomial test for solve rate, exact paired sign-flip permutation tests ($2^n$ for $n \le 14$; seeded Monte Carlo for $n > 14$), paired bootstrap 95% CIs, Hodges–Lehmann median paired delta, and paired Cohen's $d_z$.

### Trace-Driven Optimization Findings (`glm-5-3-flash-260828`, Dual Protocol)

Live probes and three iterative paired A/B cycles on `glm-5-3-flash-260828` across `anthropic-compatible` and `openai-compatible` surfaced four concrete findings before finalizing **Frontier v3**:

1. **OpenAI-compatible usage blindness fixed at L1–L3**: `openai-compatible` only requested `stream_options: { include_usage: true }` when `collectPerformanceMetrics: true` was passed. Plumbing `collectPerformanceMetrics: true` through `PreparedStepInput` lifted OpenAI live usage coverage from **0% to 90–100%** while preserving L0 adapter backward compatibility.
2. **Anthropic unbounded thinking trap**: On gateways that reject `thinking: { type: 'disabled' }` (HTTP 400) and default to unbounded thinking when `thinking` is omitted, `thinkingEffort: 'none'` streamed >139 KB of `thinking_delta` per step (0/3 90 s timeouts). Using `thinkingEffort: 'low'` (`adaptive` + `output_config.effort: 'low'`) cut single-step latency from >20 s to 1.5 s.
3. **Excessive-verification regression caught before shipping (v1 & v2, confirming [`arXiv:2608.11888`](https://arxiv.org/abs/2608.11888) and [`FreeHand arXiv:2612.02442`](https://arxiv.org/abs/2612.02442))**:
   - **v1** (OpenAI 10-pair AB/BA with unconditional `requireSpecAudit: true`): raised hidden-test correctness from `70%` to `80%`, **but** added **+24,050 ms** mean latency (`p = 0.0352`) and pushed 3 already-passing trials past the 120 s deadline (`5/10` vs `6/10` clean pass).
   - **v2** (Anthropic 8-pair pilot switching a Flash-tier model to `promptPreset: 'minimal'` + edge-case verification prose): lowered Step 1 below the server's prefix-cache minimum threshold and induced 11–17 step ad-hoc test spirals on `dag-scheduler`, `template-xss-engine`, and `ini-config-merger`.
4. **Frontier v3 (pure structural ACI + default caching, keeping `promptPreset: 'standard'` identical across arms)**: Combines `cacheRetention: 'short'`, `createLocalContextSnapshotExtension()` (immutable attributed `role: 'user'` workspace snapshot), `createEditFeedbackAndBreakerExtension()` (windowed diff feedback + 2-strike edit circuit breaker), and `createVerificationGateExtension({ requireSpecAudit: false })` (pure SemaPLC *Edit-Voids-Verdicts* gate), alongside core fixes in `RepeatedToolFailures`, `cut-point.ts`, `bash-tool.ts`, `edit-tool.ts`, `search-tool.ts`, `workspace-harness.ts`, and `delegate-research-tool.ts`.

### Live Paired A/B Results — Frontier v3 vs. Phase A Baseline (40 Live Trials / 20 AB/BA Pairs)

Model: `glm-5-3-flash-260828` · `thinkingEffort: 'low'` · `maxSteps: 18` · `timeoutMs: 120,000` · `promptPreset: 'standard'` & `toolProfile: 'standard'` fixed across both arms · `0` tampered tests across all 40 trials.

| Scope | Arm A · Phase A Baseline | Arm B · Frontier v3 | Paired Delta (B - A) | 95% Bootstrap CI | Exact Perm / McNemar $p$ |
| --- | ---: | ---: | ---: | --- | ---: |
| **Anthropic Solve Rate** (10 pairs) | `5/10` (50.0%) | **`7/10` (70.0%)** | **+20.0 pp** (B wins 2, A wins 0) | `[0.0, +50.0]` pp | `0.5000` |
| **Anthropic Steps / Task** | `10.10` | **`7.50`** | **`-2.60` (-25.7%)** | `[-4.60, -0.70]` | **`0.0430`** |
| **Anthropic Uncached Input Tokens** (9 complete) | `19,765` | **`15,190`** | **`-4,575` (-23.1%)** | `[-8,829, -1,246]` | **`0.0156`** |
| **Anthropic Total Tokens** (9 complete) | `51,300` | **`41,460`** | **`-9,841` (-19.2%)** | `[-25,166, +3,069]` | `0.2422` |
| **Anthropic Duration** | `56,748 ms` | **`49,244 ms`** | **`-7,505 ms` (-13.2%)** | `[-19,557, +2,773]` | `0.2578` |
| **OpenAI Solve Rate** (10 pairs) | `7/10` (70.0%) | **`7/10` (70.0%)** | `0.0 pp` (B wins 1, A wins 1) | `[-30.0, +30.0]` pp | `1.0000` |
| **OpenAI Steps / Task** | `9.60` | **`7.50`** | **`-2.10` (-21.9%)** | `[-4.50, +0.10]` | `0.1543` |
| **OpenAI Uncached Input Tokens** (9 complete) | `17,979` | **`13,536`** | **`-4,444` (-24.7%)** | `[-8,954, -1]` | `0.1133` |
| **OpenAI Total Tokens** (9 complete) | `52,645` | **`36,467`** | **`-16,178` (-30.7%)** | `[-39,090, +4,235]` | `0.1992` |
| **Pooled Solve Rate** (20 pairs / 40 trials) | `12/20` (60.0%) | **`14/20` (70.0%)** | **+10.0 pp** (B wins 3, A wins 1) | Wilson: `[38.7%, 78.1%]` → `[48.1%, 85.5%]` | `0.6250` |
| **Pooled Steps / Task** (20 pairs) | `9.85` | **`7.50`** | **`-2.35` (-23.9%)** ($d_z = -0.66$) | `[-4.0, -0.8]` | **`0.0111`** |
| **Pooled Uncached Input Tokens** (18 complete) | `18,872` | **`14,363`** | **`-4,509` (-23.9%)** ($d_z = -0.69$) | `[-7,489, -1,713]` | **`0.0083`** |
| **Pooled Total Tokens** (18 complete) | `51,973` | **`38,964`** | **`-13,009` (-25.0%)** ($d_z = -0.44$) | `[-26,942, -802]` | `0.0788` |
| **Pooled Wall-Clock Duration** (20 pairs) | `56,572 ms` | **`53,502 ms`** | **`-3,070 ms` (-5.4%)** (HL `-4,062 ms`) | `[-14,006, +8,832]` | `0.6167` |
| **Pooled Tokens / Solved Task (CAPO)** | `77,959` | **`60,574`** | **`-17,385` (-22.3%)** | — | — |

### Reproduce the Paired A/B Evals Locally

```sh
# 1. Verify all 10 negative controls fail on unmodified seeded repos (zero network)
pnpm eval --suite negative-control

# 2. Run offline deterministic telemetry, middleware, and paired eval unit tests
pnpm exec vitest run packages/agent-core/src/telemetry.test.ts packages/coding-agent/src/harness/middleware.test.ts packages/coding-agent/src/eval/eval-suite.test.ts

# 3. Run live dual-protocol AB/BA paired eval against .env (requires MICO_E2E_* variables)
pnpm eval --suite paired-ab --protocol both --thinking low --max-steps 18 --timeout-ms 120000
```

## Open capabilities and acceptance criteria

![Progressive Mini Harness Evolution Roadmap (Phase A -> B -> C)](diagrams/harness/05-mini-harness-roadmap.svg)

*Phase A (L0–L5 foundation), Phase B M3 (zero-ALS `TelemetryContext`), and Phase C M2 (Paired A/B Harness Eval Suite + Frontier v3 middleware) are landed. The open criteria below gate the remaining Phase B upgrades (virtual/sandboxed `WorkspaceOperations`, desktop L4 mid-turn compaction & tree UI, programmable subagents) and Phase C frontier milestones (worktree writable workers, semantic memory consolidation, durable parked tasks). See the full [Mini Harness Evolution Roadmap](harness-architecture.md#mini-harness-evolution-roadmap-phase-a--phase-b--phase-c) and [Interactive explorer](diagrams/harness-explorer.html).*

1. **Generative checkpoints inside an active turn.** [Anthropic's context engineering guidance](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) describes the trade-off between reducing history and keeping crucial details. Cut-point mid-turn auto-compaction is implemented in L3 `createWorkspaceHarness` (now preserving pending steering and excluding failed edits from `<modified-files>`). In L4 desktop (`CodingAgent` + SQLite), mandatory overflow still stops at a settled boundary until opt-in UI controls, interruption tests during mid-turn summary generation, single-execution mutation verification, and Constraint Pinning (`arXiv:2606.22528`) land.
2. **Worktree-isolated writable workers (Phase C M1).** The [OpenAI Harness Engineering guide](https://openai.com/index/harness-engineering/) and [Codex workflow guide](https://developers.openai.com/blog/mastering-codex-remote-for-engineering) use separate git worktrees per writable worker. Keep orchestration, secrets, and config/hooks strictly outside the sandbox; probe pairwise and N-way textual conflicts in memory with `git merge-tree --write-tree` without touching the user's uncommitted working tree; verify virtual merged commits in an ephemeral worktree before landing; and prove lift over a single-agent baseline in `pnpm eval` (`Carpool` discipline: multi-agent overhead runs 1.5–3.3× tokens unless justified).
3. **Semantic memory consolidation (Phase C M3).** Never replace live deterministic `rg`/`glob` code search with vector RAG (0/11 production harnesses use code embeddings per [`arXiv:2609.00006`](https://arxiv.org/abs/2609.00006)). Benchmark cross-session semantic/hybrid recall strictly against Mico's lexical `SearchMemory` / BM25 baseline on paraphrase recall, precision, bi-temporal validity tombstones (`valid_from`/`valid_to`), file-hash staleness after refactors, cross-project isolation, and write-path poisoning defenses (mandatory provenance + explicit user approval per [`arXiv:2609.13889`](https://arxiv.org/abs/2609.13889)).
4. **Durable parked tasks and goal schedulers (Phase C M4).** Combine the Pi Durable **Effect Sandwich** (`persist intent -> execute -> persist result`), deterministic idempotency keys + local WAL action ledger + post-crash target reconciliation ([`arXiv:2611.23353`](https://arxiv.org/abs/2611.23353): idempotency keys alone still produce 117/200 duplicate effects), aligned context+workspace checkpoints (`AgentRewind`), persisted monotonic safety ceilings (wall-clock, steps, tokens, resumes), non-restoration of stale session-scoped permissions across restarts ([`arXiv:2604.14228`](https://arxiv.org/abs/2604.14228)), and strict unknown-tool-outcome blocking before auto-resuming any unattended goal.
