# Progressive Coding Agent Harness Architecture

[简体中文](harness-architecture.zh-CN.md) · [Execution guide](agent-harness.md) · [Design principles](design.md) · [Evaluation](harness-evaluation.md)

Mico organizes its AI runtime as a **progressive spectrum of minimal-to-complete harnesses** across three workspace packages (`@mico/ai-providers`, `@mico/agent-core`, `@mico/coding-agent`) and the Electron desktop host (`src/main/ai/`). Each layer is a self-contained, testable deep module with a narrow interface that builds directly on the layer beneath it without leaking host concerns downward.

This architecture adapts foundational lessons from [Pi (`@earendil-works/pi-*`)](https://pi.dev) v1.10.0 and frontier harness engineering—minimal tool substrates, cross-provider message normalization, prompt caching, truncated-call guards, pluggable tool operations, append-only session trees, cut-point compaction, typed extension hooks, and deterministic faux-provider testing—while preserving Mico's zero-SDK HTTP providers, fail-closed tool approval policies, and SQLite-backed desktop durability.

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
| **L0** | `createChatProvider`, `createFauxChatProvider` | `@mico/ai-providers` | Normalized streaming, cross-provider replay hygiene (`transformMessages`), prompt caching, complete `ProviderUsage`, tool-call JSON repair, safe error classification | Direct model transport, protocol testing, scripted deterministic backends |
| **L1** | `runModelLoop`, `createAgentController` | `@mico/agent-core` | Multi-step loop, `maxSteps` / `StepLimitError`, truncated-call guard, real-time tool settlement, structured `ToolExecutionTrace` (`details`, `errorKind`, `durationMs`), `AgentEvent`, steering & follow-up queues | Policy-free chat loops, lightweight subagents, non-filesystem tool agents |
| **L2** | `createMinimalHarness` | `@mico/coding-agent` | Lean coding prompt (`promptPreset: 'minimal'`), tool profiles (`minimal` = `Read`/`Write`/`Edit`/`Bash`), pluggable tool `Operations`, `withFileMutationQueue`, fuzzy-fallback `Edit`, process-group `Bash` | Headless coding tasks, benchmarks, focused subagents, rapid prototyping |
| **L3** | `createWorkspaceHarness` | `@mico/coding-agent` | Append-only `SessionTree` (`JsonlSessionStore` / memory), typed `Extension` hooks, `AGENTS.md` guidance, skills, cut-point `compact` & `autoCompaction` with file-ops tracking, `branch`/`label`, optional `ReadToolResult` index | Standalone CLI/SDK coding sessions, custom workflows, extensible agents |
| **L4** | `CodingAgent` + `Conversations` | `@mico/coding-agent` + `src/main/ai` | `SessionStore` durability (`InMemorySessionStore` or transactional SQLite `SessionRuntimeService`), window-scoped approvals, follow-up queue, diagnostics, Electron IPC and shutdown drain | Mico desktop application and custom durable hosts |
| **L5** | `createTestHarness` | `@mico/coding-agent` | Isolated temp workspace + `createFauxChatProvider` + recorded `AgentEvent`s, tool traces, token usage, file helpers, and `cleanup()` | Fast CI-safe behavioral tests and harness regression suites |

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

Each boundary between levels is a narrow, testable seam enforced by package exports and `architecture/process-imports` (see [design.md](design.md#enforce-boundaries-with-mechanisms-not-vigilance)):

| Seam | Producer → Consumer | What Complexity the Deep Module Hides |
| --- | --- | --- |
| `ChatProvider` | `@mico/ai-providers` → `@mico/agent-core` | Four wire protocols (`openai-responses`, `openai-compatible`, `anthropic-compatible`, `ollama`), SSE framing, `transformMessages` replay hygiene, `repairJsonString`, prompt-cache negotiation, normalized `ProviderUsage`, and safe `ProviderError` classification. |
| `ToolExecutionPort` & `ExecutionJournal` | `@mico/coding-agent` / `src/main/ai` → `@mico/agent-core` | Keeps `@mico/agent-core` free of Node built-ins, filesystem access, and storage. `runModelLoop` stays policy-free while hosts enforce approvals and write-ahead journaling before tool execution starts. |
| `WorkspaceOperations` | Host / test harness → built-in tools (`Read`, `Write`, `Edit`, `Bash`, `Glob`, `Grep`) | Isolates filesystem and shell I/O from tool contracts (`withFileMutationQueue`, BOM/CRLF + fuzzy matching + windowed diff in `edit-diff.ts`, head-tail truncation in `truncate.ts`, path containment and post-approval revalidation). |
| `Extension` / `ExtensionRunner` | Extensions → L2/L3/L4 runtimes | Typed lifecycle hooks (`onBeforeTurn`, `onAfterTurn`, `onBeforeModelStep`, `onTransformContext`, `onToolCall`, `onToolResult`, `onBeforeCompact`, `onAfterCompact`), custom Zod tools, and prompt sections, with per-hook timeouts and fail-closed `onToolCall` enforcement. |
| `SessionStore` & `SessionTree` | Persistence backend → `createWorkspaceHarness` / `CodingAgent` | Separates turn orchestration from storage mechanics: append-only `SessionTree` (`JsonlSessionStore`, `InMemorySessionStore`) for L2/L3/headless L4, and transactional SQLite `SessionRuntimeService` + `SessionToolJournal` for the desktop host. |

## Core Foundational Decisions

### 1. Zero-SDK Provider Substrate with Cross-Provider Replay (`@mico/ai-providers`)

- **Shared message normalization (`transformMessages`)**: Every adapter passes history through a pure normalization pipeline before protocol serialization. It closes orphaned tool calls (from crashes or aborts) with synthetic error tool results, strips incompatible reasoning signatures across providers/models, and sanitizes tool call IDs for protocol constraints while keeping call/result pairs synchronized.
- **Prompt caching & complete usage**: `ChatProviderStreamInput` accepts `cacheRetention` (`'none' | 'short' | 'long'`) and `sessionId`. Anthropic attaches `cache_control` breakpoints across system blocks, tool declarations, and conversation tails (with negotiator fallback if an endpoint rejects them); OpenAI protocols pass Unicode-clamped `prompt_cache_key`. All four adapters report normalized `ProviderUsage` (`inputTokens`, `cachedInputTokens`, `cacheWriteTokens`, `outputTokens`, `reasoningTokens`, `totalTokens`).
- **Resilient parsing & privacy-preserving errors**: Tool call completion applies conservative JSON repair (`repairJsonString`) for common unescaped control characters before falling back to `tool-input-error`. `ProviderError` classifies 20+ upstream context-overflow signatures (while excluding rate-limit false positives) without ever retaining raw upstream error text.
- **First-class faux provider (`createFauxChatProvider`)**: Exercises the real streaming and completion contract with scripted turns or dynamic factories, simulated prefix-cache hits, per-chunk abort checks, and request recording.

### 2. Policy-Free Core Loop (`@mico/agent-core`)

- **Environment-neutral boundary**: `@mico/agent-core` remains free of Node built-ins, filesystem access, and storage dependencies (enforced by `architecture/process-imports`).
- **Hard protocol invariants**:
  - Caller `messages` arrays are never mutated in place.
  - Tool calls emitted in a `length`-truncated model response are never executed; they settle with retryable truncation error results.
  - `maxSteps` bounds runaway agent loops with a typed `StepLimitError`.
  - Parallel tool batches emit `tool-output-available` / `tool-output-error` as each tool settles, while recording and replaying `tool-result` parts in assistant submission order.
- **Structured execution facts & typed events**: `ToolExecutionTrace` carries optional `details` (`JsonValue`), `errorKind` (`'validation' | 'denied' | 'blocked' | 'aborted' | 'not_found' | 'execution'`), and monotonic `durationMs`. `onEvent` emits typed `AgentEvent` records alongside AI SDK `UIMessageChunk` compatibility.
- **Stateful Level-1 controller (`createAgentController`)**: Wraps `runModelLoop` with single-flight locking, `prompt()`, `continue()`, `steer()`, `followUp()`, `abort()`, `subscribe()`, `reset()`, and `waitForIdle()`.

### 3. Pluggable Tools, Lean Prompts & Typed Extensions (`@mico/coding-agent`)

- **Pluggable `Operations` & concurrency safety**: Built-in workspace tools (`Read`, `Write`, `Edit`, `Bash`, `Glob`, `Grep`) accept pluggable operation backends (`ReadOperations`, `WriteOperations`, `EditOperations`, `BashOperations`, `SearchOperations`) via `WorkspaceOperations` for virtualized or sandboxed testing. `withFileMutationQueue` serializes concurrent mutations to the same canonical path.
- **High-fidelity editing & process cleanup**: `Edit` preserves UTF-8 BOM and untouched line endings, performs exact-first matching with a conservative fuzzy fallback (`findEditMatches`), and returns a windowed unified diff (`generateWindowedDiff`) in structured `details`. `Bash` spawns Unix commands in detached process groups (`detached: true`) and terminates the full process group on timeout or abort.
- **Section-based dynamic system prompt**: `buildSystemPrompt` assembles deterministic sections (`identity`, `tools`, `guidelines`, `project_context`, `skills`, `memory`, `mcp`, plus custom sections) driven only by active tools. Two presets are provided: `'minimal'` (`< 600` estimated tokens for L2 harnesses) and `'standard'` (full desktop policy).
- **Typed Extension API**: Extensions created with `defineExtension` register lifecycle hooks (`onBeforeTurn`, `onAfterTurn`, `onBeforeModelStep`, `onTransformContext`, `onToolCall`, `onToolResult`, `onBeforeCompact`, `onAfterCompact`), custom Zod tools (`registerTool`), and named prompt sections (`registerPromptSection`). `onToolCall` fails closed: a thrown error or timeout blocks execution rather than bypassing authorization.

### 4. Tree Sessions & Cut-Point Compaction (`@mico/coding-agent`)

- **Append-only `SessionTree`**: Records typed entries (`message`, `compaction`, `branch_summary`, `context_edit`, `label`, `metadata`) linked by `id`/`parentId`. Supports in-place branching (`branch`), non-destructive entry replacement/omission (`appendContextEdit`), and canonical replay projection (`buildReplayMessages`). Backed by both `InMemorySessionStore` and file-persisted `JsonlSessionStore`.
- **Safe cut points & file-ops continuity**: Compaction cut points (`findSafeCutPoint`) never land on a `tool` result message, keeping call/result pairs intact. Cumulative file operations (`extractFileOperations` / `formatFileOperationsSection`) emit `<read-files>` and `<modified-files>` sections and carry them forward across successive checkpoints.

## Pi v1.10.0 Concepts vs Mico Desktop Safety Guarantees

| Dimension | Pi v1.10.0 Concept Adapted | How Mico Adapts & Preserves Desktop Safety |
| --- | --- | --- |
| **Provider transport** | Cross-provider message transforms, prompt caching, complete usage, faux provider | Keeps Mico's **zero-SDK HTTP/SSE** adapters (`fetch`) with shared `transformMessages`, Anthropic `cache_control` fallback negotiation, OpenAI `prompt_cache_key`, privacy-preserving `ProviderError` (no raw upstream text stored), and `createFauxChatProvider`. |
| **Tool substrate & prompts** | 4-tool coding default (`read`, `write`, `edit`, `bash`) + lean tool-driven prompt | Adopted as L2 `createMinimalHarness` (`toolProfile: 'minimal'`, `promptPreset: 'minimal'`); L3/L4 keep `read-only`, `standard`, and `full` profiles including `RunToolProgram`, `DelegateResearch`, `ReadToolResult`, skills, memory, and MCP. |
| **Edit & shell reliability** | Fuzzy edit fallback, BOM/CRLF preservation, unified diff output, Unix process-group kill | Adopted in `edit-diff.ts`, `edit-tool.ts`, and `createLocalBashOperations`, layered with `withFileMutationQueue`, canonical workspace path containment, protected-path guards (`AGENTS.md`, skill roots), and post-approval target revalidation. |
| **Extension hooks** | Tool/context/compaction lifecycle hooks and custom tools | Implemented as typed `ExtensionRunner` with per-hook timeouts and **fail-closed `onToolCall`**; extensions can narrow (`block`, `ask`, `modify`) but never bypass Mico's permission mode, `rememberDenials`, or desktop window-scoped approval dialog. |
| **Tree sessions & cut-point compaction** | Append-only JSONL `SessionTree`, in-place branching, cut-point auto-compaction, `<read-files>` / `<modified-files>` | L3 `createWorkspaceHarness` supports full `SessionTree`, `JsonlSessionStore`, `branch()`, `label()`, and cut-point manual/mid-turn auto-compaction. L4 desktop appends `<read-files>` / `<modified-files>` in `SessionCompactor` while keeping transactional SQLite `SessionEventLog`, write-ahead `ExecutionJournal`, settled-boundary compaction, and unknown-tool recovery blocking. |
| **Diagnostics & traces** | Structured tool `details` and typed lifecycle events | `ToolExecutionTrace` carries `details`, `errorKind`, and `durationMs`; `SessionToolJournal` persists `cacheWriteTokens` and `StoredToolTrace`, and desktop `getSessionDiagnostics` reads `errorKind = 'denied'` (with legacy message fallback) without ever exposing prompt or output bodies. |

## Implementation Status & Verification

- **Wave 1 (Design & Blueprint)**: Complete — progressive architecture blueprint initialized (`docs/harness-architecture.md` & `.zh-CN.md`).
- **Wave 2 (`@mico/ai-providers`)**: Complete — `transformMessages`, four-adapter replay/usage/caching upgrades, tentative-commit `request-negotiator`, `repairJsonString`, expanded `ProviderError` overflow classification, `discoverModels` abort/transport hardening, and `createFauxChatProvider` landed (17 test files, 239 tests, 98.30% line / 88.41% branch coverage).
- **Wave 3 (`@mico/agent-core`)**: Complete — `StepLimitError` / `maxSteps`, immutable history, truncated-call guard, real-time per-tool settlement streaming (with full journal/trace fallback), `ToolErrorKind` / structured `ToolExecutionTrace`, typed `AgentEvent` + `AggregatedUsage`, `prepareNextStep` (with `toolsAllowed` & steering visibility) / `onAfterStep` hooks, and Level-1 `createAgentController` landed (4 test files, 65 tests, 97.33% line / 92.48% branch coverage).
- **Wave 4 (`@mico/coding-agent` substrate)**: Complete — pluggable tool `Operations`, `withFileMutationQueue`, `truncate`, `edit-diff` (BOM/CRLF + fuzzy fallback + windowed diff), process-group `Bash`, structured `details`/`errorKind`/`durationMs`, `ToolRegistry` post-`beforeToolCall` concurrency re-partitioning, `ToolProfile` / `createToolSet`, typed `ExtensionRunner`, section-based `buildSystemPrompt` (`minimal` < 600 tokens & `standard`), append-only `SessionTree` (`buildReplayBindings` stripping pre-checkpoint OpenAI Responses IDs, `InMemorySessionStore`, `JsonlSessionStore`), and `cut-point.ts` landed.
- **Wave 5 (Mini Harnesses L2/L3/L5 & Desktop L4 alignment)**: Complete — `createMinimalHarness` (L2), `createWorkspaceHarness` (L3), `createTestHarness` (L5), `CodingAgent` option alignment (`maxSteps`, `extensions`, `customTools`, `toolProfile`, `promptPreset`, `cacheRetention`), L4 multi-compaction `<read-files>` / `<modified-files>` continuity, `StoredToolTrace` structured `details`/`errorKind`/`durationMs`, `SessionToolJournal` `cacheWriteTokens` persistence, and `getSessionDiagnostics` structured `errorKind = 'denied'` detection landed.
- **Wave 6 (Progressive documentation, independent audit & full verification)**: Complete — bilingual architecture, package READMEs, design, execution, evaluation, and root documentation synchronized (320 local links and 20 strict-TypeScript doc snippets verified); all Critical/High review findings remediated; full workspace verification green (`pnpm lint`, `pnpm typecheck`, `pnpm test:lint` with 0 warnings/errors across 617 files, `pnpm test`, `pnpm build`, and all five `pnpm test:coverage` gates):
  - Application (`vitest run --coverage`): 112 files / 1,407 tests — **87.29% Stmts | 80.02% Branch | 87.80% Funcs | 89.78% Lines**
  - `@mico/coding-agent`: 46 files / 418 tests — **87.37% Stmts | 77.76% Branch | 91.16% Funcs | 89.79% Lines** (up from 63.64% lines / 57.14% branch)
  - `@mico/agent-core`: 4 files / 65 tests — **96.52% Stmts | 92.48% Branch | 94.80% Funcs | 97.33% Lines**
  - `@mico/ai-providers`: 17 files / 239 tests — **96.20% Stmts | 88.41% Branch | 94.97% Funcs | 98.30% Lines**
  - `@mico/ui`: 30 files / 148 tests — **96.28% Stmts | 90.73% Branch | 89.92% Funcs | 96.72% Lines**
