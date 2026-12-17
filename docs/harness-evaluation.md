# Evaluating long coding sessions

[简体中文](harness-evaluation.zh-CN.md) · [Architecture](harness-architecture.md) · [Interactive explorer](diagrams/harness-explorer.html) · [Execution guide](agent-harness.md)

Mico's [session lifecycle](design.md#main-ai-modules) separates deterministic contract checks from live model quality. Scripted `createFauxChatProvider` tests verify delivery, recovery, isolation, and UI contracts offline. Measuring actual coding quality, latency, cache hit rate, and harness lift requires **live API runs** via `pnpm eval` against real provider endpoints.

## Local contract checks

| Question | Evidence |
| --- | --- |
| Can I add work while a reply streams without interrupting it? | [Electron follow-up scenarios](../tests/e2e/specs/follow-ups.spec.ts) verify request order across navigation, stop/relaunch, message removal, and resume. [Session tests](../src/main/ai/conversation/runtime.test.ts) reject stale text and out-of-order dispatch. |
| Can I find out why work has stopped? | [Approval scenarios](../tests/e2e/specs/permissions.spec.ts) verify pending approvals across sidebar navigation and cancelled commands leaving no file. [Research scenarios](../tests/e2e/specs/agent-activity.spec.ts) verify surviving reports and saved handoffs after relaunch. |
| Does the agent repeat an unsuccessful action indefinitely? | [Permission tests](../packages/coding-agent/src/tools/permissions.test.ts) separate repeated denied writes from fresh decisions. [Loop tests](../packages/agent-core/src/model-loop.test.ts) check repeated failed batches, pure-error oscillations, and post-withdrawal attempts. |
| What survives input pressure? | [Projection tests](../packages/coding-agent/src/context/provider-input.test.ts) check multibyte previews, worker failures, and continuation metadata. [Turn tests](../src/main/ai/conversation/turn.test.ts) verify model input against the journal and handoff isolation. [Host tests](../src/main/ai/conversation/conversations.test.ts) verify settled prefixes stay eligible for compaction after a budget stop. |

## Design primitives and local checks

