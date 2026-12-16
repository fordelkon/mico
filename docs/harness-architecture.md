# Progressive Coding Agent Harness Architecture

[简体中文](harness-architecture.zh-CN.md) · [Execution guide](agent-harness.md) · [Design principles](design.md) · [Evaluation](harness-evaluation.md)

Mico organizes its AI runtime as a **progressive spectrum of minimal-to-complete harnesses** across three workspace packages (`@mico/ai-providers`, `@mico/agent-core`, `@mico/coding-agent`) and the Electron desktop host (`src/main/ai/`). Each layer is a self-contained, testable module with a narrow interface that builds directly on the layer beneath it without leaking host concerns downward.

This architecture adapts foundational lessons from [Pi (`@earendil-works/pi-*`)](https://pi.dev) and frontier harness engineering—minimal tool substrates, cross-provider message normalization, prompt caching, truncated-call guards, pluggable tool operations, append-only session trees, cut-point compaction, typed extension hooks, and deterministic faux-provider testing—while preserving Mico's zero-SDK HTTP providers, fail-closed tool approval policies, and SQLite-backed desktop durability.

## Layered Harness Spectrum

```mermaid
flowchart TB
  L0["Level 0: Provider Substrate (@mico/ai-providers)<br/>Zero-SDK HTTP/SSE adapters, cross-provider replay,<br/>prompt caching, usage accounting, faux provider"]
  L1["Level 1: Core Loop Mini Harness (@mico/agent-core)<br/>runModelLoop, AgentController, typed AgentEvents,<br/>step limits, retry, loop guard, steering & follow-ups"]
  L2["Level 2: Minimal Coding Harness (@mico/coding-agent)<br/>createMinimalHarness: 4-tool substrate, lean prompt,<br/>in-memory session, pluggable operations, zero disk discovery"]
  L3["Level 3: Extensible Workspace Harness (@mico/coding-agent)<br/>createWorkspaceHarness: SessionTree (memory/JSONL),<br/>extensions, skills, guidance, cut-point compaction, observations"]
  L4["Level 4: Durable Desktop Host (CodingAgent + src/main/ai)<br/>SQLite event journal, window-scoped approvals,<br/>IPC transport, crash recovery, graceful drain"]
  L5["Level 5: Deterministic Eval Harness (@mico/coding-agent)<br/>createTestHarness: isolated temp workspace + faux provider,<br/>event/usage capture, zero-network verification"]

  L0 --> L1
  L1 --> L2
  L2 --> L3
  L3 --> L4
  L0 -.-> L5
  L3 -.-> L5
```

| Level | Entry Point | Owning Package | What It Adds | Primary Use Cases |
| --- | --- | --- | --- | --- |
| **L0** | `createChatProvider`, `createFauxChatProvider` | `@mico/ai-providers` | Normalized streaming, cross-provider replay hygiene, prompt caching, complete `ProviderUsage`, tool-call JSON repair, safe error classification | Direct model transport, protocol testing, scripted deterministic backends |
| **L1** | `runModelLoop`, `createAgentController` | `@mico/agent-core` | Multi-step loop, `maxSteps`, truncated-call guard, real-time tool settlement, structured `ToolExecution` (`details`, `errorKind`), `AgentEvent`, steering & follow-up queues | Policy-free chat loops, lightweight subagents, non-filesystem tool agents |
| **L2** | `createMinimalHarness` | `@mico/coding-agent` | Lean coding prompt, tool profiles (`minimal` = `Read`/`Write`/`Edit`/`Bash`), pluggable tool operations, file mutation serialization, fuzzy-fallback `Edit`, process-group `Bash` | Headless coding tasks, benchmarks, focused subagents, rapid prototyping |
| **L3** | `createWorkspaceHarness` | `@mico/coding-agent` | Append-only `SessionTree` (`InMemorySessionStore` / `JsonlSessionStore`), typed `Extension` hooks, `AGENTS.md` guidance, skills, cut-point compaction with file-ops tracking, `ReadToolResult` index | Standalone CLI/SDK coding sessions, custom workflows, extensible agents |
| **L4** | `CodingAgent` + `Conversations` | `@mico/coding-agent` + `src/main/ai` | Transactional SQLite journal, multi-window approvals, follow-up queue, diagnostics, Electron IPC and shutdown drain | Mico desktop application |
| **L5** | `createTestHarness` | `@mico/coding-agent` | Isolated temp workspace + `createFauxChatProvider` + recorded events, tool traces, token usage, and cleanup | Fast CI-safe behavioral tests and harness regression suites |

## Core Foundational Decisions

### 1. Zero-SDK Provider Substrate with Cross-Provider Replay (`@mico/ai-providers`)

- **Shared message normalization (`transformMessages`)**: Every adapter passes history through a pure normalization pipeline before protocol serialization. It closes orphaned tool calls (from crashes or aborts) with synthetic error tool results, strips incompatible reasoning signatures across providers/models, and sanitizes tool call IDs for protocol constraints while keeping call/result pairs synchronized.
- **Prompt caching & complete usage**: `ChatProviderStreamInput` accepts `cacheRetention` (`'none' | 'short' | 'long'`) and `sessionId`. Anthropic attaches `cache_control` breakpoints across system blocks, tool declarations, and conversation tails (with negotiator fallback if an endpoint rejects them); OpenAI protocols pass Unicode-clamped `prompt_cache_key`. All four adapters report normalized `ProviderUsage` (`inputTokens`, `cachedInputTokens`, `cacheWriteTokens`, `outputTokens`, `reasoningTokens`, `totalTokens`).
- **Resilient parsing & privacy-preserving errors**: Tool call completion applies conservative JSON repair for common unescaped control characters before falling back to `tool-input-error`. `ProviderError` classifies 20+ upstream context-overflow signatures (while excluding rate-limit false positives) without ever retaining raw upstream error text.
- **First-class faux provider (`createFauxChatProvider`)**: Exercises the real streaming and completion contract with scripted turns or dynamic factories, simulated prefix-cache hits, per-chunk abort checks, and request recording.

### 2. Policy-Free Core Loop (`@mico/agent-core`)

- **Environment-neutral boundary**: `@mico/agent-core` remains free of Node built-ins, filesystem access, and storage dependencies (enforced by `architecture/process-imports`).
- **Hard protocol invariants**:
  - Caller `messages` arrays are never mutated in place.
  - Tool calls emitted in a `length`-truncated model response are never executed; they settle with retryable truncation error results.
  - `maxSteps` bounds runaway agent loops with a typed `StepLimitError`.
  - Parallel tool batches emit `tool-output-available` / `tool-output-error` as each tool settles, while recording and replaying `tool-result` parts in assistant submission order.
- **Structured execution facts & typed events**: `ToolExecutionTrace` carries optional `details` (`JsonValue`), `errorKind` (`'validation' | 'denied' | 'blocked' | 'aborted' | 'not_found' | 'execution'`), and monotonic `durationMs`. `onEvent` emits typed `AgentEvent` records alongside AI SDK `UIMessageChunk` compatibility.
- **Stateful Level-1 controller (`createAgentController`)**: Wraps `runModelLoop` with single-flight locking, `prompt()`, `steer()`, `followUp()`, `abort()`, `subscribe()`, and `waitForIdle()`.

### 3. Pluggable Tools, Lean Prompts & Typed Extensions (`@mico/coding-agent`)

- **Pluggable `Operations` & concurrency safety**: Built-in workspace tools (`Read`, `Write`, `Edit`, `Bash`, `Glob`, `Grep`) accept pluggable operation backends (`ReadOperations`, `WriteOperations`, `EditOperations`, `BashOperations`, `SearchOperations`) for virtualized or sandboxed testing. `withFileMutationQueue` serializes concurrent mutations to the same canonical path.
- **High-fidelity editing & process cleanup**: `Edit` preserves UTF-8 BOM and untouched line endings, performs exact-first matching with a conservative fuzzy fallback, and returns a windowed unified diff in structured `details`. `Bash` spawns Unix commands in detached process groups (`detached: true`) and terminates the full process group on timeout or abort.
- **Section-based dynamic system prompt**: `buildSystemPrompt` assembles deterministic sections (`identity`, `tools`, `guidelines`, `project_context`, `skills`, `memory`, `mcp`, plus custom sections) driven only by active tools. Two presets are provided: `'minimal'` (ultra-lean for L2 harnesses) and `'standard'` (full desktop policy).
- **Typed Extension API**: Extensions register lifecycle hooks (`beforeTurn`, `afterTurn`, `beforeModelStep`, `transformContext`, `tool_call`, `tool_result`, `beforeCompact`, `afterCompact`), custom Zod tools, and named prompt sections. `tool_call` fails closed: a thrown error blocks execution rather than bypassing authorization.

### 4. Tree Sessions & Cut-Point Compaction (`@mico/coding-agent`)

- **Append-only `SessionTree`**: Records typed entries (`message`, `compaction`, `branch_summary`, `context_edit`, `label`) linked by `id`/`parentId`. Supports in-place branching, non-destructive entry omission, and canonical replay projection. Backed by both `InMemorySessionStore` and file-persisted `JsonlSessionStore`.
- **Safe cut points & file-ops continuity**: Compaction cut points never land on a `tool` result message, keeping call/result pairs intact. Cumulative file operations (`read`, `written`, `edited`) are extracted across turns and carried forward across successive checkpoints.

## Implementation Status & Verification

> [!NOTE]
> This architecture document is authored progressively alongside the refactor on branch `refactor/harness-foundation`. Concrete API examples and verified test metrics are updated at the end of each implementation wave.

- **Wave 1 (Design & Blueprint)**: Progressive architecture documentation initialized.
- **Wave 2 (`@mico/ai-providers`)**: Complete — `transformMessages`, adapter replay/usage/caching upgrades, `repairJsonString`, expanded `ProviderError` overflow classification, `discoverModels` abort/transport hardening, and `createFauxChatProvider` landed (17 test files, 231 tests, 98.59% line coverage).
- **Wave 3 (`@mico/agent-core`)**: Complete — `StepLimitError` / `maxSteps`, immutable history, truncated-call guard, real-time per-tool settlement streaming, `ToolErrorKind` / structured `ToolExecutionTrace`, typed `AgentEvent` + `AggregatedUsage`, `prepareNextStep` / `onAfterStep` hooks, and Level-1 `createAgentController` landed (4 test files, 60 tests, 97.32% line coverage).
- **Wave 4 (`@mico/coding-agent` substrate)**: Complete — pluggable tool `Operations`, `withFileMutationQueue`, `truncate`, `edit-diff` (BOM/CRLF + fuzzy fallback + windowed diff), process-group `Bash`, structured `details`/`errorKind`/`durationMs`, `ToolProfile` / `createToolSet`, typed `ExtensionRunner`, section-based `buildSystemPrompt` (`minimal` < 600 tokens & `standard`), append-only `SessionTree` (`InMemorySessionStore` / `JsonlSessionStore`), and `cut-point.ts` landed.
- **Wave 5 (Mini Harnesses L2/L3/L5 & Desktop L4 integration)**: Pending.
- **Wave 6 (Documentation completion & full verification)**: Pending.
