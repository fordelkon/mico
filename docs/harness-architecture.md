# Progressive Coding Agent Harness Architecture

[简体中文](harness-architecture.zh-CN.md) · [Interactive explorer](diagrams/harness-explorer.html) · [Execution guide](agent-harness.md) · [Design principles](design.md) · [Evaluation](harness-evaluation.md)

Mico organizes its AI runtime as a **progressive spectrum of minimal-to-complete harnesses** across three workspace packages (`@mico/ai-providers`, `@mico/agent-core`, `@mico/coding-agent`) and the Electron desktop host (`src/main/ai/`). Each layer is a self-contained, testable deep module with a narrow interface that builds directly on the layer beneath it without leaking host concerns downward.

This architecture adapts foundational lessons from [Pi (`@earendil-works/pi-*`)](https://pi.dev) v1.10.0 and frontier harness engineering—minimal tool substrates, cross-provider message normalization, prompt caching, truncated-call guards, pluggable tool operations, append-only session trees, cut-point compaction, typed extension hooks, and deterministic faux-provider testing—while preserving Mico's zero-SDK HTTP providers, fail-closed tool approval policies, and SQLite-backed desktop durability.

> **Interactive views:** Open the offline [Interactive Harness Explorer](diagrams/harness-explorer.html) in any browser to inspect all 5 synchronized L0–L5 harness views with EN/中文 toggling, zoom/pan, node source/symbol/invariant cards, and upstream/downstream path tracing. For the full-system Electron + workspace package overview and end-to-end runtime workflow, see the Archify diagrams: [System Architecture](diagrams/mico-architecture.html) ([SVG](diagrams/mico-architecture.svg)) and [Runtime Workflow](diagrams/mico-runtime-workflow.html) ([SVG](diagrams/mico-runtime-workflow.svg)).

## Layered Harness Spectrum

![L0–L5 Progressive Harness Spectrum & Enforced Package Seams](diagrams/harness/01-architecture-spectrum.svg)

*Static view of the L0–L5 layer stack and the orthogonal L5 verification & seam rail (`architecture/process-imports`). Open [diagrams/harness-explorer.html](diagrams/harness-explorer.html) for interactive source inspection and path tracing.*

| Level | Entry Point | Owning Package | What It Adds | Primary Use Cases |
| --- | --- | --- | --- | --- |
| **L0** | `createChatProvider`, `createFauxChatProvider` | `@mico/ai-providers` | Normalized streaming, cross-provider replay hygiene (`transformMessages`), prompt caching, complete `ProviderUsage`, tool-call JSON repair, safe error classification | Direct model transport, protocol testing, scripted deterministic backends |
| **L1** | `runModelLoop`, `createAgentController` | `@mico/agent-core` | Multi-step loop, `maxSteps` / `StepLimitError`, truncated-call guard, real-time tool settlement, structured `ToolExecutionTrace` (`details`, `errorKind`, `durationMs`), `AgentEvent`, `AgentHistoryPort` composition, steering & follow-up queues | Policy-free chat loops, lightweight subagents, non-filesystem tool agents |
| **L2** | `createMinimalHarness` | `@mico/coding-agent` | Lean coding prompt (`buildSystemPrompt` `'minimal'` + trust-safe `buildAttributedContextMessages`), `createWorkspaceTools` profiles (`minimal` = `Read`/`Write`/`Edit`/`Bash`), unified `ToolInterceptors`, pluggable `Operations`, `withFileMutationQueue`, fuzzy-fallback `Edit`, process-group `Bash` | Headless coding tasks, benchmarks, focused subagents, rapid prototyping |
| **L3** | `createWorkspaceHarness` | `@mico/coding-agent` | Append-only `SessionTree` (`JsonlSessionStore` / memory), typed `Extension` hooks (`toToolInterceptors()`), `AGENTS.md` guidance, skills, shared `generateCompactionSummary` cut-point `compact` & `autoCompaction` with file-ops tracking, `branch`/`label`, optional `ReadToolResult` index | Standalone CLI/SDK coding sessions, custom workflows, extensible agents |
| **L4** | `CodingAgent` + `Conversations` | `@mico/coding-agent` + `src/main/ai` | `SessionStore` durability (`InMemorySessionStore` or transactional SQLite `SessionRuntimeService` + indexed `SessionToolJournal`), deep `Models` (1-JOIN + SHA-256 LRU), `CodingAgent` compaction extension hooks, zero-Zod manifest IPC + `RendererSenderGate`, `PendingApprovalStore`, follow-up queue, diagnostics, and shutdown drain | Mico desktop application and custom durable hosts |
| **L5** | `createTestHarness` | `@mico/coding-agent` | Isolated temp workspace + `createFauxChatProvider` + recorded `AgentEvent`s, tool traces, token usage, file helpers, and `cleanup()` | Fast CI-safe behavioral tests and harness regression suites |

### Harness Level Selection Decision Matrix

Choose the lowest level whose guarantees satisfy your task; each higher layer adds explicit runtime and token cost only when you opt into it.

| Level | Runtime Footprint & Node/FS Deps | Baseline Prompt Overhead | Persistence Model | Approval & Security Model | Extension & Hook Surface | Ideal Scenarios |
| --- | --- | --- | --- | --- | --- | --- |
| **L0** `@mico/ai-providers` | Zero third-party LLM SDKs; Web `fetch` + SSE/NDJSON (runtime-agnostic) | `0` tokens (caller supplies system prompt) | Stateless per request; pure `transformMessages` normalization | Caller-owned; privacy-safe `ProviderError` strips raw upstream bodies; no tool execution | Per-endpoint `createRequestNegotiator` feature probing | Direct multi-protocol streaming, protocol conformance tests, scripted `FauxChatProvider` fixtures |
| **L1** `@mico/agent-core` | Zero Node built-ins (enforced by `architecture/process-imports`); async generator + `AbortSignal` | `0` tokens (caller supplies `systemPrompt`) | In-memory `messages` or external `AgentHistoryPort` (composed by L2/L3) or caller-owned `ExecutionJournal` | Policy-free via `ToolExecutionPort` seam; enforces `maxSteps`, `length`-truncation guard, and `RepeatedToolFailures` | `prepareNextStep`, `onAfterStep`, `onEvent`, `subscribe()`, `steer()`, `followUp()` | Non-filesystem tool agents, lightweight chat controllers, custom host orchestration loops |
| **L2** `createMinimalHarness` | Node FS & shell via injectable `WorkspaceOperations`; zero ambient disk discovery | `< 600` estimated tokens (`promptPreset: 'minimal'`, 4 tools via `createWorkspaceTools`: `Read`/`Write`/`Edit`/`Bash`) | In-memory `SessionTree` via `AgentHistoryPort` | `HarnessApprovalPolicy` (`'auto-approve' \| 'deny-all' \| callback`), `resolveWorkspacePath`, `withFileMutationQueue`, detached process-group `Bash` | Optional `extensions` (`ExtensionRunner.toToolInterceptors()`), `customTools`, dynamic `setActiveTools()` | Headless coding scripts, focused subagents, single-shot benchmarks, minimal prototyping |
| **L3** `createWorkspaceHarness` | Node FS + ambient `AGENTS.md`/skills discovery (user-role via `buildAttributedContextMessages`) + optional `ReadToolResult` observation index | Variable (`minimal` or `standard` preset + user-attributed guidance/skills + extension sections) | Append-only `SessionTree` (in-memory or rollback-safe `JsonlSessionStore`) with `branch()`, `label()`, `context_edit`, and shared `generateCompactionSummary` cut-point `compact()` | Full L2 path containment, protected-path & post-approval `target.revalidate()`, fail-closed `onToolCall` + `hookTimeoutMs`, cancellable `beforeCompact` | Full 9-hook `ExtensionRunner` + custom Zod tools + prioritized prompt sections | Standalone CLI/SDK coding sessions, branching exploration, long-running extensible workflows |
| **L4** `CodingAgent` + `src/main/ai` | Electron Main/Preload/Renderer + SQLite `runtime_events`, deep `Models`, MCP (`src/main/ai/mcp/index.ts`), Memory, `DelegateResearch`, `RunToolProgram` | Standard desktop policy + scoped memory recall + handoff + deferred MCP/skill catalogs (48,000-token default budget) | Transactional SQLite `SessionRuntimeService` + indexed `SessionToolJournal` + shared `generateCompactionSummary` `SessionCompactor` (or headless `InMemorySessionStore`) | Window-scoped approvals (`PendingApprovalStore`), `RendererSenderGate` crash/navigation teardown, `rememberDenials`, protected-path guards, unknown-tool recovery gate, graceful shutdown `drain()` | `CodingAgentOptions` (`extensions` incl. `onBeforeCompact`/`onAfterCompact`, `customTools`, `toolProfile`, `promptPreset`, `operations`, `mcp`, `memories`) | Mico desktop application and multi-session durable hosts needing crash recovery |
| **L5** `createTestHarness` | Isolated temp directory + `createFauxChatProvider` (zero live network; disk discovery off by default) | Minimal or standard preset under test (prompt-cache simulation enabled by default) | Ephemeral temp-dir `SessionTree` / optional `JsonlSessionStore`, removed by `cleanup()` | Deterministic test approval policy + full `AgentEvent`, `ToolExecutionTrace`, and `errorKind` capture | Full `extensions`, `customTools`, and `operations` support under deterministic replay | Fast CI regression suites, behavioral harness verification, tool/compaction/cache assertions |

## Deep Principle Walkthroughs

The three diagrams below trace the core runtime invariants enforced across L0–L4: execution & security gating, cross-provider replay & prompt caching, and append-only session tree compaction.

### Execution Pipeline & Security Gates

![Turn Lifecycle, Fail-Closed Security Gates & Tool Batching](diagrams/harness/02-execution-workflow.svg)

Every turn moves through four deterministic stages whose ordering guarantees that extensions, concurrency scheduling, filesystem checks, and durability journals can never weaken one another:

1. **Stage 1 — Admission, Loop Guards & Truncated-Call Protection**: `TurnExecutor` previews history via `previewTurn`, runs at most one bounded pre-turn `compactPendingContext` if projected input exceeds budget (rejecting with `ContextBudgetExceeded` if still oversized), and pins the turn with `beginTurn`. Inside `@mico/agent-core`, `runModelLoop` enforces `maxSteps` (`StepLimitError`), backs off transient pre-stream failures via `ModelStepRetry` before side effects occur, and breaks identical failing batches via `RepeatedToolFailures`. If a response ends with `finishReason === 'length'`, the **truncated-call length guard** refuses to execute any partially emitted tool calls, settles them with synthetic retryable error results, and permits at most `MAX_OUTPUT_TOKEN_RECOVERIES` (1) automatic continuation before surfacing `OutputTokenLimitError`.
2. **Stage 2 — Exact Fail-Closed Security Gate Ordering**:
   - **Fail-closed `beforeToolCall` (`ExtensionRunner.toToolInterceptors()` + `ToolRegistry`)**: Extensions adapt directly to `ToolRegistry`'s unified `ToolInterceptors` contract (no intermediate bridge layer). Every extension receives a `structuredClone(input)` so hooks cannot mutate shared state. Decisions evaluate `allow | modify | ask | block` in registration order under `ToolRegistry`'s cooperative deadline `AbortSignal` (`hookTimeoutMs`, default 10 s); any thrown exception or timeout reports via `onError` and immediately returns `action: 'block'`.
   - **Post-`modify` concurrency re-partitioning (`ToolRegistry.executeBatch`)**: `partitionResolvedCalls` re-evaluates `isConcurrencySafe` **after** `beforeToolCall` finishes modifying arguments. If a hook rewrites a safe read into an unsafe operation, that call breaks out into a serial batch rather than running concurrently with sibling reads.
   - **Canonical path containment, approval & TOCTOU revalidation (`resolveWorkspacePath` + `authorizeTool` + `target.revalidate()`)**: Paths are resolved segment-by-segment against canonical `realpath` (including dangling symlinks and `..` traversal) to block workspace escape. `authorizeTool` enforces permission modes, protected-path guards (`AGENTS.md`, registered skill roots), and per-turn `rememberDenials`, while the desktop renderer subscribes to live approvals through `PendingApprovalStore` (`usePendingApprovals`) rather than re-scanning the message transcript. After user approval waits complete, `target.revalidate()` verifies that the canonical target identity has not changed before any write/edit runs.
3. **Stage 3 — Sandboxed Mutation & Real-Time Settlement**: `withFileMutationQueue` serializes concurrent mutations targeting the same canonical file path while allowing edits on distinct files to proceed independently. `createLocalBashOperations` launches Unix commands in detached process groups (`detached: true`) and runs `terminateProcessTree` (`-pid` `SIGTERM` → `SIGKILL` on Unix; `taskkill /t` on Windows) on timeout or abort so child processes never leak. Immediately after each tool finishes, `ExtensionRunner.runToolResult` runs (degrading safely to a warning on hook error so settled output is never lost), and `onExecutionStarted` / `onExecutionSettled` fire **per tool in real time** into `ExecutionJournal` / indexed `SessionToolJournal` (O(1)/O(K) queries over `SessionEventLog`)—while final `tool-result` parts are always replayed back to the model in strict assistant submission order. Durability write failures propagate directly rather than fabricating tool errors, and any started-but-unsettled tool activates the desktop unknown-outcome recovery gate.
4. **Stage 4 — Steering Snapshot, Next-Step Preparation & Closure**: `getSteering()` snapshots pending mid-turn user corrections and commits `apply()` once at next-step admission so transient retries never drop steering. `prepareNextStep`, `onAfterStep`, `runBeforeModelStep`, and `runTransformContext` enable mid-turn cut-point compaction (in L3) or clean loop termination (`action: 'stop'`), before `followUpQueue`, `runAfterTurn`, and `TurnDisplayAssembler` settle the turn. In the desktop host, `RendererSenderGate` tracks each window once and tears down active turns and compactions on `render-process-gone`, cross-document `did-start-navigation`, or `destroyed`.

### Cross-Provider Replay, Budgeting & Prompt Caching

![Replay Projection, Cross-Provider Normalization, Budgeting & Prompt Caching](diagrams/harness/03-replay-dataflow.svg)

Mico separates **immutable durable facts** on disk from **request-only projections** sent over the wire, enabling safe model switching mid-session without sacrificing prompt-cache hit rates:

1. **Replay Projection & Cross-Provider Hygiene**: Durable history in `SessionTree` JSONL or SQLite `runtime_events` (`SessionEventLog` + indexed O(1)/O(K) `SessionToolJournal`) stays complete and untouched by token budgets. `buildReplayBindings` / `getSessionReplay` (backed by shared `packages/coding-agent/src/context/provider-messages.ts`) projects messages after the latest compaction or checkpoint and **strips pre-checkpoint OpenAI Responses `responseId` continuations** so `previous_response_id` can never silently re-inherit history that was already compacted away, while preserving signed reasoning metadata and non-destructive `context_edit` overlays. Next, `transformMessages` runs before every adapter serialization to strip foreign provider/model reasoning blocks and continuations, close orphaned `tool-call` parts with synthetic error `tool-result` parts, and deterministically clamp/hash `toolCallId` values to target protocol ceilings (40 or 64 characters) without collisions.
2. **Request-Only Budgeting & Observation Recovery**: `prepareTurnInput` (`packages/coding-agent/src/context/provider-input.ts`) projects onto a copy within the application input budget. `TurnObservations` caps eligible observations at 32 KiB on ingest, hashes repeated large observations (SHA-256 24-hex handles) into forward-only 128-byte duplicate previews, and monotonically latches shortened ceilings via `latchBudget` after idle-TTL sweeps or sawtooth batch evictions (~75% target) so subsequent warm steps never re-inflate older previews and bust the cached prefix; under tighter pressure it archives completed `Write`/`Edit` inputs into non-executable `archivedArguments` references so recent evidence stays intact. The model can inspect any omitted slice on demand via `ReadToolResult` with literal `find` and UTF-16 surrogate-safe paging (`splitsPair`), strictly scoped to the current attempt without re-running tools.
3. **Tentative-Commit Feature Negotiation (`request-negotiator`)**: Optional wire features (`toolChoiceNone`, `cacheControl`, `promptCacheKey`, `streamOptions`, `thinkingDisabled`, and adaptive-vs-budget thinking fallback) are probed on HTTP 400/422 responses (excluding explicit `responseHasContextOverflow` errors). Crucially, `toolChoiceNone` is stripped ahead of caching features and disables stay **tentative per request and commit only after a 2xx retry succeeds**—preventing a `tool_choice` quirk or unrelated thinking-parameter rejection from poisoning prompt caching for the rest of the session.
4. **Four Wire Adapters, Stream Finish Guard & Normalized Usage**:
   - **`anthropic-compatible`**: Attaches up to 4 `cache_control` breakpoints (`tools[last]`, `system`, and the last two eligible user/tool-result turns), supports negotiated `tool_choice: { type: 'none' }` and `x-session-id` affinity, replays `thinking` signatures and `redacted_thinking` verbatim, and supports `x-api-key` / Bearer auth fallback.
   - **`openai-responses`**: Handles `output_text`, multi-item `encrypted_content`, incremental `previous_response_id` (while resending `instructions`), Unicode-clamped `prompt_cache_key`, and maps `cacheRetention: 'long'` to `prompt_cache_retention: '24h'`.
   - **`openai-compatible`**: Extracts `reasoning_content` and tagged thinking, tolerates gateway stream quirks (null deltas, omitted tool indexes, string errors), and negotiates `stream_options` and `prompt_cache_key` independently.
   - **`ollama`**: Streams native NDJSON (`parseNdjson`), preserves custom headers, maps `think` effort, and reports `prompt_eval_count` / `eval_count` throughput.
   - Every adapter streams through the acyclic `create-provider.ts` factory's `withProviderFinish` guard (raising `incomplete_stream` if a stream ends without a terminal `ProviderFinish`) and conservative JSON repair for tool arguments, emitting normalized `ProviderUsage` (separating non-cached `inputTokens`, `cachedInputTokens`, and `cacheWriteTokens`, summed via `addProviderUsage`) and privacy-safe `ProviderError` classifications (`safeProviderFetch`, zero raw upstream error body retained).

### Append-Only Session Tree & Cut-Point Compaction

![Append-Only SessionTree, JsonlSessionStore & Cut-Point Compaction](diagrams/harness/04-session-tree-compaction.svg)

L3 `createWorkspaceHarness` combines Pi-inspired non-destructive tree sessions with tool-pair-safe compaction and cumulative file-operation continuity:

1. **Synchronous Tree Mutation + Rollback-Safe JSONL Persistence**: Every JSONL file begins with a strictly validated `SessionTreeHeader` (v1: `id`, `cwd`, `title`, `createdAt`) followed by append-only entries (`message`, `compaction`, `branch_summary`, `context_edit`, `label`, `metadata`) linked by `id` and `parentId` with `structuredClone` isolation. `branch(entryId)` repoints `leafId` without deleting any nodes, so multiple leaves coexist in one file (`getLeaves()`, `getBranch()`) alongside non-destructive `appendContextEdit` overlays (`replacement: null` hides a target from replay while keeping audit history intact). `JsonlSessionStore` **mutates `SessionTree` synchronously before queuing serialized disk I/O (`writeQueue`)**, guaranteeing exact lineage for back-to-back `appendMessage()` → `branch()` sequences while deferring file creation until the first real message or `flush()` and auto-repairing missing trailing newlines on reopen. If disk persistence fails, `persistAppendedEntry` executes cascading `tree[ROLLBACK_ENTRY](entryId, previousLeafId)` to remove the failed entry and any dependent children, labels, edits, or compactions so in-memory state never diverges from disk.
2. **Dual-Source Compaction Trigger & Tool-Pair-Safe Cut Points**: `shouldTriggerCompaction` evaluates `max(estimatedTokens, lastReportedInputTokens)` against `min(contextWindow - reserveTokens, budgetTokens)` (default `DEFAULT_COMPACTION_RESERVE_TOKENS = 16,384`). `findSafeCutPoint` walks backwards to retain `keepRecentTokens`, while `isValidCutPoint` **strictly skips `role === 'tool'` messages** (walking further backwards if trailing entries are tool results) so a kept suffix never begins with an orphaned tool result. When a safe cut lands on a mid-turn `assistant` message, `findSafeCutPoint` flags `isSplitTurn: true` and separates the active turn's initiating `turnPrefix` from prior `toSummarize` history so in-flight user constraints are never lost mid-turn.
3. **Shared Compaction Summarizer, Constraint Pinning & Cumulative File Continuity**: Both L3 `createWorkspaceHarness` and L4 `SessionCompactor` share `generateCompactionSummary` (`packages/coding-agent/src/context/compaction-summarizer.ts`), attempting single-batch hot-cache prefix reuse (keeping `tools` with negotiated `toolChoice: 'none'` and bounded compaction `thinkingEffort`) before falling back to bounded 32,000-token cold JSONL batches (up to 4 overflow-halving retries and a 64-request cap), while both L3 and L4 `CodingAgent` wire `ExtensionRunner` `onBeforeCompact` and `onAfterCompact` hooks. On every compaction, `extractPinnedConstraints` deterministically carries genuine user-authored prohibitions forward in an immutable `<pinned-constraints>` block (ignoring untrusted `tool` outputs and attributed guidance), and `extractFileOperations` promotes modified paths out of the read-only set into `<read-files>` / `<modified-files>` (persisted structurally on `CompactionTreeEntry`). L3 `createWorkspaceHarness` additionally pairs tree rollback with `checkpointWorkspace()` / `rewindWorkspace()` to restore disk and conversation state atomically.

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

`CodingAgent` coordinates multi-turn admission, model profiles, titles, approvals, steering, and graceful shutdown against any `SessionStore`—either `InMemorySessionStore` for headless/embedder hosts or the desktop SQLite `SessionRuntimeService` composed by [`Conversations`](../src/main/ai/conversation/conversations.ts):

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

Each boundary between levels is a narrow, testable seam enforced by package exports and `architecture/process-imports` (which checks process boundaries, `src/main/ai` one-way composition including `src/main/ai/mcp`, and five acyclic internal package DAG guards: `harness !-> conversation`, `skills !-> workspace`, `prompt !-> extensions`, `session-tree`/`jsonl-session-store` `!-> conversation`, and `ai-providers !-> index`; see [design.md](design.md#enforce-boundaries-with-mechanisms-not-vigilance)):

| Seam | Producer → Consumer | What Complexity the Deep Module Hides |
| --- | --- | --- |
| `ChatProvider` | `@mico/ai-providers` → `@mico/agent-core` | Four wire protocols (`openai-responses`, `openai-compatible`, `anthropic-compatible`, `ollama`) behind acyclic `create-provider.ts`, SSE framing, `transformMessages` replay hygiene, conservative tool-call JSON repair, prompt-cache negotiation, normalized `ProviderUsage`, and safe `ProviderError` classification. |
| `ToolExecutionPort`, `AgentHistoryPort` & `ExecutionJournal` | `@mico/coding-agent` / `src/main/ai` → `@mico/agent-core` | Keeps `@mico/agent-core` free of Node built-ins, filesystem access, and storage. `runModelLoop` stays policy-free while hosts enforce approvals and write-ahead journaling; L2/L3 harnesses compose `AgentController` directly through `AgentHistoryPort` with zero duplicated queue/steering/abort loops. |
| `WorkspaceOperations` | Host / test harness → built-in tools (`Read`, `Write`, `Edit`, `Bash`, `Glob`, `Grep`) | Isolates filesystem and shell I/O from tool contracts (`createWorkspaceTools`, `withFileMutationQueue`, BOM/CRLF + fuzzy matching + windowed diff in `packages/coding-agent/src/tools/edit-diff.ts`, head-tail truncation in `packages/coding-agent/src/tools/truncate.ts`, path containment and post-approval revalidation). |
| `Extension` / `ExtensionRunner` & `ToolInterceptors` | Extensions → L2/L3/L4 runtimes | Typed lifecycle hooks (`onBeforeTurn`, `onAfterTurn`, `onBeforeModelStep`, `onAfterModelStep`, `onTransformContext`, `onToolCall`, `onToolResult`, `onBeforeCompact`, `onAfterCompact`), custom Zod tools, and prompt sections; adapts directly to `ToolRegistry` via `toToolInterceptors()` with cooperative `hookTimeoutMs` and fail-closed `onToolCall` enforcement. |
| `SessionStore` & `SessionTree` | Persistence backend → `createWorkspaceHarness` / `CodingAgent` | Separates turn orchestration from storage mechanics: append-only `SessionTree` (`JsonlSessionStore`, `InMemorySessionStore`) for L2/L3/headless L4, and transactional SQLite `SessionRuntimeService` + indexed `SessionToolJournal` + `SessionEventLog` for the desktop host. |

## Core Foundational Decisions

### 1. Zero-SDK Provider Substrate with Cross-Provider Replay (`@mico/ai-providers`)

- **Shared message normalization (`transformMessages`)**: Every adapter passes history through a pure normalization pipeline before protocol serialization—closing orphaned tool calls, stripping incompatible reasoning signatures across providers/models, and sanitizing tool call IDs while keeping call/result pairs synchronized.
- **Prompt caching & complete usage**: `ChatProviderStreamInput` accepts `cacheRetention` (`'none' | 'short' | 'long'`), `sessionId`, and `toolChoice` (`'auto' | 'none'`). Anthropic attaches up to 4 `cache_control` breakpoints with tentative-commit negotiator fallback (stripping `toolChoiceNone` before caching features); OpenAI protocols pass Unicode-clamped `prompt_cache_key` and `x-session-id` affinity. All four adapters report normalized `ProviderUsage` (`inputTokens`, `cachedInputTokens`, `cacheWriteTokens`, `outputTokens`, `reasoningTokens`, `totalTokens`).
- **Resilient parsing & privacy-preserving errors**: Tool call completion applies conservative JSON repair (`repairJsonString`) before falling back to `tool-input-error`. `ProviderError` classifies 20+ upstream context-overflow signatures (excluding rate-limit false positives) without retaining raw upstream error text.
- **First-class faux provider (`createFauxChatProvider`)**: Exercises the real streaming and completion contract with scripted turns or dynamic factories, simulated prefix-cache hits, per-chunk abort checks, and request recording.

### 2. Policy-Free Core Loop (`@mico/agent-core`)

- **Environment-neutral boundary**: `@mico/agent-core` remains free of Node built-ins, filesystem access, and storage dependencies (enforced by `architecture/process-imports`).
- **Hard protocol invariants**: Caller `messages` arrays are never mutated in place; `length`-truncated tool calls are never executed; `maxSteps` bounds runaway loops with `StepLimitError`; parallel batches emit per-tool settlement in real time while replaying `tool-result` parts in assistant submission order.
- **Structured execution facts & typed events**: `ToolExecutionTrace` carries optional `details` (`JsonValue`), `errorKind` (`'validation' | 'denied' | 'blocked' | 'aborted' | 'not_found' | 'execution'`), and monotonic `durationMs`. `onEvent` emits typed `AgentEvent` records alongside AI SDK `UIMessageChunk` compatibility.
- **Stateful Level-1 controller (`createAgentController` + `AgentHistoryPort`)**: Wraps `runModelLoop` with single-flight locking, external `AgentHistoryPort` composition (reused directly by L2/L3 harnesses with zero duplicated queue/steering/abort loop), `prompt()`, `continue()`, `steer()`, `followUp()`, `abort()`, `subscribe()`, `reset()`, and `waitForIdle()`.

### 3. Pluggable Tools, Trust-Safe Prompts & Typed Extensions (`@mico/coding-agent`)

- **Pluggable `Operations` & concurrency safety**: Built-in workspace tools (`createWorkspaceTools` with `ToolProfile`: `'minimal' | 'read-only' | 'standard' | 'full'`) accept pluggable operation backends (`ReadOperations`, `WriteOperations`, `EditOperations`, `BashOperations`, `SearchOperations`) via `WorkspaceOperations`. `withFileMutationQueue` serializes concurrent mutations to the same canonical path.
- **High-fidelity editing & process cleanup**: `Edit` preserves UTF-8 BOM and untouched line endings, performs exact-first matching with conservative fuzzy fallback (`findEditMatches`), and returns a windowed unified diff (`generateWindowedDiff`) in structured `details`. `Bash` spawns Unix commands in detached process groups (`detached: true`) and terminates the full process group on timeout or abort.
- **Trust-safe system prompt & attributed user context**: `buildSystemPrompt` assembles deterministic system sections driven only by active tools—`'minimal'` (`identity`, `tools`, `guidelines`, `< 600` estimated tokens) and `'standard'` (`identity`, `evidence`, `working_method`, `recovery`, `tools`, plus conditional `mcp`, `skills`, and `memory` policy sections and custom sections). Untrusted repository `AGENTS.md` guidance and skill discovery summaries are never injected into the system prompt; `buildAttributedContextMessages` frames them strictly as attributed `role: 'user'` messages.
- **Unified `ToolInterceptors` & Typed Extension API**: Extensions created with `defineExtension` register 9 lifecycle hooks (including `onAfterModelStep` for post-step verification gates), custom Zod tools (`registerTool`), and named prompt sections (`registerPromptSection`), adapting directly to `ToolRegistry` via `ExtensionRunner.toToolInterceptors()` with cooperative `hookTimeoutMs` deadlines. `onToolCall` fails closed: a thrown error or timeout blocks execution rather than bypassing authorization.

### 4. Tree Sessions & Shared Cut-Point Compaction (`@mico/coding-agent`)

- **Append-only `SessionTree`**: Records typed entries (`message`, `compaction`, `branch_summary`, `context_edit`, `label`, `metadata`) linked by `id`/`parentId` with in-place `branch()`, non-destructive `appendContextEdit`, and canonical replay projection (`buildReplayMessages`). Backed by both `InMemorySessionStore` and rollback-safe `JsonlSessionStore`.
- **Safe cut points, shared summarizer & file-ops continuity**: `findSafeCutPoint` never lands on a `tool` result message, keeping call/result pairs intact. Both L3 `createWorkspaceHarness` and L4 `SessionCompactor` (including `CodingAgent`'s `onBeforeCompact`/`onAfterCompact` extension hooks) share `generateCompactionSummary` (`packages/coding-agent/src/context/compaction-summarizer.ts`), while cumulative file operations (`extractFileOperations` / `formatFileOperationsSection` / `parseFileOperationsSection`) emit and carry forward `<read-files>` and `<modified-files>` across successive checkpoints.

## Pi v1.10.0 Concepts vs Mico Desktop Safety Guarantees

| Dimension | Pi v1.10.0 Concept Adapted | How Mico Adapts & Preserves Desktop Safety |
| --- | --- | --- |
| **Provider transport** | Cross-provider message transforms, prompt caching, complete usage, faux provider | Keeps Mico's **zero-SDK HTTP/SSE** adapters (`fetch`) with shared `transformMessages`, tentative-commit Anthropic `cache_control` negotiation, OpenAI `prompt_cache_key`, privacy-preserving `ProviderError` (no raw upstream text stored), and `createFauxChatProvider`. |
| **Tool substrate & prompts** | 4-tool coding default (`read`, `write`, `edit`, `bash`) + lean tool-driven prompt | Adopted as L2 `createMinimalHarness` (`toolProfile: 'minimal'`, `promptPreset: 'minimal'`); L3/L4 keep `read-only`, `standard`, and `full` profiles including `RunToolProgram`, `DelegateResearch`, `ReadToolResult`, skills, memory, and MCP. |
| **Edit & shell reliability** | Fuzzy edit fallback, BOM/CRLF preservation, unified diff output, Unix process-group kill | Adopted in `packages/coding-agent/src/tools/edit-diff.ts`, `packages/coding-agent/src/tools/edit-tool.ts`, and `createLocalBashOperations`, layered with `withFileMutationQueue`, canonical workspace path containment, protected-path guards (`AGENTS.md`, skill roots), and post-approval target revalidation. |
| **Extension hooks** | Tool/context/compaction lifecycle hooks and custom tools | Implemented as typed `ExtensionRunner` with per-hook timeouts and **fail-closed `onToolCall`**; extensions can narrow (`block`, `ask`, `modify`) but never bypass Mico's permission mode, `rememberDenials`, or desktop window-scoped approval dialog. |
| **Tree sessions & cut-point compaction** | Append-only JSONL `SessionTree`, in-place branching, cut-point auto-compaction, `<read-files>` / `<modified-files>` | L3 `createWorkspaceHarness` supports full `SessionTree`, `JsonlSessionStore`, `branch()`, `label()`, and cut-point manual/mid-turn auto-compaction. L4 desktop appends `<read-files>` / `<modified-files>` in `SessionCompactor` while keeping transactional SQLite `SessionEventLog`, write-ahead `ExecutionJournal`, settled-boundary compaction, and unknown-tool recovery blocking. |
| **Diagnostics & traces** | Structured tool `details` and typed lifecycle events | `ToolExecutionTrace` carries `details`, `errorKind`, and `durationMs`; `SessionToolJournal` persists `cacheWriteTokens` and `StoredToolTrace`, and desktop `getSessionDiagnostics` reads `errorKind = 'denied'` (with legacy message fallback) without ever exposing prompt or output bodies. |

## Mini Harness Evolution Roadmap (Phase A → Phase B → Phase C)

![Progressive Mini Harness Evolution Roadmap (Phase A -> B -> C)](diagrams/harness/05-mini-harness-roadmap.svg)

*Three-phase roadmap linking the landed L0–L5 foundation (Phase A) to near-term isolation, UX, telemetry, and delegation milestones (Phase B) and frontier autonomous capabilities (Phase C). See [harness-evaluation.md](harness-evaluation.md#open-capabilities-and-acceptance-criteria) for detailed verification evidence.*

### Phase A (Landed) — Foundation

All six foundation layers (L0–L5) are implemented and continuously gated by `pnpm lint`, `pnpm typecheck`, `pnpm test:lint`, `pnpm test`, `pnpm test:coverage`, `pnpm build`, and `node scripts/lint/architecture.mjs` (see [harness-evaluation.md](harness-evaluation.md) and [testing.md](testing.md#coverage-gate) for current verification criteria):

| Milestone | Delivered Primitives | Verification Scope |
| --- | --- | --- |
| **L0 + L1 Substrate & Core Loop** | Four zero-SDK adapters, `transformMessages`, tentative-commit `request-negotiator`, `repairJsonString`, `createFauxChatProvider`; zero-Node `runModelLoop`, `StepLimitError`, truncated-call guard, real-time per-tool settlement, `AgentEvent`, `createAgentController` | `@mico/ai-providers` and `@mico/agent-core` suites |
| **L2 Minimal Coding Harness** | `createMinimalHarness`, 4-tool `minimal` profile (`Read`/`Write`/`Edit`/`Bash`), `< 600`-token `promptPreset: 'minimal'`, pluggable `WorkspaceOperations`, `withFileMutationQueue`, fuzzy + atomic `additional_edits` + syntax-checked `Edit`, tail-biased ANSI-stripped detached-group `Bash`, post-`modify` `executeBatch` re-partitioning | `@mico/coding-agent` tool and harness suites |
| **L3 Extensible Workspace Harness** | `createWorkspaceHarness`, append-only `SessionTree`, rollback-safe `JsonlSessionStore`, `buildReplayBindings` (stripping pre-checkpoint OpenAI Responses IDs), fail-closed 9-hook `ExtensionRunner`, ambient `AGENTS.md`/skills discovery, `findSafeCutPoint` & multi-round `<read-files>`/`<modified-files>` auto-compaction | `@mico/coding-agent` session, extension, and compaction suites |
| **L4 Desktop Alignment & Diagnostics** | `CodingAgent` option parity (`maxSteps`, `extensions` incl. `onAfterModelStep`/`onBeforeCompact`/`onAfterCompact`, `customTools`, `toolProfile`, `promptPreset`, default `cacheRetention: 'short'` & `collectPerformanceMetrics: true`), desktop `SessionCompactor` file-ops carry-forward, `StoredToolTrace` structured `details`/`errorKind`/`durationMs`, `SessionToolJournal` `cacheWriteTokens`, SQLite lazy-metadata `getSessionDiagnostics` | Application (`src/main/ai`), `@mico/ui`, and Electron E2E suites |
| **L5 Deterministic Test Harness** | `createTestHarness` combining isolated temp directories, seeded files, `createFauxChatProvider` (simulated prompt caching), full `AgentEvent`/`ToolExecutionTrace` capture, and deterministic `cleanup()` | Zero-network behavioral contract suites across L0–L3 |

### Phase B — Near-Term Mini Harness Evolution

Four focused upgrades build directly on Phase A's seams without breaking existing contracts:

| Milestone | Owning Seam | Design Goal | Explicit Acceptance Gate |
| --- | --- | --- | --- |
| **1. True Virtual / Sandboxed `WorkspaceOperations`** | `packages/coding-agent/src/tools/path-policy.ts`, `packages/coding-agent/src/tools/operations.ts`, `packages/coding-agent/src/tools/file-mutation-queue.ts` | Building on the landed opt-in macOS Seatbelt write containment (`sandbox: 'seatbelt'` in `operations.ts`), decouple canonical path resolution in `Read`, `Edit`, `Write`, and `authorizeTool` from host `fs.realpath` so custom `WorkspaceOperations` work cleanly for virtual in-memory filesystems or container sandboxes without requiring real host files. | Full `Read`/`Edit`/`Write`/`authorizeTool` test matrix passes against an in-memory VFS with zero host filesystem access while preserving post-approval `target.revalidate()` TOCTOU invariants identically across virtual and OS sandboxes. |
| **2. Desktop L4 Opt-In Mid-Turn Compaction & Session Tree Branching UI** | `packages/coding-agent/src/session/session-tree.ts`, `packages/coding-agent/src/conversation/turn.ts`, `src/main/ai/conversation/runtime.ts` | Bring L3's cut-point auto-compaction and non-destructive `SessionTree` branching, labels, and branch summaries into Electron SQLite and the Looseleaf desktop UI through pure `@mico/coding-agent/contracts` IPC. | Opt-in UI toggle, interruption/crash-recovery tests during mid-turn summary generation, single-execution mutation verification, preserved original receipts, and intact SQLite unknown-tool recovery gates. |
| **3. Zero-ALS Typed Telemetry Contract (`TelemetryContext`)** *(Landed)* | `packages/agent-core/src/telemetry.ts`, `packages/agent-core/src/model-loop.ts`, `packages/coding-agent/src/harness/minimal-harness.ts` | Explicit callback-scoped spans (`turn`, `model_step`, `tool_execution`), parent-child span links, TTFT/step/tool durations, and content-free `NullableUsageSummary` (`complete \| partial \| missing` keeping unavailable usage strictly `null` vs `0`) usable across L0–L5 with zero `AsyncLocalStorage`. | **Landed & verified**: `@mico/agent-core` stays 100% Node-builtin-free (`architecture/process-imports` passes), privacy tests assert zero prompt/argument/output leakage, spans close cleanly on `StepLimitError`/abort, and L1–L3 pass `collectPerformanceMetrics: true` for OpenAI-compatible usage reporting. |
| **4. Programmable Subagent Primitive** | `packages/coding-agent/src/tools/delegate-research-tool.ts`, `packages/coding-agent/src/harness/minimal-harness.ts`, `packages/coding-agent/src/tools/registry.ts` | Generalize beyond read-only `DelegateResearch` to configurable child harnesses composed directly on `createMinimalHarness` + `withActiveTools()` (custom prompt preset, tool profile, model selection, budget ceiling, streamed child events). | Hard step, tool-call, input-token, serialized-byte, and timeout ceilings verified deterministically via `createTestHarness`, with parent-to-child cancellation propagation and settlement wait. |

### Phase C — Frontier Autonomous Harness Horizon

Frontier capabilities advance only behind measurable baselines, trace-grounded A/B validation, and strict safety gates (incorporating empirical lessons from [Awesome Harness Engineering](https://github.com/ai-boost/awesome-harness-engineering)):

| Milestone | Builds On | Frontier Capability | Explicit Acceptance Gate |
| --- | --- | --- | --- |
| **1. Worktree-Isolated Writable Workers** *(Next)* | Virtual `WorkspaceOperations`, `authorizeTool`, `packages/coding-agent/src/tools/edit-diff.ts` | Per-worker isolated git worktrees pinned to base SHA (`git worktree add --detach`), explicit permission/network scopes with harness & secrets strictly outside the sandbox (read-only config/hooks protection), windowed diff previews, reviewable patch proposals, zero-mutation in-memory ORT conflict probing via `git merge-tree --write-tree`, and ephemeral merged-tree verification before landing edits. | Two concurrent workers editing the same file yield two inspectable patch proposals without modifying the user's uncommitted working tree; `git merge-tree --write-tree` detects textual conflicts without touching the main index; shell/network boundaries stay explicitly bounded; paired A/B evals against a single-agent control prove net lift justifies multi-worker token overhead (`Carpool` discipline). |
| **2. Paired A/B Harness Eval Suite** *(Landed)* | `createTestHarness`, `TelemetryContext`, `FauxChatProvider`, `createFrontierHarnessExtensions` | Live dual-protocol (`anthropic-compatible` & `openai-compatible`) paired AB/BA benchmark runner (`packages/coding-agent/src/eval/`, `pnpm eval`) separated from offline contract tests, featuring counterbalanced AB/BA interleaving, isolated per-trial `sessionId`s, 15 multi-file pre-seeded defect repos (10 core, 3 `long-horizon-cache`, 2 5-turn `compaction-cliff`), mandatory negative-control gates, tamper-proof read-only hidden graders, Change Hygiene & `luckyPass` attribution, Step-2+ marginal PCHR, exact McNemar + paired sign-flip permutation + bootstrap 95% CI + Hodges–Lehmann statistics, and strict `null` vs `0` usage separation. | **Landed & live-verified**: negative controls fail 15/15 on unmodified seed repos; every harness optimization is gated by live paired AB/BA evaluation against `.env` endpoints with zero test tampering and transparent token/latency accounting. See [harness-evaluation.md](harness-evaluation.md#paired-ab-harness-evaluation) for live benchmark tables and rejected approaches. |
| **3. Semantic Memory Consolidation** *(Next)* | `packages/coding-agent/src/memory/schema.ts`, `packages/coding-agent/src/tools/memory-tools.ts`, `SessionTree` | Offline/background cross-session distillation & hybrid lexical (BM25/FTS5 + CJK bigrams) / semantic retrieval with bi-temporal validity tombstones (`valid_from`/`valid_to`), file-hash / commit-SHA staleness flags, strict cross-project scope partitioning, and write-path poisoning gates (provenance + review/approval). Never replaces deterministic `rg`/`glob` for live source code. | Paired A/B benchmark demonstrates paraphrase-recall gain over lexical `SearchMemory` / BM25 baseline without regressing precision, deletion/correction/tombstone freshness, staleness invalidation after refactors, cross-project isolation, or explicit user approval for memory writes and forgets (`arXiv:2609.13889` poisoning defense). |
| **4. Durable Parked Tasks & Goal Schedulers** *(Next)* | `SessionRuntimeService`, `packages/coding-agent/src/tools/task-progress-tool.ts`, `JsonlSessionStore` | Checkpointed park/signal/resume phases across restarts combining the Pi Durable **Effect Sandwich** (`persist intent -> execute -> persist result`), deterministic idempotency keys + local WAL action ledger + post-crash target reconciliation (`arXiv:2611.23353`), aligned context+workspace checkpoints (`AgentRewind`), persisted monotonic safety budgets, and non-restoration of stale session-scoped permissions across `--resume`. | Crash-safe restart identity, zero duplicate side effects under crash+replay fault injection, explicit wall-clock/step/token/resume ceilings surviving restarts, fresh re-authorization across process boundaries, and strict unknown-tool-outcome blocking (never auto-resuming across unsettled side effects). |

> **Harness Expiry Discipline (`HARNESS_CHECKLIST` & `FreeHand arXiv:2612.02442`):** Every harness middleware component carries an explicit removal trigger. Keep structural ACI and safety boundaries permanent (`resolveWorkspacePath`, `authorizeTool`, `ExecutionJournal`, `TelemetryContext`), but periodically re-run paired A/B ablations on newer frontier models and retire scaffolding (such as prompt-level nudges or strict verification gates) whenever a baseline arm matches or beats it at lower cost/latency.

### Diagram Sources & Local Validation

All five SVG diagrams (`docs/diagrams/harness/*.svg` and `*.zh-CN.svg`) and the offline [Interactive Harness Explorer](diagrams/harness-explorer.html) are generated deterministically from the structured specifications in `docs/diagrams/harness/specs/*.json`. Validate or regenerate them locally from the repository root:

```sh
# Check that all 10 bilingual SVGs match specs/*.json (omit --check to regenerate)
node scripts/docs/render-harness-diagrams.mjs --check

# Check that the offline interactive explorer matches specs/*.json (omit --check to regenerate)
node scripts/docs/build-harness-explorer.mjs --check
```