Each row maps an architectural constraint (indexed via [Awesome Harness Engineering](https://github.com/ai-boost/awesome-harness-engineering)) to its owning local check. Thresholds are Mico policies; third-party numbers belong to the cited workloads.

| Area and source | Local invariant and test |
| --- | --- |
| Deferred tool catalog · [Anthropic advanced tool use](https://www.anthropic.com/research/advanced-tool-use) | `SearchMcpTools` / `CallMcpTool` paginate schemas locally; MCP host validates saved server/tool revision after approval. [MCP tool tests](../packages/coding-agent/src/tools/mcp-tools.test.ts), [host tests](../src/main/ai/mcp/servers.test.ts), [E2E](../tests/e2e/specs/mcp.spec.ts). |
| Steering vs. queuing · [OpenAI Codex](https://developers.openai.com/blog/mastering-codex-remote-for-engineering) | Queued follow-ups and mid-turn steering have distinct delivery boundaries; stopped work never forwards unused corrections. [Steering E2E](../tests/e2e/specs/steering.spec.ts), [host tests](../src/main/ai/conversation/conversations.test.ts). |
| Loop & verification · [LangChain Deep Agents](https://www.langchain.com/blog/improving-deep-agents-with-harness-engineering), [Rethinking Verification](https://arxiv.org/abs/2610.34577) | Sliding-window `RepeatedToolFailures` detects interleaved tool oscillation without early withdrawal; `VerificationGate` enforces SemaPLC Edit-Voids-Verdicts, pipe exit-code guards, and optional `file:line` citation checks; `SpecCritic` audits compact windowed diffs against pre-edit baselines; `createReasoningSandwichExtension` schedules per-step thinking effort without busting cached prefixes. [Middleware tests](../packages/coding-agent/src/harness/middleware.test.ts), [optimization tests](../packages/coding-agent/src/harness/harness-optimizations.test.ts). |
| Planning & handoffs · [Planfence](https://arxiv.org/abs/2609.03340), [Anthropic long-running agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) | `RecordTaskProgress` stamps SHA-256 `dependencies` for referenced workspace files and `prepareHandoff` flags stale derivations (`findStaleTaskDependencies`); applied corrections retire earlier saved handoffs. [Replay tests](../src/main/ai/conversation/runtime-replay.test.ts), [optimization tests](../packages/coding-agent/src/harness/harness-optimizations.test.ts). |
| Context delivery · [SoL-Pi](https://github.com/NVlabs/SoL-Pi), [Scroll](https://arxiv.org/abs/2608.21690) | [Projection](../packages/coding-agent/src/context/provider-input.ts) substitutes handles for duplicate or oversized observations and monotonically latches compacted ceilings (`TurnObservations.latchBudget`); `Bash` shortening stays tail-biased. [Paging tests](../packages/coding-agent/src/tools/read-tool-result.test.ts), [projection tests](../packages/coding-agent/src/context/provider-input.test.ts). |
| Compaction · [Pi cut points](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/compaction.ts), [Compaction Cliff](https://arxiv.org/abs/2608.22752), [Governance Decay](https://arxiv.org/abs/2606.22528), [AgentRewind](https://arxiv.org/abs/2608.14380) | [Summary planning](../packages/coding-agent/src/context/summary-input-plan.test.ts) prefers complete exchanges; hot-cache summaries keep tools with negotiated `toolChoice: 'none'`; genuine user-only `<pinned-constraints>` survive multi-round compactions without tool-output injection; `WorkspaceHarness` pairs tree rollback with `checkpointWorkspace`/`rewindWorkspace`. [Cut-point tests](../packages/coding-agent/src/context/cut-point.test.ts), [optimization tests](../packages/coding-agent/src/harness/harness-optimizations.test.ts). |
| Tool ACI & runtime · [Pi Read](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/tools/read.ts), [Agents Learn Their Runtime](https://arxiv.org/abs/2603.01209), [nah](https://github.com/manuelschipper/nah) | [Read](../packages/coding-agent/src/tools/file-tools.test.ts) scans bounded windows; `Edit` preserves BOM/CRLF and runs post-write syntax checks; `Bash` classifies pipe/env-hijack/destructive intents (`classifyBashCommandIntent`) and supports opt-in macOS Seatbelt write containment; MCP pools revision-pinned stateful sessions across calls. [Host MCP tests](../src/main/ai/mcp/servers.test.ts), [optimization tests](../packages/coding-agent/src/harness/harness-optimizations.test.ts). |
| Skills & trust boundaries · [OpenAI skill routing](https://developers.openai.com/blog/skills-shell-tips), [OWASP Excessive Agency](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/) | Repo guidance, snapshots, and skill metadata never enter the system role. Indirect-execution directories (`.husky`, `.github`, `.cursor`, `.codex`, `.pi`, `.agents`, `.gemini`) and startup files (`.npmrc`, `.yarnrc*`, `.gitmodules`, `.envrc`, `AGENTS.md`, `CLAUDE.md`) require approval even in `acceptEdits` mode. [Skill tests](../packages/coding-agent/src/tools/skill-tools.test.ts), [approval tests](../packages/coding-agent/src/tools/permissions.test.ts). |
| Memory & state · [Anthropic memory layers](https://www.anthropic.com/research/components-of-agent-memory), [LongMemEval](https://arxiv.org/abs/2410.10813) | Scoped lexical retrieval checks CJK near matches, full-width keys, byte caps, and deletion staleness. [Memory tests](../src/main/ai/memory/memories.test.ts), [conversation memory tests](../src/main/ai/conversation/memory.test.ts). |
| Orchestration & observability · [OpenAI agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/), [fault injection](https://arxiv.org/abs/2611.23353) | [Workers](../packages/coding-agent/src/tools/delegate-research-tool.test.ts) reuse per-worker prompt caches (`cacheRetention: 'short'`, synthesis `toolChoice: 'none'`); [eval runner](../packages/coding-agent/src/eval/runner.ts) flags `luckyPass`, `dirty_worktree`, and multi-turn `compactAfterTurns` constraint survival; [telemetry](../packages/agent-core/src/telemetry.test.ts) and [diagnostics](../src/main/ai/conversation/diagnostics.test.ts) emit content-free spans/counters. |

### Progressive harness contract suites (L0–L5)

- **L0 (`@mico/ai-providers`)**: [faux-provider.test.ts](../packages/ai-providers/src/__tests__/faux-provider.test.ts), [anthropic-compatible.test.ts](../packages/ai-providers/src/__tests__/adapters/anthropic-compatible.test.ts), and [transform-messages.test.ts](../packages/ai-providers/src/__tests__/transform-messages.test.ts).
- **L1 (`@mico/agent-core`)**: [agent-controller.test.ts](../packages/agent-core/src/agent-controller.test.ts), [model-loop.test.ts](../packages/agent-core/src/model-loop.test.ts), and [telemetry.test.ts](../packages/agent-core/src/telemetry.test.ts).
- **L2/L3/L5 (`@mico/coding-agent`)**: [minimal-harness.test.ts](../packages/coding-agent/src/harness/minimal-harness.test.ts), [workspace-harness.test.ts](../packages/coding-agent/src/harness/workspace-harness.test.ts), [test-harness.test.ts](../packages/coding-agent/src/harness/test-harness.test.ts), [middleware.test.ts](../packages/coding-agent/src/harness/middleware.test.ts), [harness-optimizations.test.ts](../packages/coding-agent/src/harness/harness-optimizations.test.ts), [session-tree.test.ts](../packages/coding-agent/src/session/session-tree.test.ts), [jsonl-session-store.test.ts](../packages/coding-agent/src/session/jsonl-session-store.test.ts), [runner.test.ts](../packages/coding-agent/src/extensions/runner.test.ts), [edit-diff.test.ts](../packages/coding-agent/src/tools/edit-diff.test.ts), and [file-mutation-queue.test.ts](../packages/coding-agent/src/tools/file-mutation-queue.test.ts).
- **Context pressure fixtures**: `pnpm exec vitest run packages/coding-agent/src/context/provider-input.test.ts src/main/ai/conversation/turn.test.ts` verifies duplicate observation compression (>=16,256 bytes saved on repeated 16 KiB results), retry survival on 65 KiB writes under a 12,000-token budget, and UTF-16 handle resumption against historical bytes even after disk changes.

### Reproduce local verification gates

Treat `package.json` scripts and [testing.md](testing.md#coverage-gate) as the executable authority for current test counts and coverage thresholds:

```sh
pnpm lint && pnpm typecheck && pnpm test:lint
pnpm test && pnpm test:coverage && pnpm build
pnpm test:e2e --project=electron tests/e2e/specs/tools.spec.ts tests/e2e/specs/agent-activity.spec.ts tests/e2e/specs/steering.spec.ts tests/e2e/specs/permissions.spec.ts tests/e2e/specs/mcp.spec.ts tests/e2e/specs/compaction.spec.ts tests/e2e/specs/follow-ups.spec.ts tests/e2e/specs/persistence.spec.ts --reporter=list
```

## Paired A/B Harness Evaluation

Live harness changes are evaluated through [`packages/coding-agent/src/eval/`](../packages/coding-agent/src/eval/index.ts) (`pnpm eval`) against real provider endpoints configured in `.env` (credentials are never logged or traced).

### Methodology & anti-cheating controls

- **Live API evaluation vs. offline contract tests**: Offline tests in [`eval-suite.test.ts`](../packages/coding-agent/src/eval/eval-suite.test.ts) verify grader tamper detection, statistics, and runner wiring only. Real harness lift is established exclusively via live API streaming runs (`pnpm eval --suite paired-ab`).
- **10 core multi-file defect repos + 3 long-horizon observation-pressure repos + 2 5-turn compaction-cliff repos** ([`scenarios.ts`](../packages/coding-agent/src/eval/scenarios.ts), [`scenarios-long-horizon.ts`](../packages/coding-agent/src/eval/scenarios-long-horizon.ts), [`scenarios-compaction-cliff.ts`](../packages/coding-agent/src/eval/scenarios-compaction-cliff.ts)): core `paired-ab` covers `lru-ttl-cache`, `csv-rfc4180`, `semver-ranges`, `dag-scheduler`, `template-xss-engine`, `module-graph-bundler`, `ini-config-merger`, `token-bucket-limiter`, `unified-diff-applier`, and `sql-query-builder`; `long-horizon-cache` runs `log-pipeline-retention`, `ledger-reconciler-audit`, and `config-migration-matrix` (>125 KiB fixtures each) with `toolProfile: 'full'` and `enableObservations: true`; `compaction-cliff` runs `compaction-cliff-policy-engine` and `compaction-cliff-rate-ledger` (5 turns, 4 compactions via `compactAfterTurns: [1, 2, 3, 4]`, frozen-file + output-marker `outputValidator`, and `strictHygiene: true`).
- **Negative-control, tamper-proof & Change Hygiene grading** ([`grader.ts`](../packages/coding-agent/src/eval/grader.ts)): Every unmodified seed repo must fail both visible and hidden tests (`pnpm eval --suite negative-control`, **15/15 verified**). Grading copies only editable `src/` files onto a clean base checkout, flags test tampering (`testTampered`), detects stray/temporary workspace files outside editable prefixes (`strayFiles` / `hygieneClean`), and runs visible + read-only hidden suites via direct `execFile(node, ['--test', ...])` with zero shell pipes masking exit codes.
- **Counterbalanced AB/BA interleaving, fault isolation & cache/cost metrics** ([`runner.ts`](../packages/coding-agent/src/eval/runner.ts)): Even scenarios run A→B and odd scenarios run B→A with unique per-trial `sessionId`s so arms never bleed KV cache. Pairs hit by `provider_error` are withheld into `blockedPairs` rather than polluting solve-rate statistics. Reports track `cacheWriteTokens`, token-weighted cohort PCHR, Step-2+ marginal PCHR, redundant read ratio, and normalized reference USD cost per solved task while keeping unavailable usage strictly `null`.
- **Small-sample statistics & multi-repeat reliability** ([`statistics.ts`](../packages/coding-agent/src/eval/statistics.ts)): Wilson 95% CIs, exact two-sided McNemar test, exact paired sign-flip permutation tests, paired bootstrap 95% CIs, Hodges–Lehmann median paired delta, paired Cohen's $d_z$, and exact combinatorial `pass@k` / `pass^k` stability estimators (`--repeats >= 2`).

### Protocol traps & empirically rejected approaches

Preserve these findings so future harness iterations do not re-introduce verified regressions:

1. **OpenAI-compatible usage blindness trap**: `openai-compatible` only sends `stream_options: { include_usage: true }` when `collectPerformanceMetrics: true` is set on `PreparedStepInput`. L1 `AgentController`, L2/L3 `createMinimalHarness`, and L4 `turn-context.ts` all enable it by default (lifting live OpenAI usage coverage from 0% to 90–100% without changing L0 adapter contracts).
2. **Anthropic omitted-`thinking` trap (turns & compaction)**: Gateways that reject `thinking: { type: 'disabled' }` (HTTP 400) may default to unbounded thinking when `thinking` is omitted (>139 KB `thinking_delta`, 90 s timeouts). The same trap hits multi-round `compact()` if `buildHotCacheRequest` / `prepareTextInput` hardcode `thinkingEffort: 'none'` (measured at 116–144 s across 4 compactions with 3/4 timeouts/20k-char overflows on `compaction-cliff`). Use `thinkingEffort: 'low'` (`adaptive` + `output_config.effort: 'low'`) and propagate bounded `low`/`minimal` effort during compaction (`WorkspaceHarness.compact()` dropped Anthropic `compaction-cliff` to 102–146 s with 4/4 pass).
3. **Rejected — unconditional L2 `requireSpecAudit: true`** (confirms [`arXiv:2608.11888`](https://arxiv.org/abs/2608.11888)): Added **+24,050 ms** mean latency (`p = 0.0352`) on live OpenAI runs and pushed 3 already-passing tasks past the 120 s deadline. Kept opt-in (`false` by default).
4. **Rejected — Flash-tier `promptPreset: 'minimal'` and verbose edge-case verification checklists in system prompt** (confirms [`FreeHand arXiv:2612.02442`](https://arxiv.org/abs/2612.02442) & [`arXiv:2608.11888`](https://arxiv.org/abs/2608.11888)): Switching Flash models to `minimal` dropped Step 1 below server prefix-cache thresholds; adding verbose edge-case checklists to `WORKING_METHOD_POLICY` triggered 11–18 step verification spirals that doubled latency on `module-graph-bundler` and `ini-config-merger`.
5. **Rejected — same-model Flash L3 `SpecCritic`**: Even when budget-gated and tool-free, using the same Flash model to audit its own code added **+8.3 s** mean latency on Anthropic (`outputTokens +491, p = 0.0352`), regressed OpenAI solve rate (`7/10 → 5/10`, `totalTokens +9,400, p = 0.0469`) via false-positive rework loops on solved tasks (`semver-ranges`, `ini-config-merger`), and still missed same-model arithmetic blind spots (`token-bucket-limiter`). `createSpecCriticExtension` stays strictly opt-in (`--spec-critic`) for heterogeneous stronger-model critic escalation.
6. **Rejected — `.min(1)` on optional `Edit.additional_edits`**: Flash models frequently pass `additional_edits: []` on single edits, triggering `error:validation` loops (`edits=11(e:3)`). Removing `.min(1)` eliminated edit errors completely (`0/40` live trials).

### Live paired A/B reference baseline (`glm-5-3-flash-260828`, Dual Protocol)

Setup: `glm-5-3-flash-260828` · `thinkingEffort: 'low'` · `maxSteps: 18` · `timeoutMs: 120,000` · `promptPreset: 'standard'` & `toolProfile: 'standard'` locked across arms · `0` tampered tests and **`0` edit errors** across all 40 live Frontier v4 trials.

**Frontier v4 Structural** combines core ACI upgrades (`Edit` atomic `additional_edits` + numbered mismatch snippets + fast post-write syntax checks, tail-biased ANSI-stripped `Bash`, `--max-columns 500` multi-threaded `Grep`) with `cacheRetention: 'short'`, session-isolated BFS + line-count + export-outline `LocalContextSnapshot`, canonical-path `EditFeedbackAndBreaker`, and hardened `VerificationGate` (pipe exit-code guard, no bare `node -e`, cross-edit stall hash, 72% tail `TimeBudget`).

| Scope (Live Dual-Protocol AB/BA) | Arm A · Standard (Uncached) | Arm B · Frontier v4 Structural | Paired Delta (B - A) | 95% Bootstrap CI | Exact Perm / McNemar $p$ |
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

Cumulative progression vs. the pre-optimization Phase A uncached baseline (same model, 20 pairs / 40 live trials): pooled steps **`9.85 → 7.50 (v3) → 7.20 (v4)` (-26.9%)**, wall-clock **`56,572 → 53,502 → 50,525 ms` (-10.7%; Anthropic `56.7s → 45.7s`, solve rate `50% → 80%`)**, and CAPO **`77,959 → 60,574 → 56,297 tok/pass` (-27.8%)**.

#### Long-horizon cache (`--repeats 3`, 18 pairs / 36 trials) & 5-turn `compaction-cliff` (8 trials)

Same model (`glm-5-3-flash-260828`, `thinkingEffort: 'low'`, `maxSteps: 20`, `timeoutMs: 180,000`, `0` tampered tests, `100%` clean hygiene, `0` lucky passes):

| Suite & Protocol | Arm A · Baseline | Arm B · Frontier v4 | Paired Delta (B - A) | 95% CI / Exact Perm $p$ |
| --- | ---: | ---: | ---: | ---: |
| **`long-horizon-cache` · OpenAI** (9 pairs) | Pass `9/9` · Step-2+ `71.2%` · Uncached `16,811` · `$0.0925` | Pass `8/9` · Step-2+ **`88.3%`** · Uncached **`10,350`** · **`$0.0744`** | Step-2+ **`+17.1 pp`** (9/9 wins) · Uncached **`-38.4%`** · Cost **`-19.6%`** | `p = 0.0039` / `p = 0.0039` / `p = 0.0234` |
| **`long-horizon-cache` · Anthropic** (9 pairs) | Pass `8/9` (`pass^3 66.7%`) · Step-2+ `75.3%` · `50.2 s` · `$0.1237/solved` | Pass **`9/9` (`pass^3 100%`)** · Step-2+ **`83.2%`** · **`40.2 s`** · **`$0.0858/solved`** | Pass `+11.1 pp` · Step-2+ **`+7.9 pp`** · Uncached **`-29.4%`** · Time `-19.9%` | `[+1.3, +14.4]` pp (`p = 0.0664`) / `p = 0.0586` |
| **`compaction-cliff` · Dual Protocol** (4 pairs / 8 trials, 5 turns × 4 compactions) | Anthropic `2/2` (`124.4 s`, Step-2+ `64.4%`) · OpenAI `2/2` (`106.4 s`, Step-2+ `62.1%`) | Anthropic **`2/2` (`110.6 s`, Step-2+ `66.2%`)** · OpenAI **`2/2` (`114.0 s`, Step-2+ `64.4%`)** | **8/8 pass** (100% frozen contract & Turn-1 constraint marker survival) · Steps `-1.0` both protocols | Anthropic `-13.9 s` / TTFT `-407 ms` · Cohort Step-2+ `+1.8` / `+2.3 pp` |

### Reproduce paired A/B evals locally

```sh
# 1. Verify all 15 negative controls (10 core + 3 long-horizon + 2 compaction-cliff) fail unmodified (zero network)
pnpm eval --suite negative-control

# 2. Run live dual-protocol AB/BA paired eval against real .env API endpoints
pnpm eval --suite paired-ab --protocol both --thinking low --max-steps 18 --timeout-ms 120000

# 3. Run live long-horizon observation-pressure & cache stability eval (>125 KiB fixtures, observations on)
pnpm eval --suite long-horizon-cache --protocol both --thinking low --max-steps 20 --timeout-ms 180000

# 4. Run live 5-turn compaction-cliff constraint survival & hot-cache toolChoice:none eval (optional --reasoning-sandwich)
pnpm eval --suite compaction-cliff --protocol both --thinking low --max-steps 20 --timeout-ms 180000
```

## Open capabilities and acceptance criteria

![Progressive Mini Harness Evolution Roadmap (Phase A -> B -> C)](diagrams/harness/05-mini-harness-roadmap.svg)

*Foundation (L0–L5), zero-ALS `TelemetryContext`, and the live Paired A/B Eval Suite + Frontier v4 middleware are active. The criteria below gate remaining Phase B upgrades (virtual/sandboxed `WorkspaceOperations`, desktop L4 mid-turn compaction & tree UI, programmable subagents) and Phase C frontier milestones. See [Mini Harness Evolution Roadmap](harness-architecture.md#mini-harness-evolution-roadmap-phase-a--phase-b--phase-c).*

1. **Generative checkpoints inside an active turn.** Cut-point mid-turn auto-compaction runs in L3 `createWorkspaceHarness` (preserving pending steering and omitting failed edits from `<modified-files>`). In L4 desktop (`CodingAgent` + SQLite), overflow stops at a settled boundary until opt-in UI controls, interruption tests during mid-turn summary generation, single-execution mutation verification, and Constraint Pinning ([`arXiv:2606.22528`](https://arxiv.org/abs/2606.22528)) land.
2. **Worktree-isolated writable workers (Phase C M1).** Allocate detached git worktrees per writable worker; keep orchestration, secrets, and config/hooks strictly outside the sandbox; probe conflicts in memory via `git merge-tree --write-tree` without touching the user's working tree; verify merged commits in an ephemeral worktree before landing; and prove live `pnpm eval` lift over a single-agent control (`Carpool` discipline: multi-agent runs cost 1.5–3.3× tokens unless justified).
3. **Semantic memory consolidation (Phase C M3).** Never replace live deterministic `rg`/`glob` code search with vector RAG (0/11 production harnesses use code embeddings per [`arXiv:2609.00006`](https://arxiv.org/abs/2609.00006)). Gate semantic/hybrid cross-session recall against Mico's lexical `SearchMemory` / BM25 baseline on paraphrase recall, precision, bi-temporal tombstones (`valid_from`/`valid_to`), file-hash staleness after refactors, cross-project isolation, and write-path poisoning defenses (mandatory provenance + explicit user approval per [`arXiv:2609.13889`](https://arxiv.org/abs/2609.13889)).
4. **Durable parked tasks and goal schedulers (Phase C M4).** Combine the Pi Durable **Effect Sandwich** (`persist intent -> execute -> persist result`), deterministic idempotency keys + local WAL action ledger + post-crash target reconciliation ([`arXiv:2611.23353`](https://arxiv.org/abs/2611.23353): idempotency keys alone still produce 117/200 duplicate effects), aligned context+workspace checkpoints (`AgentRewind`), persisted monotonic safety ceilings (wall-clock, steps, tokens, resumes), non-restoration of stale session-scoped permissions across restarts ([`arXiv:2604.14228`](https://arxiv.org/abs/2604.14228)), and strict unknown-tool-outcome blocking before auto-resuming any unattended goal.
