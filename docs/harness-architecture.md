# Progressive Coding Agent Harness Architecture

[简体中文](harness-architecture.zh-CN.md) · [Interactive explorer](diagrams/harness-explorer.html) · [Execution guide](agent-harness.md) · [Design principles](design.md) · [Evaluation](harness-evaluation.md)

Mico has two execution paths. Headless agents use `AgentController` with a session tree. Desktop `CodingAgent` calls the same model loop with an execution journal. The levels below describe available capabilities. The desktop runtime can run without creating a workspace harness.

This architecture adapts foundational lessons from [Pi (`@earendil-works/pi-*`)](https://pi.dev) v1.10.0 and frontier harness engineering—minimal tool substrates, cross-provider message normalization, prompt caching, truncated-call guards, pluggable tool operations, append-only session trees, cut-point compaction, typed extension hooks, and deterministic faux-provider testing—while preserving Mico's zero-SDK HTTP providers, fail-closed tool approval policies, and SQLite-backed desktop durability.

Start at the [desktop overview](diagrams/mico-architecture.html). Open **Session host** for the [turn workflow](diagrams/mico-runtime-workflow.html), or select **@mico/coding-agent** to compare **Headless runs** and **Durable turns** in the [Coding Agent map](diagrams/mico-coding-agent.html).

For one model step, follow **@mico/ai-providers** to the [protocol adapters](diagrams/mico-ai-providers.html). Open **Chat Completions** to see [how argument fragments form a call](diagrams/mico-provider-stream.html). From **Agent core**, continue to [tool authorization and recovery](diagrams/mico-tool-execution.html). The [bilingual explorer](diagrams/harness-explorer.html) links five additional views to source files and tests.

![Headless and durable execution share input preparation and the model loop](diagrams/mico-coding-agent.svg)

## Where to change behavior

| If you need to change… | Start here | What stays separate |
| --- | --- | --- |
| Provider history or call IDs | [Provider factory](../packages/ai-providers/src/create-provider.ts) and [replay](../packages/ai-providers/src/replay/) | Each [descriptor](../packages/ai-providers/src/provider-registry.ts) selects its ID rule. The factory repairs history once before the adapter serializes it. [Transport](../packages/ai-providers/src/transport/) handles HTTP errors and feature negotiation. |
| Model responses and tool results | [Model loop](../packages/agent-core/src/loop/model-loop.ts) | [Stream collection](../packages/agent-core/src/loop/assistant-stream.ts) produces one assistant message. The loop journals it before [tool dispatch](../packages/agent-core/src/loop/tool-batch.ts). Results settle live and replay in submission order. |
| Headless tool selection or compaction | [Harness controller](../packages/coding-agent/src/harness/controller.ts) | [Active tools](../packages/coding-agent/src/harness/active-tools.ts) can narrow execution while keeping the declared prefix stable. [Workspace compaction](../packages/coding-agent/src/harness/compaction.ts) uses that prefix for estimates and summaries. |
| Tool concurrency and approval | [Batch scheduling](../packages/coding-agent/src/tools/execution/batch.ts) and [interceptors](../packages/coding-agent/src/tools/execution/interceptors.ts) | Review and execution use the same input snapshot. A hook rewrite triggers a new safety check. Only adjacent, safe calls run together. |
| Interrupted tool calls | [Tool replay](../packages/coding-agent/src/session/tool-replay.ts) | The [SQLite journal](../src/main/ai/session/journal/tool-journal.ts) and [in-memory store](../packages/coding-agent/src/session/memory-session-store.ts) provide start and settlement records. Replay distinguishes an unstarted call from an unknown outcome. |
| Desktop requests and approval prompts | [Chat sessions](../src/renderer/hooks/chat/use-chat-sessions.ts), [preload API](../src/preload/desktop-api.ts), [IPC registration](../src/main/ipc/register.ts) | Preload maps the [manifest](../src/shared/IpcChannel.ts) to `window.api`. Main verifies the sender, then [validates invoke inputs and outputs](../src/main/ipc/define-channel.ts). [ToolApprovals](../src/main/ai/session/approvals.ts) checks the responding window. [PendingApprovalStore](../src/renderer/hooks/chat/pending-approvals.ts) tracks prompts for display. |
| Model settings and retries | [Models](../src/main/ai/models/models.ts) | The [provider library](../src/main/ai/models/provider-library.ts) joins enabled model entries to enabled providers and consults the saved selection for global lookups. [Instance cache keys](../src/main/ai/models/provider-cache.ts) include credentials. The retry profile digest excludes `apiKey`, so a corrected key can be used without changing the endpoint. |
| Headless defaults, workspace branches or test fixtures | [Minimal](../packages/coding-agent/src/harness/minimal.ts), [workspace](../packages/coding-agent/src/harness/workspace.ts), [test](../packages/coding-agent/src/harness/test.ts) | Desktop admission and recovery live in [runtime/turn](../packages/coding-agent/src/runtime/turn/). |
| Project guidance or skill discovery | [Workspace sources](../packages/coding-agent/src/workspace/sources.ts) | Explicit guidance, even an empty string, overrides discovery. Skills have their own switch and home directory. [Workspace snapshots](../packages/coding-agent/src/workspace/snapshot.ts) restore files independently of the session tree. |
| Input pressure | [Cut points and summaries](../packages/coding-agent/src/context/compaction/) | The [durable compactor](../packages/coding-agent/src/runtime/compaction/compactor.ts) rechecks the source and model before committing. [Automatic admission](../packages/coding-agent/src/runtime/compaction/automatic.ts) can compact once before opening a fresh turn. |
| Optional model behavior | [Built-in extensions](../packages/coding-agent/src/extensions/builtin/frontier.ts) | The [runner](../packages/coding-agent/src/extensions/runner.ts) executes the supplied hooks. The verification gate, critic and evaluation runner share [command detection](../packages/coding-agent/src/extensions/builtin/verification-command.ts). |
| File changes | [Filesystem tools](../packages/coding-agent/src/tools/filesystem/) | Edit and Write serialize mutations per path and share syntax feedback. [Operations](../packages/coding-agent/src/tools/operations/) implement disk access, subprocess cleanup and platform sandboxing. |
| Evaluation coverage | [Scenario selection](../packages/coding-agent/src/eval/scenarios/index.ts) | The [grader](../packages/coding-agent/src/eval/grader.ts) checks the resulting workspace independently of the agent. |

## Layered Harness Spectrum

![L0–L5 Progressive Harness Spectrum & Enforced Package Seams](diagrams/harness/01-architecture-spectrum.svg)

*Static view of the L0–L5 layer stack and the orthogonal L5 verification & seam rail (`architecture/process-imports`). Open [diagrams/harness-explorer.html](diagrams/harness-explorer.html) for interactive source inspection and path tracing.*

| Level | Entry Point | Owning Package | What It Adds | Primary Use Cases |
| --- | --- | --- | --- | --- |
| **L0** | `createChatProvider`, `createFauxChatProvider` | `@mico/ai-providers` | Normalized streaming, read-only `provider`/`modelId`/`isAdaptiveThinking` metadata, cross-provider replay hygiene (`transformMessages` with orphan `tool-result` cleanup & hashed `clampPromptCacheKey`), isolated feature negotiation, prompt caching, complete `ProviderUsage`, tool-call JSON repair, safe error classification (retryable `overloaded_error`, non-retryable 429 quota) | Direct model transport, protocol testing, scripted deterministic backends |
| **L1** | `runModelLoop`, `createAgentController` | `@mico/agent-core` | Multi-step loop (`maxSteps`/`remainingSteps`/`elapsedMs` step contexts, `StepLimitError`), cache-preserving `toolChoice: 'none'` (`cacheRetention !== 'none'`), assistant provenance, 3-warn/5-disable oscillating `RepeatedToolFailures` + target-scoped clearing, `Retry-After` ceiling guard, `TextGeneration` telemetry/usage & `maxReasoningChars`, `ExecutionJournal.recordContinuationPrompt`, aligned cache-coverage telemetry & pure retry-free TTFT, steering & follow-up queues | Policy-free chat loops, lightweight subagents, non-filesystem tool agents |
| **L2** | `createMinimalHarness` | `@mico/coding-agent` | Lean coding prompt (`buildSystemPrompt` `'minimal'` + trust-safe `buildAttributedContextMessages`), `createWorkspaceTools` profiles (`minimal` = `Read`/`Write`/`Edit`/`Bash`), cache-safe `setActiveTools()`, unified `ToolInterceptors`, pluggable `Operations`, canonical `withFileMutationQueue`, fuzzy-fallback + zero-dep Node 22 `.ts/.mts/.cts` syntax-checked `Edit`/`Write`, `scrubbedParentEnv` + cross-platform `seatbelt`/`bwrap`/`auto` + 100 ms pipe-idle-grace `Bash` | Headless coding tasks, benchmarks, focused subagents, rapid prototyping |
| **L3** | `createWorkspaceHarness` | `@mico/coding-agent` | Append-only `SessionTree` (`JsonlSessionStore` / memory) with LCA `collectAbandonedBranch`/`branchWithSummary`, isolated shadow-git `WorkspaceSnapshotStore` (+ memory fallback), typed `Extension` hooks (`toToolInterceptors()`, first-decision `runAfterModelStep`), hardened `VerificationGate`/`SpecCritic`/`ReasoningSandwich`, `AGENTS.md` guidance, skills, shared 128K/window hot-cache `generateCompactionSummary` (`compaction` telemetry spans & verified-only `<pinned-constraints>`), optional `ReadToolResult` index | Standalone CLI/SDK coding sessions, custom workflows, extensible agents |
| **L4** | `CodingAgent` + `SessionHost` | `@mico/coding-agent` + `src/main/ai` | `CodingAgent` manages active turns, steering, compaction and shutdown against a `SessionStore`. The desktop host supplies SQLite persistence, model selection, window-scoped approvals, memory and MCP. | Mico desktop application and custom durable hosts |
| **L5** | `createTestHarness` | `@mico/coding-agent` | Isolated temp workspace + `createFauxChatProvider` + recorded `AgentEvent`s, tool traces, token usage, file helpers, and `cleanup()` | Fast CI-safe behavioral tests and harness regression suites |

### Harness Level Selection Decision Matrix

Choose the lowest level whose guarantees satisfy your task; each higher layer adds explicit runtime and token cost only when you opt into it.

| Level | Runtime Footprint & Node/FS Deps | Baseline Prompt Overhead | Persistence Model | Approval & Security Model | Extension & Hook Surface | Ideal Scenarios |
| --- | --- | --- | --- | --- | --- | --- |
| **L0** `@mico/ai-providers` | Zero third-party LLM SDKs and zero Node built-ins (enforced by `architecture/process-imports`); Web `fetch` + SSE/NDJSON | `0` tokens (caller supplies system prompt) | Stateless per request; pure `transformMessages` normalization (orphan call/result cleanup + hashed `clampPromptCacheKey`) | Caller-owned; privacy-safe `ProviderError` strips raw upstream bodies and separates retryable `overloaded_error` from 429 quota exhaustion | Per-endpoint `createRequestNegotiator` single-feature isolation before cumulative fallback | Direct multi-protocol streaming, protocol conformance tests, scripted `FauxChatProvider` fixtures |
| **L1** `@mico/agent-core` | Zero Node built-ins (enforced by `architecture/process-imports`); async generator + `AbortSignal` | `0` tokens (caller supplies `systemPrompt`) | In-memory `messages` or external `AgentHistoryPort` (composed by L2/L3) or caller-owned `ExecutionJournal` (`recordContinuationPrompt`) | Policy-free via `ToolExecutionPort` seam; enforces `maxSteps`, `length`-truncation guard, `Retry-After` ceiling, and oscillating `RepeatedToolFailures` | `prepareNextStep`, `onAfterStep` (`maxSteps`/`remainingSteps`/`elapsedMs`), `onEvent`, `subscribe()`, `steer()`, `followUp()` | Non-filesystem tool agents, lightweight chat controllers, custom host orchestration loops |
| **L2** `createMinimalHarness` | Node FS & shell via injectable `WorkspaceOperations`; zero ambient disk discovery | `< 600` estimated tokens (`promptPreset: 'minimal'`, 4 tools via `createWorkspaceTools`: `Read`/`Write`/`Edit`/`Bash`) | In-memory `SessionTree` via `AgentHistoryPort` | `HarnessApprovalPolicy` + optional `autoAllowSafeCommands`/`blockDangerousCommands`/`protectSensitiveReads`, `resolveWorkspacePath`, `withFileMutationQueue`, `scrubbedParentEnv` + `seatbelt`/`bwrap`/`auto` + `deniedReadPaths` | Optional `extensions` (`ExtensionRunner.toToolInterceptors()`), `customTools`, cache-safe `setActiveTools()` | Headless coding scripts, focused subagents, single-shot benchmarks, minimal prototyping |
| **L3** `createWorkspaceHarness` | Node FS + ambient `AGENTS.md`/skills discovery (user-role via `buildAttributedContextMessages`) + optional `ReadToolResult` observation index | Variable (`minimal` or `standard` preset + user-attributed guidance/skills + extension sections) | Append-only `SessionTree` (in-memory or rollback-safe `JsonlSessionStore`) with LCA `collectAbandonedBranch`/`branchWithSummary`, `label()`, `context_edit`, shadow-git `WorkspaceSnapshotStore`, and 128K/window hot-cache `compact()` | Full L2 path containment, expanded protected build/config paths & post-approval `target.revalidate()`, fail-closed `onToolCall` + `hookTimeoutMs`, cancellable `beforeCompact`, hardened `VerificationGate`/`SpecCritic` | Full 9-hook `ExtensionRunner` (first-decision `runAfterModelStep`) + custom Zod tools + prioritized prompt sections | Standalone CLI/SDK coding sessions, branching exploration, long-running extensible workflows |
| **L4** `CodingAgent` + `src/main/ai` | Electron Main/Preload/Renderer + SQLite `runtime_events`, model selection via `Models`, hardened pooled MCP (`src/main/ai/mcp/index.ts`), anti-poisoning/BM25 Memory (`0o600` JSON), `DelegateResearch`, `RunToolProgram` | Standard desktop policy + Ring-1 static prefix anchoring (`context.ts`) + scoped BM25 memory recall + handoff + deferred MCP/skill catalogs (48,000-token default budget) | Transactional SQLite `SqliteSessionStore` + indexed `SessionToolJournal` + hot-cache-wired `SessionCompactor` (or headless `InMemorySessionStore`) | Window-scoped approvals (`ToolApprovals`), `RendererSenderGate` crash/navigation teardown, `rememberDenials`, expanded protected paths, `assertSafeMemoryWrite`, unknown-tool recovery gate, graceful shutdown `drain()` + async MCP quit drain | `CodingAgentOptions` (`extensions` incl. `onBeforeCompact`/`onAfterCompact`, `customTools`, `toolProfile`, `promptPreset`, `operations`, `mcp`, `memories`) + `getSessionCacheDiagnostics` | Mico desktop application and multi-session durable hosts needing crash recovery |
| **L5** `createTestHarness` | Isolated temp directory + `createFauxChatProvider` (zero live network; disk discovery off by default) | Minimal or standard preset under test (prompt-cache simulation enabled by default) | Ephemeral temp-dir `SessionTree` / optional `JsonlSessionStore`, removed by `cleanup()` | Deterministic test approval policy + full `AgentEvent`, `ToolExecutionTrace`, and `errorKind` capture | Full `extensions`, `customTools`, and `operations` support under deterministic replay | Fast CI regression suites, behavioral harness verification, tool/compaction/cache assertions |

## Deep Principle Walkthroughs

The three diagrams below trace the core runtime invariants enforced across L0–L4: execution & security gating, cross-provider replay & prompt caching, and append-only session tree compaction.

### Execution Pipeline & Security Gates

![Turn Lifecycle, Fail-Closed Security Gates & Tool Batching](diagrams/harness/02-execution-workflow.svg)

Every turn moves through four deterministic stages whose ordering guarantees that extensions, concurrency scheduling, filesystem checks, and durability journals can never weaken one another:

1. **Stage 1 — Admission, Loop Guards & Truncated-Call Protection**: `TurnExecutor` delegates setup to [turn admission](../packages/coding-agent/src/runtime/turn/admission.ts), which previews history via `previewTurn`, runs at most one bounded pre-turn `compactPendingContext` if projected input exceeds budget (rejecting with `ContextBudgetExceeded` if still oversized), and pins the turn with `beginTurn`. Inside `@mico/agent-core`, `runModelLoop` enforces `maxSteps` (`StepLimitError`, exposing `maxSteps`/`remainingSteps`/`elapsedMs` in step contexts), backs off transient pre-stream failures via `ModelStepRetry` (enforcing a `Retry-After` ceiling `maxRetryAfterMs` and separating retryable in-stream `overloaded_error` from non-retryable HTTP 429 quota exhaustion) before side effects occur, and stamps assistant messages with `provider`/`modelId` provenance. `RepeatedToolFailures` tracks both consecutive identical failures and a 20-entry sliding window for interleaved/oscillating failures (3-warn / 5-disable escalation with target-scoped clearing once a file path or command succeeds), while `AgentController` and `runModelLoop` preserve `tools` with negotiated `toolChoice: 'none'` whenever `cacheRetention !== 'none'` so Token 0 stays warm. If a response ends with `finishReason === 'length'`, the **truncated-call length guard** refuses to execute any partially emitted tool calls, settles them with synthetic retryable error results, and permits at most `MAX_OUTPUT_TOKEN_RECOVERIES` (1) automatic continuation before surfacing `OutputTokenLimitError`. Bounded auxiliary requests (`TextGeneration`) enforce a separate `maxReasoningChars` ceiling and automatically enable `collectPerformanceMetrics: true` when observing telemetry spans or `onUsage`.
2. **Stage 2 — Exact Fail-Closed Security Gate Ordering**:
   - **Cache-safe tool gating & fail-closed `beforeToolCall` (`setActiveTools` + `ExtensionRunner.toToolInterceptors()` + `ToolRegistry`)**: `setActiveTools()` freezes the Token-0 prompt and tool-declaration prefix by default while enforcing active-tool gating at runtime (opting into `{ rebuildPrefix: true }` only when full prefix reconstruction is explicitly desired). Extensions adapt directly to `ToolRegistry`'s unified `ToolInterceptors` contract (no intermediate bridge layer). Every extension receives a `structuredClone(input)` so hooks cannot mutate shared state. Decisions evaluate `allow | modify | ask | block` in registration order under `ToolRegistry`'s cooperative deadline `AbortSignal` (`hookTimeoutMs`, default 10 s); any thrown exception or timeout reports via `onError` and immediately returns `action: 'block'`.
   - **Tool input and scheduling.** The [scheduler](../packages/coding-agent/src/tools/execution/batch.ts) snapshots each input before classifying it. When `beforeToolCall` rewrites a parallel candidate, the scheduler checks the replacement and `partitionResolvedCalls` groups the calls again. An unsafe operation runs alone. An earlier serial operation always finishes before the next group starts.
   - **Canonical path containment, approval & TOCTOU revalidation (`resolveWorkspacePath` + `authorizeTool` + `target.revalidate()`)**: Paths are resolved segment-by-segment against canonical `realpath` (normalizing NFKC, trailing dots, and Windows NTFS ADS suffixes, including dangling symlinks and `..` traversal) to block workspace escape. `authorizeTool` enforces permission modes, expanded protected build/config path guards (`AGENTS.md`, `package.json`, `Makefile`, `pyproject.toml`, `Cargo.toml`, `.cargo/config.toml`, `pnpm-workspace.yaml`, `.git`/`.husky`/`.github`/`.devcontainer`/`.idea`/`.direnv`, shell profiles, and registered skill roots), hardened `classifyBashCommandIntent` with optional `autoAllowSafeCommands` / `blockDangerousCommands` / `protectSensitiveReads`, and per-turn `rememberDenials`, while the desktop renderer subscribes to live approvals through `PendingApprovalStore` (`usePendingApprovals`) rather than re-scanning the message transcript. After user approval waits complete, `target.revalidate()` verifies that the canonical target identity has not changed before any write/edit runs.
3. **Stage 3 — Sandboxed Mutation & Real-Time Settlement**: Canonical `withFileMutationQueue` serializes concurrent mutations targeting the same canonical file path while allowing edits on distinct files to proceed independently, and both `Edit` and `Write` run a zero-dependency Node 22 syntax check on `.js`/`.mjs`/`.cjs` and `.ts`/`.mts`/`.cts` (`stripTypeScriptTypes` + `node --check`). `createLocalBashOperations` runs non-login `-c` shells with `scrubbedParentEnv` (stripping tokens, secrets, cloud/CI vars, and `ELECTRON_RUN_AS_NODE`), supports cross-platform OS write containment (`sandbox: 'seatbelt' | 'bwrap' | 'auto'` with `failClosed`, `deniedReadPaths`, and distinct runner-failure vs sandbox-denial classification), launches Unix commands in detached process groups (`detached: true`) with `terminateProcessTree` (`-pid` `SIGTERM` → `SIGKILL` on Unix; `taskkill /t` on Windows), and uses Pi-inspired `waitForChildProcess` with a 100 ms dynamic post-exit pipe idle grace (`postExitPipeIdleMs`) so lingering background descendants holding pipes open cannot hang completed commands. The [registry](../packages/coding-agent/src/tools/registry.ts) calls `onExecutionStarted` immediately before execution. After result hooks, `onExecutionSettled` records each outcome before display. The [tool journal](../src/main/ai/session/journal/tool-journal.ts) checks records by run, step and call ID. Replay reads the run’s events in sequence and returns results in submission order. A persistence failure propagates to the caller. A recorded start without a known result blocks retry.
4. **Stage 4 — Steering Snapshot, Next-Step Preparation & Closure**: `getSteering()` snapshots pending mid-turn user corrections and commits `apply()` once at next-step admission so transient retries never drop steering. `prepareNextStep`, `onAfterStep`, `runBeforeModelStep`, `runAfterModelStep` (which short-circuits on the first `continue` or `stop` decision so downstream middleware never overrides an earlier verdict), and `runTransformContext` enable mid-turn cut-point compaction (in L3), hardened middleware enforcement (`VerificationGate` with quote-aware `splitShellSegments`, direct `node *.test.*` support, `hasMaskedExitCode` / no-op guards, pre-edit baseline capture with Myers-diff incremental added-hunk anti-cheat scanning emitting `@shadcn/lint`-style JSON remediation capped at `maxAntiCheatBlocks = 2`, and `BriefCheck` changed-hunk `findBrokenFileLineCitations`; `SpecCritic` with `resolveWorkspacePath` baseline checks and turn abort linkage; `ReasoningSandwich` with budget-mode `isAdaptiveThinking() === false` guard and verification-failure escalation), or clean loop termination (`action: 'stop'`), persisting non-stop continuation prompts via `ExecutionJournal.recordContinuationPrompt` before `followUpQueue`, `runAfterTurn`, and `TurnDisplayAssembler` settle the turn. In the desktop host, `RendererSenderGate` tracks each window once and tears down active turns and compactions on `render-process-gone`, cross-document `did-start-navigation`, or `destroyed`.

### Cross-Provider Replay, Budgeting & Prompt Caching

![Replay Projection, Cross-Provider Normalization, Budgeting & Prompt Caching](diagrams/harness/03-replay-dataflow.svg)

Mico separates **immutable durable facts** on disk from **request-only projections** sent over the wire, enabling safe model switching mid-session without sacrificing prompt-cache hit rates:

1. **History and continuation IDs.** The headless [SessionTree](../packages/coding-agent/src/session/session-tree.ts) builds replay from the current branch and compaction entries. Desktop [getSessionReplay](../src/main/ai/session/journal/replay.ts) uses the turn’s pinned checkpoint and recorded events. Both paths retain compatible reasoning metadata and clear stale OpenAI Responses continuation IDs to prevent `previous_response_id` from restoring compacted history. [Turn context](../packages/coding-agent/src/runtime/turn/context.ts) places stable workspace guidance and the admitted skill catalog between the system and first user messages to encourage prefix reuse. The L0 factory repairs call/result pairs and filters incompatible reasoning and continuation metadata before serialization. Adapters use `clampPromptCacheKey` when sending cache keys.
2. **Request-Only Budgeting, Observation Shaping & Warm-Cache Subagents**: `prepareTurnInput` (`packages/coding-agent/src/context/provider-input.ts`) projects onto a copy within the application input budget, backed by session-scoped `SessionTurnState` (`TurnObservations` and `lastStepAtMs` persisting across turns for cross-turn idle-TTL cache sweeps) and an additive content-free 7-bucket `ContextTokenBreakdown` (`context-estimator.ts`) surfaced in the renderer alongside `cacheHitRate` and root `AGENTS.md > 32 KiB` diagnostics. `Read` guards high-noise lockfiles (`limit <= 200` required) and automatically downgrades unbounded large source reads (`> 24 KiB` or `> 500` lines) to a 40-line dependency header plus line-numbered JumpTable via `workspace/symbol-outline.ts`. `TurnObservations` caps eligible observations at 32 KiB on ingest (preserving OpenAI Responses `previous_response_id`), tracks a 2-turn hot window (`10–32 KiB`) prioritized during eviction so warm steps never bust cached prefixes retroactively, crushes oversized structured JSON outputs into parseable handle-bearing JSON via `crushStructuredJsonObservation` (`context/smart-crusher.ts`), hashes repeated large observations (SHA-256 24-hex handles) into forward-only 128-byte duplicate previews, and monotonically latches shortened ceilings via `latchBudget` keyed by deterministic `${toolCallId}:${contentHash}` identity after idle-TTL sweeps (`ageSteps >= 2` first) or sawtooth batch evictions (~75% target, emitting `reclaimedObservationTokens`); under tighter pressure it archives completed `Write`/`Edit` inputs into non-executable `archivedArguments` references. Subdirectory `AGENTS.md` and frontend `DESIGN.md` tokens load lazily once per session at latched tail positions (`workspace/project-guidance.ts`), and high-utilization steps (`>= 60%` step budget or `>= 70%` input budget) append a transient tail `[Runtime meter: ...]` without mutating durable history. `DelegateResearch` supports both `'isolated'` clean-room workers (shared batch cache-key prefix `research-<toolCallId>`) and `'fork'` warm-cache inheritance (cloning the settled parent prefix and verbatim Token-0 `tools` while restricting execution to read-only tools at runtime) with inherited `cacheRetention` and premise-guard guidance. The model can inspect any omitted slice on demand via `ReadToolResult` with literal `find` and UTF-16 surrogate-safe paging (`splitsPair`), strictly scoped to the current attempt (plus up to 16 landmark handles retained across compaction) without re-running tools.
3. **Single-Feature Isolation Negotiation (`request-negotiator`)**: Optional wire features are split finely (`toolChoiceNone`, `cacheControl`, `cacheControlTtl` (`1h`), `promptCacheKey`, `promptCacheRetention` (`24h`), `reasoningEncryptedContent`, `streamOptions`) and probed on HTTP 400/422 responses (excluding explicit `responseHasContextOverflow` errors). Crucially, `createRequestNegotiator` probes **single-feature isolation disables before cumulative multi-feature stripping**, probes adaptive `'xhigh' → 'high'` (and `'max' → 'high'`) effort downgrade before falling back to budget thinking mode, strips `toolChoiceNone` ahead of caching features, and keeps disables **tentative per request, committing only after a 2xx retry succeeds**—preventing one unsupported option (such as `cacheControlTtl` or `promptCacheKey`) from poisoning prompt caching for the rest of the session.
4. **Four Wire Adapters, Stream Finish Guard & Normalized Usage**:
   - **`anthropic-compatible`**: Merges adjacent `user` messages so rolling `cache_control` breakpoints (`tools[last]`, `system`, and the last two eligible user/tool-result turns) stay valid, splits `cacheControlTtl` (`1h`) negotiation from base `cacheControl`, downgrades adaptive `'xhigh' → 'high'` before falling back to budget thinking (exposing read-only `isAdaptiveThinking()`), supports negotiated `tool_choice: { type: 'none' }` and `x-session-id` affinity, replays `thinking` signatures and `redacted_thinking` verbatim, and supports `x-api-key` / Bearer auth fallback.
   - **`openai-responses`**: Handles `output_text`, multi-item `encrypted_content` via negotiated `include: ['reasoning.encrypted_content']` (`reasoningEncryptedContent`), strips continuation IDs on abandoned-tool `response.incomplete` responses, sends incremental `previous_response_id` (while resending `instructions`), uses hashed `clampPromptCacheKey`, and splits `promptCacheRetention` (`24h` for `cacheRetention: 'long'`).
   - **`openai-compatible`**: Extracts `reasoning_content` and tagged thinking, tolerates gateway stream quirks (null deltas, omitted tool indexes, string errors), and negotiates `stream_options` and hashed `prompt_cache_key` independently.
   - **`ollama`**: Streams native NDJSON (`parseNdjson`), omits `tools` when `toolChoice: 'none'` is requested, preserves custom headers, maps `think` effort, and reports `prompt_eval_count` / `eval_count` throughput.
   - The [provider factory](../packages/ai-providers/src/create-provider.ts) sets read-only `provider` and `modelId` metadata. Its `withProviderFinish` guard raises `incomplete_stream` when a stream ends without a terminal `ProviderFinish`. Adapters report normalized `ProviderUsage` for uncached, cached and cache-write tokens. The [transport](../packages/ai-providers/src/transport/provider-error.ts) excludes raw error bodies and distinguishes retryable overload from quota exhaustion.

### Append-Only Session Tree & Cut-Point Compaction

![Append-Only SessionTree, JsonlSessionStore & Cut-Point Compaction](diagrams/harness/04-session-tree-compaction.svg)

L3 `createWorkspaceHarness` combines Pi-inspired non-destructive tree sessions with tool-pair-safe compaction and cumulative file-operation continuity:

1. **Synchronous Tree Mutation, LCA Branch Lessons & Rollback-Safe JSONL Persistence**: Every JSONL file begins with a strictly validated `SessionTreeHeader` (v1: `id`, `cwd`, `title`, `createdAt`) followed by append-only entries (`message`, `compaction`, `branch_summary`, `context_edit`, `label`, `metadata`) linked by `id` and `parentId` with `structuredClone` isolation. `branch(entryId)` repoints `leafId` without deleting any nodes, while LCA `collectAbandonedBranch` / `branchWithSummary` injects a structured `branch_summary` capturing dead-end lessons from the abandoned path when rewinding or exploring alternatives—so multiple leaves coexist in one file (`getLeaves()`, `getBranch()`) alongside non-destructive `appendContextEdit` overlays (`replacement: null` hides a target from replay while keeping audit history intact). `JsonlSessionStore` **mutates `SessionTree` synchronously before queuing serialized disk I/O (`writeQueue`)**, guaranteeing exact lineage for back-to-back `appendMessage()` → `branch()` sequences while deferring file creation until the first real message or `flush()` and auto-repairing missing trailing newlines on reopen. If disk persistence fails, `persistAppendedEntry` executes cascading `tree[ROLLBACK_ENTRY](entryId, previousLeafId)` to remove the failed entry and any dependent children, labels, edits, or compactions so in-memory state never diverges from disk.
2. **Dual-Source Watermark Correction, Cache Economics & Tool-Pair-Safe Cut Points**: `shouldTriggerCompaction` evaluates `max(estimatedTokens, max(0, lastReportedInputTokens - reclaimedObservationTokens))` against `min(contextWindow - reserveTokens, budgetTokens)` (default `DEFAULT_COMPACTION_RESERVE_TOKENS = 16,384`) so sawtooth observation eviction never triggers false-positive compactions from stale reported watermarks. On soft-budget auto-compaction below the hard model context window, `evaluateCompactionEconomics` compares `resolveCacheWriteReadRatio(provider, cacheRetention) * estimatedPostCompactPrefixTokens` against `remainingSteps * estimatedEvictedTokens` and skips negative-ROI tail compactions (`remainingSteps <= 2`); both L3 and L4 also trip a 3-failure auto-compaction circuit breaker (`MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES = 3`) falling back to observation pruning. `findSafeCutPoint` walks backwards to retain `keepRecentTokens`, while `isValidCutPoint` **strictly skips `role === 'tool'` messages** so a kept suffix never begins with an orphaned tool result. When a safe cut lands on a mid-turn `assistant` message, `findSafeCutPoint` flags `isSplitTurn: true` and separates the active turn's initiating `turnPrefix` from prior `toSummarize` history so in-flight user constraints are never lost mid-turn.
3. **Shared Hot-Cache Summarizer, Verified Metadata Preservation & Shadow-Git Rewind**: Both L3 `createWorkspaceHarness` and L4 `SessionCompactor` share `generateCompactionSummary` (`packages/coding-agent/src/context/compaction/summarizer.ts`), unlocking single-batch hot-cache prefix reuse up to 128,000 tokens (`DEFAULT_HOT_CACHE_MAX_INPUT_TOKENS = 128_000`) or the model window budget—aligning live `LocalContextSnapshot` / Ring-1 attributed prefixes, keeping `tools` with negotiated `toolChoice: 'none'`, and emitting `compaction` telemetry spans—before falling back cleanly to bounded 32,000-token cold JSONL batches (up to 4 overflow-halving retries and a 64-request cap), while both L3 and L4 `CodingAgent` wire `ExtensionRunner` `onBeforeCompact` and `onAfterCompact` hooks. On every compaction, `extractPinnedConstraints` deterministically carries genuine user-authored prohibitions and procedural imperatives forward in an immutable `<pinned-constraints>` block—accepting `<pinned-constraints>` XML only from verified checkpoint replay messages and stripping fenced code blocks and raw tags from normal user text to block Compaction-Eviction injection—`extractFileOperations` promotes modified paths out of the read-only set into `<read-files>` / `<modified-files>`, `extractVerifiedDeadEnds` captures confirmed tool/test failures into `<verified-dead-ends>`, and `extractEvictionLandmarks` emits Scroll `<eviction-landmarks>` while retaining up to 16 referenced `ReadToolResult` handles via `TurnObservations.pruneRetaining` (with `assembleBoundedCompactionSummary` reserving exact budget in strict priority order before truncating prose). L3 `createWorkspaceHarness` pairs tree rollback and `branchWithSummary` with `checkpointWorkspace()` / `rewindWorkspace()` backed by an isolated shadow-git `WorkspaceSnapshotStore` (`GIT_INDEX_FILE` + bare repo + disabled hooks/filters/autocrlf/fsmonitor, supporting >1 MiB files, executable modes, and symlinks, with automatic in-memory fallback when `git` is unavailable) to restore disk and conversation state atomically while clearing stale observation and scoped-guidance state.

## Progressive Code Walkthroughs

Every snippet below uses only the public package exports verified against each package's root index (`@mico/ai-providers`, `@mico/agent-core`, `@mico/coding-agent`, and `@mico/coding-agent/contracts`).

### Level 0: Provider Substrate (`@mico/ai-providers`)

Normalize cross-provider history with `transformMessages` and drive streaming or prompt-caching flows deterministically through `createFauxChatProvider`:

```ts
import {
  createFauxChatProvider,
  fauxResponse,
  isProviderFinish,
  transformMessages,
  type ChatProviderMessage
} from '@mico/ai-providers'

const normalized = transformMessages(
  [
    { role: 'user', parts: [{ type: 'text', text: 'Inspect README.md' }] },
    {
      role: 'assistant',
      provider: 'anthropic-compatible',
      modelId: 'claude-sonnet-4-5',
      parts: [
        { type: 'reasoning', text: 'Internal trace', signature: 'sig-1' },
        { type: 'tool-call', toolCallId: 'call:1', toolName: 'Read', argumentsJson: '{"file_path":"README.md"}' }
      ]
    }
  ] satisfies ChatProviderMessage[],
  { targetProvider: 'openai-responses', targetModelId: 'gpt-5' }
)
// Foreign reasoning is stripped and the orphaned tool call is closed with an error tool-result.

const provider = createFauxChatProvider({
  responses: [fauxResponse('History normalized and cached.')],
  simulatePromptCache: true
})

const stream = await provider.stream({
  messages: normalized,
  thinkingEffort: 'none',
  cacheRetention: 'short',
  sessionId: 'session-l0',
  signal: new AbortController().signal
})

for await (const part of stream) {
  if (isProviderFinish(part)) console.log(part.reason, part.usage)
}
```

### Level 1: Policy-Free Core Loop (`@mico/agent-core`)

`createAgentController` layers conversation state, `maxSteps`, single-flight locking, `AgentEvent` streaming, and steering/follow-up queues directly over `ChatProvider` with zero filesystem or Node built-in dependencies:

```ts
import { createAgentController } from '@mico/agent-core'
import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers'

const provider = createFauxChatProvider({
  responses: [
    fauxResponse('Initial summary ready.'),
    fauxResponse('Follow-up check complete.')
  ],
  simulatePromptCache: true
})

const controller = createAgentController({
  provider,
  systemPrompt: 'Answer concisely.',
  maxSteps: 6,
  cacheRetention: 'short',
  sessionId: 'session-l1'
})

const unsubscribe = controller.subscribe((event) => {
  if (event.type === 'text_delta') process.stdout.write(event.delta)
})

controller.followUp('Now verify the edge cases.')
const result = await controller.prompt('Summarize the plan.')
unsubscribe()
console.log(result.text, result.usage.totalTokens)
```

### Level 2: Minimal Coding Harness (`@mico/coding-agent`)

`createMinimalHarness` adds the 4-tool coding substrate (`Read`, `Write`, `Edit`, `Bash`), a lean `< 600`-token system prompt (`promptPreset: 'minimal'`), and an in-memory `SessionTree` with zero ambient disk discovery:

```ts
import { createChatProvider } from '@mico/ai-providers'
import { createMinimalHarness } from '@mico/coding-agent'

const provider = createChatProvider({
  provider: 'openai-compatible',
  baseUrl: 'http://localhost:1234/v1',
  modelId: 'qwen3-coder'
})

const harness = createMinimalHarness({
  provider,
  cwd: '/path/to/repo',
  toolProfile: 'minimal',
  promptPreset: 'minimal',
  approval: 'auto-approve',
  maxSteps: 12,
  cacheRetention: 'short'
})

const result = await harness.prompt('Fix the failing assertion in src/parser.ts and run tests.')
console.log(result.text, result.toolTraces.length, result.usage.totalTokens)
```

### Level 3: Extensible Workspace Harness (`@mico/coding-agent`)

`createWorkspaceHarness` layers persistent JSONL session trees (`JsonlSessionStore`), ambient `AGENTS.md` / skill discovery, typed `Extension` hooks, in-place `branch()` / `label()`, and cut-point `compact()` (plus optional mid-turn `autoCompaction`):

```ts
import { createChatProvider } from '@mico/ai-providers'
import {
  createWorkspaceHarness,
  defineExtension,
  JsonlSessionStore
} from '@mico/coding-agent'

const guardExtension = defineExtension({
  name: 'no-force-push',
  setup(api) {
    api.registerPromptSection({
      id: 'safety',
      heading: 'Repository Safety',
      content: 'Never run destructive git history rewrites.'
    })
    api.onToolCall((event) => {
      if (event.toolName === 'Bash' && String(event.input.command ?? '').includes('--force')) {
        return { action: 'block', reason: 'Force push is disallowed by workspace policy.' }
      }
      return { action: 'allow' }
    })
  }
})

const jsonlStore = await JsonlSessionStore.open('/tmp/mico-session.jsonl', {
  cwd: '/path/to/repo'
})

const harness = await createWorkspaceHarness({
  provider: createChatProvider({
    provider: 'anthropic-compatible',
    baseUrl: 'https://api.anthropic.com/v1',
    modelId: 'claude-sonnet-4-5',
    apiKey: process.env.ANTHROPIC_API_KEY
  }),
  cwd: '/path/to/repo',
  jsonlStore,
  toolProfile: 'standard',
  extensions: [guardExtension],
  autoCompaction: { enabled: true, budgetTokens: 48_000, midTurn: true }
})

const turn1 = await harness.prompt('Audit the auth middleware.')
const branchPoint = harness.getTree().leafId

await harness.prompt('Try refactor option A.')
harness.branch(branchPoint) // Rewind to explore an alternative without losing option A.
await harness.prompt('Try refactor option B.')

const compaction = await harness.compact({ keepRecentTokens: 4_000 })
console.log(turn1.text, compaction.readFiles, compaction.modifiedFiles)
await harness.dispose()
```

### Level 4: Durable Host (`CodingAgent` + `InMemorySessionStore` / SQLite `SessionStore`)

[SessionHost](../src/main/ai/session/session-host.ts) composes `CodingAgent`, [SqliteSessionStore](../src/main/ai/session/sqlite-session-store.ts) and window-scoped approvals. The [desktop entry point](../src/main/main.ts) opens the [session database](../src/main/data/sessions/database.ts) and recovers interrupted runs before registering IPC. On quit, it stops admission, starts closing MCP and waits for the bounded [draft save](../src/main/desktop/provider-draft-flush.ts) and execution drain before closing storage.

The following example uses `InMemorySessionStore` to exercise `CodingAgent` without Electron.

```ts
import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers'
import {
  CodingAgent,
  InMemorySessionStore,
  type CodingAgentOptions
} from '@mico/coding-agent'
import type { ExecutionProfileSnapshot, TurnStreamEvent } from '@mico/coding-agent/contracts'

const runtime = new InMemorySessionStore()
const session = runtime.createSession({ cwd: '/path/to/repo', title: 'Audit' })

const provider = createFauxChatProvider({
  responses: [fauxResponse('Done.'), fauxResponse('Audit session')]
})
const configuration = {
  provider: 'ollama' as const,
  baseUrl: 'http://localhost:11434',
  modelId: 'qwen3'
}
const profile: ExecutionProfileSnapshot = {
  modelEntryId: 'local-qwen3',
  providerId: 'ollama',
  modelId: 'qwen3',
  thinkingEffort: 'none',
  configurationDigest: 'local-qwen3-v1'
}

const models: CodingAgentOptions['models'] = {
  resolveForSession: () => ({ provider, configuration, modelEntryId: profile.modelEntryId }),
  resolveForProfile: () => ({ provider, configuration, modelEntryId: profile.modelEntryId }),
  getCapabilities: provider.getModelCapabilities,
  getChatConfigurationForModelEntry: () => configuration,
  toProfile: (_config, _entryId, thinkingEffort) => ({ ...profile, thinkingEffort })
}

const agent = new CodingAgent({
  runtime,
  models,
  requestApproval: async () => true,
  maxSteps: 16,
  cacheRetention: 'short'
})

const done = Promise.withResolvers<void>()
agent.startTurn(
  {
    ownerId: 'host',
    request: {
      sessionId: session.id,
      requestId: 'req-1',
      userMessage: { role: 'user', parts: [{ type: 'text', text: 'Check status.' }] }
    }
  },
  (event: TurnStreamEvent) => {
    if (event.type === 'finish' || event.type === 'error' || event.type === 'cancelled') {
      done.resolve()
    }
  }
)

await done.promise
agent.beginShutdown()
await agent.drain()
```

### Level 5: Deterministic Eval & Test Harness (`@mico/coding-agent`)

`createTestHarness` combines an isolated temporary workspace, `createFauxChatProvider` (with prompt-cache simulation enabled by default), `createWorkspaceHarness` (with ambient disk discovery disabled by default), and automatic `AgentEvent` / `ToolExecutionTrace` capture:

```ts
import { fauxResponse, fauxToolCall } from '@mico/ai-providers'
import { createTestHarness } from '@mico/coding-agent'

const testHarness = await createTestHarness({
  files: { 'src/greeting.ts': 'export const greeting = "hello"\n' },
  responses: [
    fauxResponse([
      fauxToolCall(
        'Edit',
        { file_path: 'src/greeting.ts', old_string: '"hello"', new_string: '"world"' },
        'call-edit-1'
      )
    ]),
    fauxResponse('Updated greeting to world.')
  ]
})

try {
  const result = await testHarness.prompt('Change greeting to world.')
  console.log(result.text, await testHarness.readFile('src/greeting.ts'))
  console.log(testHarness.eventsOfType('tool_execution_end').length, testHarness.getTotalUsage())
} finally {
  await testHarness.cleanup()
}
```

## Seam Placement & Deep-Module Ownership

Package exports and `architecture/process-imports` enforce the [import directions](design.md#enforce-boundaries-with-mechanisms-not-vigilance) between modules. L0 and L1 runtime sources cannot use Node built-ins. The desktop conversation module composes host capabilities through their public entries. Each package imports its own implementation files directly.

| Seam | Producer → Consumer | What Complexity the Deep Module Hides |
| --- | --- | --- |
| `ChatProvider` | `@mico/ai-providers` → `@mico/agent-core` | Four wire protocols (`openai-responses`, `openai-compatible`, `anthropic-compatible`, `ollama`) behind acyclic `create-provider.ts` with read-only `provider`/`modelId`/`isAdaptiveThinking` metadata, SSE/NDJSON framing, `transformMessages` replay hygiene (orphan call/result cleanup + hashed `clampPromptCacheKey`), conservative tool-call JSON repair, single-feature-isolated negotiation, normalized `ProviderUsage`, and safe `ProviderError` classification. |
| `ToolExecutionPort`, `AgentHistoryPort` & `ExecutionJournal` | `@mico/coding-agent` / `src/main/ai` → `@mico/agent-core` | Keeps `@mico/agent-core` free of Node built-ins, filesystem access, and storage. `runModelLoop` stays policy-free while hosts enforce approvals and write-ahead journaling (including `recordContinuationPrompt`); L2/L3 harnesses compose `AgentController` directly through `AgentHistoryPort` with zero duplicated queue/steering/abort loops. |
| `WorkspaceOperations` | Host / test harness → built-in tools (`Read`, `Write`, `Edit`, `Bash`, `Glob`, `Grep`) | Isolates filesystem and shell I/O from tool contracts (`createWorkspaceTools`, canonical `withFileMutationQueue`, BOM/CRLF + fuzzy matching + windowed diff in `packages/coding-agent/src/tools/filesystem/edit-diff.ts`, zero-dep Node 22 `.ts/.mts/.cts` syntax checks, `scrubbedParentEnv` + `seatbelt`/`bwrap`/`auto` + 100 ms pipe-idle-grace `Bash`, head-tail truncation in `packages/coding-agent/src/tools/truncate.ts`, path containment and post-approval revalidation). |
| `Extension` / `ExtensionRunner` & `ToolInterceptors` | Extensions → L2/L3/L4 runtimes | Typed lifecycle hooks (`onBeforeTurn`, `onAfterTurn`, `onBeforeModelStep`, `onAfterModelStep` with first-decision short-circuit, `onTransformContext`, `onToolCall`, `onToolResult`, `onBeforeCompact`, `onAfterCompact`), custom Zod tools, and prompt sections; adapts directly to `ToolRegistry` via `toToolInterceptors()` with cooperative `hookTimeoutMs` and fail-closed `onToolCall` enforcement. |
| `SessionStore`, `SessionTree` & `WorkspaceSnapshotStore` | Persistence and snapshot backends → `createWorkspaceHarness` / `CodingAgent` | The workspace harness uses `SessionTree` for branches and can persist it through `JsonlSessionStore`. `WorkspaceSnapshotStore` restores files. At L4, `CodingAgent` accepts a `SessionStore` backed by memory or the desktop SQLite database. |

### Where turn state lives

| Lifetime | Owner | What crosses the interface |
| --- | --- | --- |
| Session history | [Storage contract](../packages/coding-agent/src/session/session-store.ts), [desktop implementation](../src/main/ai/session/sqlite-session-store.ts) | Hosts preview and accept turns, journal outcomes and commit checkpoints. [SessionRuns](../src/main/ai/session/runs.ts) pins a checkpoint for each new turn and reuses it on retry. [SessionCheckpoints](../src/main/ai/session/journal/checkpoints.ts) verifies the completed boundary and source digest. |
| Cross-session knowledge | [memory/reference.ts](../packages/coding-agent/src/memory/reference.ts) | The host binds a project scope. Recall runs once per capture. Preview filters stale revisions against its replay. Each accepted attempt pins its first projection, including an empty result. Later changes reach the model through tool receipts. |
| Provider requests | [context/provider-input.ts](../packages/coding-agent/src/context/provider-input.ts) and [context/replay-anchors.ts](../packages/coding-agent/src/context/replay-anchors.ts) | Prepare budgeted messages and reconcile continuation IDs against the last sent messages and tools. These derived values can be discarded on reset. |
| Session caches | [runtime/session-runtime.ts](../packages/coding-agent/src/runtime/session-runtime.ts) | Reset observations and replay anchors in place on compaction. A pending turn still holds the state and can repopulate the warm prefix. Deletion and eviction remove the entry. |
| Admission | [runtime/turn/admission.ts](../packages/coding-agent/src/runtime/turn/admission.ts) | Preview and budget a fresh request before opening a run. Transfer the handle immediately after opening so that a failed retry setup can still be settled. |
| Execution and settlement | [runtime/turn/executor.ts](../packages/coding-agent/src/runtime/turn/executor.ts) and [runtime/turn/settlement.ts](../packages/coding-agent/src/runtime/turn/settlement.ts) | Publish completion after persistence. Cancellation signals the caller immediately, then waits for outstanding work. Release the matching attempt even if cancellation persistence fails. |
| Step extensions | [extensions/step-projection.ts](../packages/coding-agent/src/extensions/step-projection.ts) | The harness and durable runtime each consume a transformed snapshot once, retaining steering appended since the snapshot. |
| Turn context | [runtime/turn/context.ts](../packages/coding-agent/src/runtime/turn/context.ts) | Combine accepted history, workspace sources, and scoped memory. Place dynamic references at the original request position before retried steps. |

Both execution paths use `runModelLoop`. The harness uses `AgentController` to append completed steps to `AgentHistoryPort`. The durable runtime passes `ExecutionJournal` directly to the loop so it can acknowledge tool intent before dispatch and settlement before display. A history flush after a step cannot provide this ordering.

Stores can use pure replay and checkpoint projections from `context`. Context preparation receives data directly and never opens a store. Memory receives replay messages for receipt checks and never traverses a session tree. [Task progress](../packages/coding-agent/src/contracts/task-progress.ts) is a recorded handoff shared by tools and stores, separate from saved preferences.

## Core Foundational Decisions

### 1. Zero-SDK Provider Substrate with Cross-Provider Replay (`@mico/ai-providers`)

- **Shared message normalization.** `createChatProvider` runs `transformMessages` once before each stream. It closes orphaned calls, drops unmatched results and incompatible reasoning, and keeps remapped call IDs paired with their results. Each adapter serializes the repaired history.
- **Prompt caching, isolated negotiation & metadata**: `ChatProvider` exposes read-only `provider`, `modelId`, and `isAdaptiveThinking` metadata, while `ChatProviderStreamInput` accepts `cacheRetention` (`'none' | 'short' | 'long'`), `sessionId`, and `toolChoice` (`'auto' | 'none'`). `createRequestNegotiator` probes single-feature isolation disables before cumulative multi-feature stripping across finely split flags (`toolChoiceNone`, `cacheControl`, `cacheControlTtl`, `promptCacheKey`, `promptCacheRetention`, `reasoningEncryptedContent`, `streamOptions`). Anthropic merges adjacent `user` turns for clean rolling `cache_control` breakpoints and downgrades adaptive `'xhigh' → 'high'` before falling back to budget mode; OpenAI Responses negotiates `include: ['reasoning.encrypted_content']` and strips abandoned-tool `response.incomplete` continuations; Ollama omits `tools` on `toolChoice: 'none'`. All four adapters report normalized `ProviderUsage` (`inputTokens`, `cachedInputTokens`, `cacheWriteTokens`, `outputTokens`, `reasoningTokens`, `totalTokens`).
- **Resilient parsing & privacy-preserving errors**: Tool call completion applies conservative JSON repair (`repairJsonString`) before falling back to `tool-input-error`. `ProviderError` classifies 20+ upstream context-overflow signatures (excluding rate-limit false positives), classifies in-stream `overloaded_error` as retryable `rate_limit` while treating HTTP 429 billing/quota exhaustion as non-retryable `quota`, and never retains raw upstream error text.
- **First-class faux provider (`createFauxChatProvider`)**: Exercises the real streaming and completion contract with scripted turns or dynamic factories, simulated prefix-cache hits, per-chunk abort checks, and request recording.

### 2. Policy-Free Core Loop (`@mico/agent-core`)

- **Environment-neutral boundary**: Both `@mico/ai-providers` and `@mico/agent-core` remain free of Node built-ins, filesystem access, and storage dependencies (enforced by `architecture/process-imports` RCEM guards).
- **Hard protocol invariants & cache preservation**: Caller `messages` arrays are never mutated in place; `length`-truncated tool calls are never executed; `maxSteps` bounds runaway loops with `StepLimitError` while exposing `maxSteps`/`remainingSteps`/`elapsedMs` in step contexts; assistant messages carry `provider`/`modelId` provenance; `AgentController` and `runModelLoop` preserve `tools` with negotiated `toolChoice: 'none'` whenever `cacheRetention !== 'none'`; `ModelStepRetry` guards `Retry-After` ceilings; `RepeatedToolFailures` runs 3-warn / 5-disable oscillation escalation with target-scoped clearing over a 20-entry sliding window; parallel batches emit per-tool settlement in real time while replaying `tool-result` parts in assistant submission order.
- **Structured execution facts, bounded text & typed telemetry**: `ToolExecutionTrace` carries optional `details` (`JsonValue`), `errorKind` (`'validation' | 'denied' | 'blocked' | 'aborted' | 'not_found' | 'execution'`), and monotonic `durationMs`. `ExecutionJournal.recordContinuationPrompt` persists non-stop continuation prompts. `TextGeneration` adds separate `maxReasoningChars` plus optional `telemetry`/`onUsage` (auto-enabling `collectPerformanceMetrics: true` when observed), while `TelemetryContext` tracks aligned cache-coverage counters and pure retry-free TTFT alongside AI SDK `UIMessageChunk` compatibility.
- **Stateful Level-1 controller (`createAgentController` + `AgentHistoryPort`)**: Wraps `runModelLoop` with single-flight locking, external `AgentHistoryPort` composition (reused directly by L2/L3 harnesses with zero duplicated queue/steering/abort loop), `prompt()`, `continue()`, `steer()`, `followUp()`, `abort()`, `subscribe()`, `reset()`, and `waitForIdle()`.

### 3. Pluggable Tools, Trust-Safe Prompts & Typed Extensions (`@mico/coding-agent`)

- **Pluggable `Operations`, cache-safe tool gating & concurrency safety**: Built-in workspace tools (`createWorkspaceTools` with `ToolProfile`: `'minimal' | 'read-only' | 'standard' | 'full'`) accept pluggable operation backends (`ReadOperations`, `WriteOperations`, `EditOperations`, `BashOperations`, `SearchOperations`) via `WorkspaceOperations`. `setActiveTools()` freezes the Token-0 prompt/tool-declaration prefix by default while enforcing runtime active-tool gating, and canonical `withFileMutationQueue` serializes concurrent mutations to the same canonical path.
- **High-fidelity editing, TS syntax checks & sandboxed shell**: `Edit` preserves UTF-8 BOM and untouched line endings, performs exact-first matching with conservative fuzzy fallback (`findEditMatches`), returns a windowed unified diff (`generateWindowedDiff`) in structured `details`, and both `Edit` and `Write` run zero-dependency Node 22 `.ts/.mts/.cts` (`stripTypeScriptTypes`) and `.js/.mjs/.cjs` syntax checks. `Bash` runs non-login `-c` shells with `scrubbedParentEnv`, cross-platform OS containment (`sandbox: 'seatbelt' | 'bwrap' | 'auto'` + `deniedReadPaths` + runner-vs-denial classification), detached Unix process groups, and Pi-inspired `waitForChildProcess` 100 ms dynamic post-exit pipe idle grace.
- **Trust-safe system prompt, Ring-1 prefix anchoring & attributed user context**: `buildSystemPrompt` assembles deterministic system sections driven only by active tools—`'minimal'` (`identity`, `tools`, `guidelines`, `< 600` estimated tokens) and `'standard'` (`identity`, `evidence`, `working_method`, `recovery`, `tools`, plus conditional `mcp`, `skills`, and `memory` policy sections and custom sections). Untrusted repository `AGENTS.md` guidance and skill discovery summaries are never injected into the system prompt; `buildAttributedContextMessages` frames them strictly as attributed `role: 'user'` messages, and L4 `context.ts` anchors static Ring-1 workspace context (`AGENTS.md`, `SkillCatalog`, MCP notice) right after `System` before `User1` across turns.
- **Unified `ToolInterceptors`, Typed Extension API & Hardened Middleware**: Extensions created with `defineExtension` register 9 lifecycle hooks (including first-decision short-circuiting `onAfterModelStep`), custom Zod tools (`registerTool`), and named prompt sections (`registerPromptSection`), adapting directly to `ToolRegistry` via `ExtensionRunner.toToolInterceptors()` with cooperative `hookTimeoutMs` deadlines and fail-closed `onToolCall`. Built-in middleware hardens `VerificationGate` (quote-aware `splitShellSegments`, direct `node *.test.*`, `hasMaskedExitCode`/no-op guards, fenced-code-aware citation check), `SpecCritic` (path-policy baseline check + abort linkage), and `ReasoningSandwich` (budget-mode guard + verification-failure escalation).

### 4. Tree Sessions, Shadow-Git Rewind & Shared Hot-Cache Compaction (`@mico/coding-agent`)

- **Append-only `SessionTree`, LCA lessons & shadow-git `WorkspaceSnapshotStore`**: Records typed entries (`message`, `compaction`, `branch_summary`, `context_edit`, `label`, `metadata`) linked by `id`/`parentId` with in-place `branch()`, LCA `collectAbandonedBranch` / `branchWithSummary` dead-end lesson injection, non-destructive `appendContextEdit`, and canonical replay projection (`buildReplayMessages`). Backed by `InMemorySessionStore`, rollback-safe `JsonlSessionStore`, and isolated shadow-git `WorkspaceSnapshotStore` (`GIT_INDEX_FILE` + bare repo + disabled hooks/filters, >1 MiB/mode/symlink support + memory fallback) for atomic `checkpointWorkspace()` / `rewindWorkspace()`.
- **Safe cut points, 128K hot-cache summarizer, verified pinning & file-ops continuity**: `findSafeCutPoint` never lands on a `tool` result message, keeping call/result pairs intact. Both L3 `createWorkspaceHarness` and L4 `SessionCompactor` (including `CodingAgent`'s `onBeforeCompact`/`onAfterCompact` hooks) share `generateCompactionSummary` (`packages/coding-agent/src/context/compaction/summarizer.ts`), unlocking hot-cache compaction up to 128K tokens / model window with live `LocalContextSnapshot` prefix alignment and `compaction` telemetry spans. `extractPinnedConstraints` accepts `<pinned-constraints>` XML only from verified checkpoint replay messages (blocking Compaction-Eviction injection), cumulative file operations carry forward `<read-files>` and `<modified-files>`, and prose truncation always preserves both metadata blocks.

## Pi v1.10.0 Concepts vs Mico Desktop Safety Guarantees

| Dimension | Pi v1.10.0 Concept Adapted | How Mico Adapts & Preserves Desktop Safety |
| --- | --- | --- |
| **Provider transport** | Cross-provider message transforms, prompt caching, complete usage, faux provider | Keeps Mico's **zero-SDK, zero-Node HTTP/SSE** adapters (`fetch`) with shared `transformMessages` (orphan call/result cleanup + hashed `clampPromptCacheKey`), single-feature-isolated negotiation (`cacheControlTtl`, `promptCacheRetention`, `reasoningEncryptedContent`), Anthropic adjacent-user merging & adaptive `'xhigh' → 'high'` fallback, privacy-preserving `ProviderError` (retryable `overloaded_error`, non-retryable 429 quota), and `createFauxChatProvider`. |
| **Tool substrate & prompts** | 4-tool coding default (`read`, `write`, `edit`, `bash`) + lean tool-driven prompt | Adopted as L2 `createMinimalHarness` (`toolProfile: 'minimal'`, `promptPreset: 'minimal'`, cache-safe `setActiveTools()`); L3/L4 keep `read-only`, `standard`, and `full` profiles including `RunToolProgram`, `DelegateResearch` (shared cache prefix + persistent reminders + `TurnObservations`), `ReadToolResult`, skills, memory, and MCP. |
| **Edit & shell reliability** | Fuzzy edit fallback, BOM/CRLF preservation, unified diff output, Unix process-group kill & post-exit pipe grace | Adopted in `packages/coding-agent/src/tools/filesystem/edit-diff.ts`, `edit-tool.ts`, `syntax-check.ts` (zero-dep Node 22 `.ts/.mts/.cts` checks), and `createLocalBashOperations` (`scrubbedParentEnv`, cross-platform `seatbelt`/`bwrap`/`auto` + `deniedReadPaths`, Pi-inspired `waitForChildProcess` 100 ms idle grace), layered with canonical `withFileMutationQueue`, expanded protected build/config paths, optional `autoAllowSafeCommands`/`blockDangerousCommands`/`protectSensitiveReads`, and post-approval target revalidation. |
| **Extension hooks** | Tool/context/compaction lifecycle hooks and custom tools | Implemented as typed `ExtensionRunner` with per-hook timeouts, first-decision `runAfterModelStep` short-circuit, and **fail-closed `onToolCall`**; extensions can narrow (`block`, `ask`, `modify`) but never bypass Mico's permission mode, `rememberDenials`, or desktop window-scoped approval dialog. |
| **Tree sessions & cut-point compaction** | Append-only JSONL `SessionTree`, in-place branching, cut-point auto-compaction, `<read-files>` / `<modified-files>` | L3 `createWorkspaceHarness` supports full `SessionTree`, `JsonlSessionStore`, LCA `collectAbandonedBranch`/`branchWithSummary`, shadow-git `WorkspaceSnapshotStore` rewind, and 128K/window hot-cache manual/mid-turn compaction with verified-only `<pinned-constraints>`. L4 desktop shares `generateCompactionSummary` with hot-cache wiring and `<read-files>` / `<modified-files>` while keeping transactional SQLite `SessionEventLog`, write-ahead `ExecutionJournal`, settled-boundary compaction, and unknown-tool recovery blocking. |
| **Diagnostics & traces** | Structured tool `details` and typed lifecycle events | `ToolExecutionTrace` carries `details`, `errorKind`, and `durationMs`; `TelemetryContext` reports aligned cache-coverage counters, pure retry-free TTFT, and `compaction` spans; `SessionToolJournal` persists `cacheWriteTokens` and `StoredToolTrace`, while `getSessionDiagnostics` and `getSessionCacheDiagnostics` expose content-free run and cache metrics without ever exposing prompt or output bodies. |

## Mini Harness Evolution Roadmap (Phase A → Phase B → Phase C)

![Progressive Mini Harness Evolution Roadmap (Phase A -> B -> C)](diagrams/harness/05-mini-harness-roadmap.svg)

*Three-phase roadmap linking the landed L0–L5 foundation (Phase A) to near-term isolation, UX, telemetry, and delegation milestones (Phase B) and frontier autonomous capabilities (Phase C). See [harness-evaluation.md](harness-evaluation.md#open-capabilities-and-acceptance-criteria) for detailed verification evidence.*

### Phase A (Landed) — Foundation

All six foundation layers (L0–L5) are implemented and continuously gated by `pnpm lint`, `pnpm typecheck`, `pnpm test:lint`, `pnpm test`, `pnpm test:coverage`, `pnpm build`, and `node scripts/lint/architecture.mjs` (see [harness-evaluation.md](harness-evaluation.md) and [testing.md](testing.md#coverage-gate) for current verification criteria):

| Milestone | Delivered Primitives | Verification Scope |
| --- | --- | --- |
| **L0 + L1 Substrate & Core Loop** | Zero-Node four-protocol adapters with read-only `provider`/`modelId`/`isAdaptiveThinking`, `transformMessages` (orphan `tool-result` cleanup & hashed `clampPromptCacheKey`), single-feature-isolated `request-negotiator` (`cacheControlTtl`/`promptCacheRetention`/`reasoningEncryptedContent`), Anthropic adjacent-user merging & `'xhigh' → 'high'` fallback, Ollama `toolChoice: 'none'` tool omission, Responses `reasoning.encrypted_content` & incomplete-tool stripping, retryable `overloaded_error` vs non-retryable 429 quota, `createFauxChatProvider`; zero-Node `runModelLoop`/`createAgentController` with cache-preserving `toolChoice: 'none'`, assistant provenance, 3-warn/5-disable oscillating `RepeatedToolFailures` + target-scoped clearing, `Retry-After` ceiling guard, `TextGeneration` telemetry/`maxReasoningChars`, `maxSteps`/`remainingSteps`/`elapsedMs` contexts, `ExecutionJournal.recordContinuationPrompt`, and pure retry-free TTFT | `@mico/ai-providers` and `@mico/agent-core` suites |
| **L2 Minimal Coding Harness** | `createMinimalHarness`, 4-tool `minimal` profile (`Read`/`Write`/`Edit`/`Bash`), cache-safe `setActiveTools()`, `< 600`-token `promptPreset: 'minimal'`, pluggable `WorkspaceOperations`, canonical `withFileMutationQueue`, fuzzy + atomic `additional_edits` + zero-dep Node 22 `.ts/.mts/.cts` syntax-checked `Edit`/`Write`, `scrubbedParentEnv` + cross-platform `seatbelt`/`bwrap`/`auto` + `deniedReadPaths` + 100 ms `waitForChildProcess` pipe-idle-grace `Bash`, expanded protected build/config paths, hardened `classifyBashCommandIntent` + optional permission routing, post-`modify` `executeBatch` re-partitioning | `@mico/coding-agent` tool and harness suites |
| **L3 Extensible Workspace Harness** | `createWorkspaceHarness`, append-only `SessionTree` with LCA `collectAbandonedBranch`/`branchWithSummary`, isolated shadow-git `WorkspaceSnapshotStore` (+ memory fallback), rollback-safe `JsonlSessionStore`, `buildReplayBindings` (stripping pre-checkpoint OpenAI Responses IDs), fail-closed 9-hook `ExtensionRunner` (first-decision `runAfterModelStep`), hardened `VerificationGate`/`SpecCritic`/`ReasoningSandwich`, ambient `AGENTS.md`/skills discovery, `findSafeCutPoint` & 128K/window hot-cache compaction with `LocalContextSnapshot` alignment, `compaction` telemetry spans, verified-only `<pinned-constraints>`, and multi-round `<read-files>`/`<modified-files>` continuity | `@mico/coding-agent` session, extension, and compaction suites |
| **L4 Desktop Alignment & Diagnostics** | `CodingAgent` option parity, Ring-1 static prefix anchoring (`context.ts`) + session-scoped `TurnObservations`/`lastStepAtMs` + deterministic `${toolCallId}:${contentHash}` latching, desktop `SessionCompactor` hot-cache wiring, async `ReadTaskProgress` PlanFence currency, `DelegateResearch` shared cache prefix & persistent reminders, hardened pooled MCP (header cleanup, bounded `terminateSession()` + async quit drain, `list_changed`, cancellable queue, 1× pre-call reconnect, cached Ajv + `isMcpInputSchemaDeclarable()`), Memory anti-poisoning (`assertSafeMemoryWrite`), `evidencePaths` SHA-256 staleness, unified acronym/CJK BM25 recall + `<` escaping, POSIX `0o600` JSON permissions, `getSessionDiagnostics` + `getSessionCacheDiagnostics`, and RCEM `architecture/process-imports` + L0 zero-`node:*` + internal package DAG guards | Application (`src/main/ai`), `@mico/ui`, architecture lint, and Electron E2E suites |
| **L5 Deterministic Test Harness** | `createTestHarness` combining isolated temp directories, seeded files, `createFauxChatProvider` (simulated prompt caching), full `AgentEvent`/`ToolExecutionTrace` capture, and deterministic `cleanup()` | Zero-network behavioral contract suites across L0–L3 |

### Phase B — Near-Term Mini Harness Evolution

Four focused upgrades build directly on Phase A's seams without breaking existing contracts:

| Milestone | Owning Seam | Design Goal | Explicit Acceptance Gate |
| --- | --- | --- | --- |
| **1. True Virtual / Sandboxed `WorkspaceOperations`** | `packages/coding-agent/src/tools/path-policy.ts`, `packages/coding-agent/src/tools/operations/index.ts`, `packages/coding-agent/src/tools/filesystem/file-mutation-queue.ts` | Building on the landed cross-platform OS sandbox (`sandbox: 'seatbelt' \| 'bwrap' \| 'auto'` with `failClosed`, `deniedReadPaths`, and `scrubbedParentEnv` in `tools/operations/`), decouple canonical path resolution in `Read`, `Edit`, `Write`, and `authorizeTool` from host `fs.realpath` so custom `WorkspaceOperations` work cleanly for virtual in-memory filesystems or container sandboxes without requiring real host files. | Full `Read`/`Edit`/`Write`/`authorizeTool` test matrix passes against an in-memory VFS with zero host filesystem access while preserving post-approval `target.revalidate()` TOCTOU invariants identically across virtual and OS sandboxes. |
| **2. Desktop L4 Opt-In Mid-Turn Compaction & Session Tree Branching UI** | `packages/coding-agent/src/session/session-tree.ts`, `packages/coding-agent/src/runtime/turn/executor.ts`, `src/main/ai/session/sqlite-session-store.ts` | Bring L3's cut-point auto-compaction and non-destructive `SessionTree` branching, labels, and branch summaries into Electron SQLite and the Looseleaf desktop UI through pure `@mico/coding-agent/contracts` IPC. | Opt-in UI toggle, interruption/crash-recovery tests during mid-turn summary generation, single-execution mutation verification, preserved original receipts, and intact SQLite unknown-tool recovery gates. |
| **3. Zero-ALS Typed Telemetry Contract (`TelemetryContext`)** *(Landed)* | `packages/agent-core/src/telemetry.ts`, `packages/agent-core/src/loop/model-loop.ts`, `packages/agent-core/src/text-generation.ts`, `packages/coding-agent/src/harness/controller.ts` | Explicit callback-scoped spans (`turn`, `model_step`, `tool_execution`, `compaction`/`text_generation`), parent-child span links, pure retry-free TTFT and step/tool durations, and content-free `NullableUsageSummary` (`complete \| partial \| missing` with aligned cache-coverage counters keeping unavailable usage strictly `null` vs `0`) usable across L0–L5 with zero `AsyncLocalStorage`. | **Landed & verified**: `@mico/ai-providers` and `@mico/agent-core` stay 100% Node-builtin-free (`architecture/process-imports` passes), privacy tests assert zero prompt/argument/output leakage, spans close cleanly on `StepLimitError`/abort, and `ModelLoop`/`TextGeneration` enable `collectPerformanceMetrics: true` automatically whenever telemetry or usage callbacks are attached. |
| **4. Programmable Subagent Primitive** | `packages/coding-agent/src/tools/delegate-research-tool.ts`, `packages/coding-agent/src/harness/minimal.ts`, `packages/coding-agent/src/tools/registry.ts` | Generalize beyond read-only `DelegateResearch` to configurable child harnesses composed directly on `createMinimalHarness` + `withActiveTools()` (custom prompt preset, tool profile, model selection, budget ceiling, streamed child events). | Hard step, tool-call, input-token, serialized-byte, and timeout ceilings verified deterministically via `createTestHarness`, with parent-to-child cancellation propagation and settlement wait. |

### Phase C — Frontier Autonomous Harness Horizon

Frontier capabilities advance only behind measurable baselines, trace-grounded A/B validation, and strict safety gates (incorporating empirical lessons from [Awesome Harness Engineering](https://github.com/ai-boost/awesome-harness-engineering)):

| Milestone | Builds On | Frontier Capability | Explicit Acceptance Gate |
| --- | --- | --- | --- |
| **1. Worktree-Isolated Writable Workers** *(Next)* | Virtual `WorkspaceOperations`, `authorizeTool`, `packages/coding-agent/src/tools/filesystem/edit-diff.ts` | Per-worker isolated git worktrees pinned to base SHA (`git worktree add --detach`), explicit permission/network scopes with harness & secrets strictly outside the sandbox (read-only config/hooks protection), windowed diff previews, reviewable patch proposals, zero-mutation in-memory ORT conflict probing via `git merge-tree --write-tree`, and ephemeral merged-tree verification before landing edits. | Two concurrent workers editing the same file yield two inspectable patch proposals without modifying the user's uncommitted working tree; `git merge-tree --write-tree` detects textual conflicts without touching the main index; shell/network boundaries stay explicitly bounded; paired A/B evals against a single-agent control prove net lift justifies multi-worker token overhead (`Carpool` discipline). |
| **2. Paired A/B Harness Eval Suite** *(Landed)* | `createTestHarness`, `TelemetryContext`, `FauxChatProvider`, `createFrontierHarnessExtensions` | Live dual-protocol (`anthropic-compatible` & `openai-compatible`) paired AB/BA benchmark runner (`packages/coding-agent/src/eval/`, `pnpm eval`) separated from offline contract tests, featuring counterbalanced AB/BA interleaving, isolated per-trial `sessionId`s, 19 multi-file pre-seeded defect repos (10 core, 3 `long-horizon-cache`, 2 5-turn `compaction-cliff`, 2 `multi-turn-cache`, 2 `security-injection`), mandatory negative-control gates, tamper-proof read-only hidden graders, Change Hygiene (`readonlyPaths`, symlinks, stray patterns), `trajectoryAssertions` & `luckyPass` attribution, compaction telemetry & Step-2+ / Cross-Turn Step-1 PCHR, scenario-clustered repeat stats, `context_overflow` separation, protocol-aware `--pricing`, exact McNemar + paired sign-flip permutation + bootstrap 95% CI + Hodges–Lehmann statistics, and strict `null` vs `0` usage separation. | **Landed & live-verified**: negative controls fail 19/19 on unmodified seed repos; every harness optimization is gated by live paired AB/BA evaluation against `.env` endpoints with zero test tampering and transparent token/latency accounting. See [harness-evaluation.md](harness-evaluation.md#paired-ab-harness-evaluation) for live benchmark tables and rejected approaches. |
| **3. Semantic Memory Consolidation** *(Next)* | `packages/coding-agent/src/memory/schema.ts`, `src/main/ai/memory/safety.ts`, `src/main/ai/memory/evidence.ts`, `src/main/ai/memory/recall.ts`, `SessionTree` | Building on the landed write anti-poisoning (`assertSafeMemoryWrite`), `evidencePaths` SHA-256 staleness verification, unified acronym/CJK BM25 recall with `<` escaping, and POSIX `0o600` atomic JSON storage, add offline/background cross-session distillation & hybrid semantic retrieval with bi-temporal validity tombstones (`valid_from`/`valid_to`) and strict cross-project scope partitioning. Never replaces deterministic `rg`/`glob` for live source code. | Paired A/B benchmark demonstrates paraphrase-recall gain over the unified acronym/CJK BM25 baseline without regressing precision, deletion/correction/tombstone freshness, `evidencePaths` staleness invalidation after refactors, cross-project isolation, write anti-poisoning (`arXiv:2609.13889`), or explicit user approval for memory writes and forgets. |
| **4. Durable Parked Tasks & Goal Schedulers** *(Next)* | `SqliteSessionStore`, `packages/coding-agent/src/tools/task-progress-tool.ts`, `JsonlSessionStore` | Checkpointed park/signal/resume phases across restarts combining the Pi Durable **Effect Sandwich** (`persist intent -> execute -> persist result`), deterministic idempotency keys + local WAL action ledger + post-crash target reconciliation (`arXiv:2611.23353`), aligned context+workspace checkpoints (`AgentRewind`), persisted monotonic safety budgets, and non-restoration of stale session-scoped permissions across `--resume`. | Crash-safe restart identity, zero duplicate side effects under crash+replay fault injection, explicit wall-clock/step/token/resume ceilings surviving restarts, fresh re-authorization across process boundaries, and strict unknown-tool-outcome blocking (never auto-resuming across unsettled side effects). |

> **Harness Expiry Discipline (`HARNESS_CHECKLIST` & `FreeHand arXiv:2612.02442`):** Every harness middleware component carries an explicit removal trigger. Keep structural ACI and safety boundaries permanent (`resolveWorkspacePath`, `authorizeTool`, `ExecutionJournal`, `TelemetryContext`), but periodically re-run paired A/B ablations on newer frontier models and retire scaffolding (such as prompt-level nudges or strict verification gates) whenever a baseline arm matches or beats it at lower cost/latency.

### Architecture view assessment

The Archify set now covers the main execution architecture from system context to protocol detail. The desktop map is a navigational container/component view. The system-context map names the user, workspace, configured provider, reviewed MCP service and Electron runtime. The durable-turn map makes admission, compaction, checkpoint pinning, journal-before-dispatch, settlement-before-publication, restart recovery and shutdown drain explicit.

The most important decisions are recorded in the [ADR index](adr/README.md). The records cover the typed IPC boundary, durable journal and replay, layered host, provider normalization, prefix-immutable context and host-owned side-effect governance. The diagrams remain focused on behavior and ownership, while the ADRs preserve rationale, rejected alternatives and consequences.

The current view set is strong for execution and recovery. A dedicated deployment diagram and a SQLite ERD remain optional follow-ups when packaging and schema evolution become stable enough to justify another maintained view.

### Archify diagrams

Keep the HTML files together for offline navigation. Select a node to inspect its source ranges. For a node that opens another map, use Alt-click to inspect it instead. Source links on GitHub require network access.

Edit the JSON for the behavior you change. Each map pins its source references to a Git revision. When updating a map, check its ranges against the new commit before changing `meta.repository.revision`.

| Map | Edit when changing | Outputs |
| --- | --- | --- |
| [Desktop architecture](diagrams/archify/mico-architecture.json) | Electron processes, IPC validation, native resources or storage ownership | [Interactive](diagrams/mico-architecture.html) · [SVG](diagrams/mico-architecture.svg) |
| [System context](diagrams/archify/mico-system-context.json) | External user, workspace, provider, MCP and Electron trust boundaries | [Interactive](diagrams/mico-system-context.html) · [SVG](diagrams/mico-system-context.svg) |
| [Coding agent](diagrams/archify/mico-coding-agent.json) | Headless and desktop execution paths, session storage or the shared model loop | [Interactive](diagrams/mico-coding-agent.html) · [SVG](diagrams/mico-coding-agent.svg) |
| [AI providers](diagrams/archify/mico-ai-providers.json) | Discovery, replay, protocol selection or stream completion | [Interactive](diagrams/mico-ai-providers.html) · [SVG](diagrams/mico-ai-providers.svg) |
| [Desktop turn](diagrams/archify/mico-runtime-workflow.json) | Admission, event delivery, settlement or cancellation | [Interactive](diagrams/mico-runtime-workflow.html) · [SVG](diagrams/mico-runtime-workflow.svg) |
| [Durable turn and recovery](diagrams/archify/mico-durability-recovery.json) | Safe compaction, journal ordering, unknown outcomes, restart recovery and shutdown drain | [Interactive](diagrams/mico-durability-recovery.html) · [SVG](diagrams/mico-durability-recovery.svg) |
| [Tool execution](diagrams/archify/mico-tool-execution.json) | Batch scheduling, permissions, interrupted operations or replay order | [Interactive](diagrams/mico-tool-execution.html) · [SVG](diagrams/mico-tool-execution.svg) |
| [Chat Completions stream](diagrams/archify/mico-provider-stream.json) | SSE parsing, tool arguments or completion checks | [Interactive](diagrams/mico-provider-stream.html) · [SVG](diagrams/mico-provider-stream.svg) |

Use [Archify 3.4.0](https://github.com/tt-a1i/archify/tree/1330e73a2bb94e3255491f2e0320873558ba6289) with Chrome installed. Set `ARCHIFY` to the absolute path of the checkout's `archify` directory. Run the following in a POSIX shell from the Mico root. The temporary directory keeps browser checks and screenshots outside the published files.

```sh
set -eu
root="$PWD"
stage="$(mktemp -d)"
mkdir -p "$stage/docs/diagrams"
for spec in "$root"/docs/diagrams/archify/mico-*.json; do
  name="$(basename "$spec" .json)"
  kind="$(node -p 'require(process.argv[1]).diagram_type' "$spec")"
  (cd "$stage" && node "$ARCHIFY/bin/archify.mjs" finalize "$kind" "$spec" \
    "docs/diagrams/$name.html" --repo-root "$root" --quality showcase --out-dir "$name-review" --json)
  (cd "$stage" && node "$ARCHIFY/bin/archify.mjs" visual-check "docs/diagrams/$name.html" \
    --out-dir "$name-review" --summary --require-provenance)
  node "$ARCHIFY/bin/export-svg.mjs" "$stage/docs/diagrams/$name.html" "$stage/docs/diagrams/$name.svg" auto
  sed 's/[[:blank:]]*$//' "$stage/docs/diagrams/$name.html" > "docs/diagrams/$name.html"
  sed 's/[[:blank:]]*$//' "$stage/docs/diagrams/$name.svg" > "docs/diagrams/$name.svg"
done
```

Review the light and dark screenshots in `$stage/*-review/` for overlapping labels and ambiguous connections. Open the desktop map locally, follow each package to its workflow and check that **Back to parent** returns to the referring map.

### Diagram Sources & Local Validation

All five SVG diagrams (`docs/diagrams/harness/*.svg` and `*.zh-CN.svg`) and the offline [Interactive Harness Explorer](diagrams/harness-explorer.html) are generated deterministically from the structured specifications in `docs/diagrams/harness/specs/*.json`. Validate or regenerate them locally from the repository root:

```sh
# Check that all 10 bilingual SVGs match specs/*.json (omit --check to regenerate)
node scripts/docs/render-harness-diagrams.mjs --check

# Check that the offline interactive explorer matches specs/*.json (omit --check to regenerate)
node scripts/docs/build-harness-explorer.mjs --check
```
