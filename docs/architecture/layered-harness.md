# Progressive Coding Agent Harness Architecture

[简体中文](layered-harness.zh-CN.md) · [Architecture hub](README.md) · [Interactive explorer](../diagrams/harness-explorer.html) · [Session runtime](session-runtime.md) · [Design principles](../design.md) · [Evaluation](evaluation-and-verification.md) · [Host integration](../../packages/coding-agent/README.md)

Mico runs coding tasks through two entry points. Both share the same model loop and tool registry. The host decides how to preserve history, approve actions, and recover after an interruption.

[Find the code](#where-to-change-behavior) · [Deep principles](#deep-principle-walkthroughs) · [Skills, memory and MCP](#skills-memory-and-mcp) · [Examples](#progressive-code-walkthroughs) · [Architecture decisions](../adr/README.md)

| Entry point | How a turn runs | What survives |
| --- | --- | --- |
| **Headless** | `createMinimalHarness` or `createWorkspaceHarness` → `AgentController` → `runModelLoop` | A `SessionTree` in memory. The workspace harness can also write JSONL, branch history, and take shadow-git workspace snapshots. |
| **Desktop** | Renderer → preload → main IPC → `SessionHost` → `CodingAgent` → `runModelLoop` | Four SQLite databases (`sessions.db`, `memory.db`, `catalog.db`, `providers.db`) with MVCC watermarks, CAS artifact blobs, session leases, bi-temporal memory, and FTS5 catalogs. Each new turn pins a checkpoint; retries reuse that pin. |

**Approval defaults differ.** The headless harnesses default to `auto-approve` for operations that reach their approval handler. Configure a callback or `deny-all` when embedding Mico. Desktop routes approval to the owning window. In either path, tool policy and interceptors can block a call before approval.

Follow a desktop turn through [admission and recovery](#execution-pipeline--security-gates), [context assembly](#cross-provider-replay-budgeting--prompt-caching), and [compaction](#append-only-session-tree--cut-point-compaction). For subsystem specifications, read [Session runtime](session-runtime.md), [Storage & durability](storage-and-durability.md), [Context & memory](context-and-memory.md), [Tools, skills & MCP](tools-skills-mcp.md), [Desktop host](desktop-host.md), and [Provider protocols](provider-protocols.md). For a visual trace, open the [desktop map](../diagrams/mico-architecture.html), [turn workflow](../diagrams/mico-runtime-workflow.html), or [coding agent map](../diagrams/mico-coding-agent.html).

![Headless and desktop execution share the model loop](../diagrams/mico-coding-agent.svg)

## Where to change behavior

The renderer displays events and sends typed requests. Main owns credentials, native resources, and four SQLite databases. Inside the agent, `@mico/coding-agent` builds the request and applies workspace policy, `@mico/agent-core` orders steps, and `@mico/ai-providers` translates requests and streams for the selected protocol.

| Change | Entry point | Responsibility |
| --- | --- | --- |
| Desktop IPC | [Chat](../../src/renderer/hooks/chat/use-chat-sessions.ts) → [preload](../../src/preload/desktop-api.ts) → [main](../../src/main/ipc/register.ts) | The [manifest](../../src/shared/IpcChannel.ts) names channels. Main validates senders and [checks request and response shapes](../../src/main/ipc/define-channel.ts). See [Desktop host](desktop-host.md). |
| Durable 4-DB SQLite storage | [Sessions](../../src/main/data/sessions/database.ts), [memory](../../src/main/data/memory/database.ts), [catalog](../../src/main/data/catalog/catalog-store.ts), [providers](../../src/main/data/providers/database.ts), [CAS blobs](../../src/main/data/cas-blob-store.ts), [MVCC & leases](../../src/main/data/mvcc.ts) | Own `sessions.db`, `memory.db`, `catalog.db`, and `providers.db`, content-addressed observation storage, strictly monotonic MVCC watermarks, and TTL-bounded session leases. See [Storage & durability](storage-and-durability.md). |
| Model selection | [Models](../../src/main/ai/models/models.ts) and [provider library](../../src/main/ai/models/provider-library.ts) | Match enabled entries to providers. The [instance cache](../../src/main/ai/models/provider-cache.ts) includes credentials; the retry profile digest excludes the API key. |
| Headless setup | [Minimal](../../packages/coding-agent/src/harness/minimal.ts), [workspace](../../packages/coding-agent/src/harness/workspace.ts), [test](../../packages/coding-agent/src/harness/test.ts) | The [controller](../../packages/coding-agent/src/harness/controller.ts) connects history, extensions, and [active tools](../../packages/coding-agent/src/harness/active-tools.ts). |
| Turn preparation & lifecycle | [Admission](../../packages/coding-agent/src/runtime/turn/admission.ts), [turn context](../../packages/coding-agent/src/runtime/turn/context.ts), [executor](../../packages/coding-agent/src/runtime/turn/executor.ts), [settlement](../../packages/coding-agent/src/runtime/turn/settlement.ts) | Capture workspace sources, skills, MCP, and memory; estimate required input before `beginTurn`; enforce turn-level settlement and cancellation. See [Session runtime](session-runtime.md). |
| Model steps | [Loop](../../packages/agent-core/src/loop/model-loop.ts) and [stream collection](../../packages/agent-core/src/loop/assistant-stream.ts) | Collect one assistant response, then [dispatch tools](../../packages/agent-core/src/loop/tool-batch.ts) or finish. |
| Model protocols | [Factory](../../packages/ai-providers/src/create-provider.ts), [registry](../../packages/ai-providers/src/provider-registry.ts), and [transport](../../packages/ai-providers/src/transport/) | Normalize history once, select a wire adapter, and handle HTTP negotiation and stream completion. See [Provider protocols](provider-protocols.md). |
| Tool access, skills & MCP | [Desktop policy](../../src/main/ai/session/agent-policy.ts), [authorization](../../packages/coding-agent/src/tools/permissions.ts), [skill lint](../../packages/coding-agent/src/skills/lint.ts), [skill trust](../../packages/coding-agent/src/skills/trust.ts), [MCP tools](../../packages/coding-agent/src/tools/mcp-tools.ts), [MCP pool](../../src/main/ai/mcp/servers.ts) | Apply permissions, hooks, Lethal Trifecta checks, 6-rule skill linting, 4-grade trust grading, warm-TTL/TOCTOU MCP revalidation, and outbound Presenter redaction. See [Tools, skills & MCP](tools-skills-mcp.md). |
| Hybrid search & outlines | [Hybrid BM25](../../packages/coding-agent/src/search/hybrid-bm25.ts) and [symbol outline](../../packages/coding-agent/src/workspace/symbol-outline.ts) | Zero-dependency multilingual BM25 ranking with negative-trigger penalties and 29-extension code/config/document JumpTable outlines. |
| Context pressure, folding & PlanFence v2 | [Request projection](../../packages/coding-agent/src/context/provider-input.ts), [log crusher](../../packages/coding-agent/src/context/log-crusher.ts), [FoldContext](../../packages/coding-agent/src/tools/fold-context-tool.ts), [PlanFence v2](../../packages/coding-agent/src/tools/task-progress-tool.ts), [summarizer](../../packages/coding-agent/src/context/compaction/summarizer.ts) | Crush bulky diffs/logs verbatim, fold completed spans onto working views, verify file/symbol/git-HEAD/memory-revision drift, and generate checkpoints. See [Context & memory](context-and-memory.md). |
| Evaluation & formal verification | [Scenarios](../../packages/coding-agent/src/eval/scenarios/index.ts), [grader](../../packages/coding-agent/src/eval/grader.ts), [context probes](../../scripts/eval/context-offline.mjs), [TLA+ runner](../../scripts/formal/verify-tla.mjs) | Check workspace outcomes, offline/live context delivery, and 12 TLA+ formal models. See [Evaluation & verification](evaluation-and-verification.md). |

## Layered Harness Spectrum

Levels describe capabilities. L2 and L3 share a controller. L4 calls the loop directly and supplies a durable SQLite journal. L5 wraps L3 to test it. No desktop request needs to construct all six layers.

![L0–L5 Progressive Harness Spectrum & Enforced Package Seams](../diagrams/harness/01-architecture-spectrum.svg)

### Harness Level Selection Decision Matrix

| Level | Use when you need | Defaults and limits |
| --- | --- | --- |
| L0 · `createChatProvider` | Protocol streaming or model discovery | Caller supplies history and tools. The adapter has no execution policy. |
| L1 · `runModelLoop` / `createAgentController` | Step ordering, cancellation, or queued input | The controller adds history, steering, and follow-ups. The host supplies execution. |
| L2 · `createMinimalHarness` | A focused coding script | With a workspace, the default profile registers `Read`, `Write`, `Edit`, and `Bash`. Supply guidance explicitly. |
| L3 · `createWorkspaceHarness` | Discovery, branching, snapshots, or compaction | Defaults to the minimal profile. Select `full` to enable built-in skill tools with discovered skills. JSONL and automatic compaction are opt-in. |
| L4 · `CodingAgent` | Concurrent sessions with host-owned storage, leases, and approvals | Desktop supplies the 4-DB SQLite stack (`sessions.db` MVCC journal + CAS blobs + leases, `memory.db` bi-temporal MVCC/FTS5, `catalog.db` MVCC/FTS5, `providers.db`), window-scoped approvals, and project policy. Custom hosts can use `InMemorySessionStore` for ephemeral runs. |
| L5 · `createTestHarness` | Repeatable tool, cache, and replay tests | Scripted provider, temporary directory, and recorded events. Ambient discovery defaults to off. File tools still use real disk unless replaced. |

## Deep Principle Walkthroughs

The sections below summarize cross-layer architectural principles. Detailed state machines, byte/token budgets, schemas, and recovery tables live in their owning subsystem docs.

### Execution Pipeline & Security Gates

![Admission, tool authorization and settlement](../diagrams/harness/02-execution-workflow.svg)

1. **Admit the request.** The renderer subscribes before invoking `startTurn`. Main verifies the sender. For a fresh request, [admission](../../packages/coding-agent/src/runtime/turn/admission.ts) previews history, resolves the model, and captures required context before `beginTurn`. Retries reuse the original execution profile and pinned checkpoint.
2. **Run one step.** Text streams immediately. The desktop journal records the accepted assistant step before dispatch. Calls truncated by an output limit receive error results without running. Model retries reuse the prepared input; steering enters the next admitted step after pending tools settle.
3. **Review calls.** The [scheduler](../../packages/coding-agent/src/tools/execution/batch.ts) groups adjacent concurrency-safe calls. [Interceptors](../../packages/coding-agent/src/tools/execution/interceptors.ts) fail closed and can ask, block, or rewrite (a rewrite triggers another safety check). The [registry](../../packages/coding-agent/src/tools/registry.ts) validates and authorizes the resolved input.
4. **Execute and record.** The desktop [tool journal](../../src/main/ai/session/journal/tool-journal.ts) persists starts before execution and settlements before publishing complete results. [Replay](../../packages/coding-agent/src/session/tool-replay.ts) restores submission order. A started call without a settled outcome blocks automatic retry of that turn.
5. **Finish or cancel.** [Settlement](../../packages/coding-agent/src/runtime/turn/settlement.ts) persists completion before reporting success. Cancellation can notify the UI immediately while tools and storage drain. On restart, main marks interrupted runs for recovery.

**Approval and Lethal Trifecta governance.** [Permission policy](../../packages/coding-agent/src/tools/permission-policy.ts) gates writes, protected paths, sensitive reads, persistent memory writes, and external MCP calls; desktop [ToolApprovals](../../src/main/ai/session/approvals.ts) binds every prompt to its owning window and [revalidates canonical paths](../../packages/coding-agent/src/tools/path-policy.ts) after approval. [Session turn state](../../packages/coding-agent/src/runtime/session-runtime.ts) also tracks the Lethal Trifecta legs (`privateDataRead` + `untrustedExternalIngested`): if both legs are set, requesting a non-read-only `openWorldHint` MCP tool triggers an explicit confirmation warning in [turn context](../../packages/coding-agent/src/runtime/turn/context.ts). For full execution, approval, and recovery contracts, see [Session runtime](session-runtime.md), [Storage & durability](storage-and-durability.md), [Tools, skills & MCP](tools-skills-mcp.md), [Tool execution diagram](../diagrams/mico-tool-execution.html), and [Recovery diagram](../diagrams/mico-durability-recovery.html).

### Cross-Provider Replay, Budgeting & Prompt Caching

Open the [context assembly map](../diagrams/mico-context-assembly.html) to see what enters one desktop request; the [replay map](../diagrams/harness/03-replay-dataflow.svg) follows that request into the provider.

**Stable prefix ordering.** Required turn context (captured memory reference and explicit skill invocations) enters before `beginTurn`; optional catalog, handoff, and skill suggestions are admitted on step 1 only when they fit and remain latched across later steps so KV-cache prefixes stay byte-stable.

| Position | Contents | Why it sits here |
| --- | --- | --- |
| Prefix | System prompt, attributed workspace guidance, and admitted skill catalog. Tool declarations travel alongside messages. | Keep unchanged material stable across requests; workspace text stays user-role context. |
| Replay | Pinned checkpoint and uncovered history, including the current request and accepted explicit skill context. | Reconstruct paired tool calls and results from the selected history. |
| Turn boundary | Current skill matches, PlanFence-verified handoff, and saved memory reference. | Keep request-specific context near the original request, even when retrying steps. |
| Later steps | Model replies, tool results, steering, tail-latched scoped guidance, and an optional transient meter. | Append scoped guidance at discovery time without mutating earlier prefix bytes; keep the meter out of durable history. |

**Input budgeting and working-view compression.** Both desktop and model settings share [context budget calculation](../../packages/coding-agent/src/contracts/context-budget.ts) and the eight-category [context estimator](../../packages/coding-agent/src/context/context-estimator.ts) calibrated against reported provider usage. Before dispatch, [request projection](../../packages/coding-agent/src/context/provider-input.ts) keeps durable events untouched while shortening a working copy via deterministic [log/diff crushing](../../packages/coding-agent/src/context/log-crusher.ts), content-addressed observation handles recoverable through [ReadToolResult](../../packages/coding-agent/src/tools/read-tool-result.ts), model-initiated [FoldContext](../../packages/coding-agent/src/tools/fold-context-tool.ts) gists, and 29-extension [symbol outlines](../../packages/coding-agent/src/workspace/symbol-outline.ts). Handoffs created via [RecordTaskProgress](../../packages/coding-agent/src/tools/task-progress-tool.ts) carry PlanFence v2 file, symbol, git-HEAD, and memory-revision fingerprints to detect stale assumptions before injection.

**Cross-provider replay.** [Replay anchors](../../packages/coding-agent/src/context/replay-anchors.ts) reconcile messages and tool schemas across requests so stale continuation IDs cannot resurrect compacted history. [Provider normalization](../../packages/ai-providers/src/replay/) strips foreign reasoning and closes orphaned calls. See [Context & memory](context-and-memory.md) for exact byte/token budgets and [Provider protocols](provider-protocols.md) ([Protocol map](../diagrams/mico-ai-providers.html) · [Chat Completions stream](../diagrams/mico-provider-stream.html)) for wire adapters.

#### Skills, memory and MCP

- **Skills.** [Discovery](../../packages/coding-agent/src/skills/snapshot.ts) resolves collisions before disable settings, runs the 6-rule [static linter](../../packages/coding-agent/src/skills/lint.ts) and 4-grade [trust grader](../../packages/coding-agent/src/skills/trust.ts) (`REJECT` disables model invocation automatically), and indexes entries in `catalog.db`. Ranking uses [Hybrid BM25](../../packages/coding-agent/src/search/hybrid-bm25.ts) with negative-trigger penalties. Progressive disclosure separates metadata, body, and resources across [SearchSkills, LoadSkill, and ReadSkillResource](../../packages/coding-agent/src/tools/skill-tools.ts), while verified workflows can be proposed exclusively via [SaveSkill](../../packages/coding-agent/src/tools/save-skill.ts).
- **Memory.** [Desktop memory](../../src/main/ai/memory/memories.ts) stores bi-temporal MVCC versions in `memory.db` with FTS5 prefiltering, turn-pinned snapshots (`openContext()`), host-enforced provenance/taint (blocking `hard_guardrail` writes from untrusted contexts), and revisioned tombstone guards. [Recall](../../src/main/ai/memory/recall.ts) pins `hard_guardrail` entries even under noisy preferences, and [memory reference projection](../../packages/coding-agent/src/memory/reference.ts) reconciles receipts without allowing compaction to mutate persistent memory.
- **MCP.** Project turns expose only fixed [SearchMcpTools and CallMcpTool](../../packages/coding-agent/src/tools/mcp-tools.ts) meta-tools (plus a compact L0 server map) to keep prefixes stable regardless of catalog size. [Desktop MCP host](../../src/main/ai/mcp/servers.ts) pools revision-pinned connections with a 60-second warm-TTL verification fast-path for clean non-destructive calls, mandatory live catalog revalidation for destructive/cold/dirty/expired calls, and an outbound Presenter firewall that redacts secrets and bounds inline payloads before spilling to `ReadToolResult`.

For exact thresholds, schemas, and security rules, see [Tools, skills & MCP](tools-skills-mcp.md), [Context & memory](context-and-memory.md), and [MCP configuration](session-runtime.md#mcp).

### Append-Only Session Tree & Cut-Point Compaction

![Append-Only SessionTree, JsonlSessionStore & Cut-Point Compaction](../diagrams/harness/04-session-tree-compaction.svg)

- **Headless (L3).** [SessionTree](../../packages/coding-agent/src/session/session-tree.ts) and [JsonlSessionStore](../../packages/coding-agent/src/session/jsonl-session-store.ts) preserve every branch append-only. [Workspace compaction](../../packages/coding-agent/src/harness/compaction.ts) selects [safe cut points](../../packages/coding-agent/src/context/compaction/cut-point.ts) that never split tool calls from results. Restoring files is separate via [shadow-git workspace snapshots](../../packages/coding-agent/src/workspace/snapshot.ts).
- **Desktop (L4).** [Automatic compaction](../../packages/coding-agent/src/runtime/compaction/automatic.ts) runs at most once during fresh admission (with a circuit breaker after consecutive failures), using completed turn boundaries via the [durable compactor](../../packages/coding-agent/src/runtime/compaction/compactor.ts). Commits recheck source digest and execution profile; failures leave prior history intact.
- **Shared summarizer & constraint preservation.** Both paths share the [summarizer](../../packages/coding-agent/src/context/compaction/summarizer.ts) (reusing the live cached prefix with `toolChoice: 'none'` when it fits, or falling back to bounded [JSONL batch planning](../../packages/coding-agent/src/context/compaction/summary-input.ts)). Extracted `<pinned-constraints>`, file activity, confirmed failures, and `<eviction-landmarks>` CAS handles take priority over prose; checkpoints remain historical evidence and grant no permissions.

See [Context & memory](context-and-memory.md) and [Session runtime](session-runtime.md) for exact token ceilings, batch retry limits, and circuit-breaker rules.

## Progressive Code Walkthroughs

The examples use public exports. L0, L1, L4, and L5 use scripted responses. L2 and L3 need a configured endpoint and workspace. Replace placeholder paths and model IDs before running them.

### Level 0: Provider Substrate (`@mico/ai-providers`)

Normalize a conversation for a different provider, then consume a scripted stream.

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

Observe streamed text and queue a follow-up through the controller.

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

Review a file with the minimal tool set. Here the approval handler denies requests for writes and commands.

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
  approval: 'deny-all',
  maxSteps: 12,
  cacheRetention: 'short'
})

const result = await harness.prompt('Review the assertion in src/parser.ts and explain its assumptions.')
console.log(result.text, result.toolTraces.length, result.usage.totalTokens)
```

### Level 3: Extensible Workspace Harness (`@mico/coding-agent`)

Persist a conversation and explore two proposals from the same branch point. The hook illustrates an additional block. Use the tool profile and host policy to control capabilities.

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
  approval: 'deny-all',
  extensions: [guardExtension],
  autoCompaction: { enabled: true, budgetTokens: 48_000, midTurn: true }
})

try {
  const turn1 = await harness.prompt('Audit the auth middleware.')
  const branchPoint = harness.getTree().leafId

  await harness.prompt('Describe refactor option A without changing files.')
  harness.branch(branchPoint) // Rewind to explore an alternative without losing option A.
  await harness.prompt('Describe a second option without changing files.')

  const compaction = await harness.compact({ keepRecentTokens: 4_000 })
  console.log(turn1.text, compaction.readFiles, compaction.modifiedFiles)
} finally {
  await harness.dispose()
}
```

### Level 4: Durable Host (`CodingAgent` + SQLite MVCC/CAS `SessionStore`)

On desktop, [SessionHost](../../src/main/ai/session/session-host.ts) wires `CodingAgent` to the SQLite MVCC/CAS [SessionStore](../../src/main/ai/session/sqlite-session-store.ts), window-scoped approvals, bi-temporal memory, and the MCP server pool (see [Storage & durability](storage-and-durability.md)). This example substitutes `InMemorySessionStore` and a deny callback to exercise `CodingAgent` in memory.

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
  requestApproval: async () => false,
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

Run a scripted edit against a temporary file and inspect the resulting content and tool events.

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

Package exports and `architecture/process-imports` enforce [import boundaries](../design.md#enforce-boundaries-with-mechanisms-not-vigilance). Renderer and preload import only `@mico/coding-agent/contracts`; executable harness code runs strictly in Node hosts.

- **Agent loop seams.** `ChatProvider` supplies a stream. `ToolExecutionPort` receives one batch with calls, cancellation, output, and settlement callbacks. `AgentHistoryPort` stores completed steps for headless runs, while desktop injects an `ExecutionJournal` directly into the loop to persist tool starts and outcomes mid-step.
- **Desktop data seam (`src/main/data/`).** Encapsulates SQLite lifecycle, migrations, WAL/busy-timeout pragmas, and low-level primitives away from domain services: [CasBlobStore](../../src/main/data/cas-blob-store.ts) (content-addressed gzip/chunked blobs + FTS5 artifact search), [MvccClock & SessionLeaseManager](../../src/main/data/mvcc.ts) (monotonic `mvcc_tx` watermarks and crash-tolerant per-session fencing leases), [CatalogStore](../../src/main/data/catalog/catalog-store.ts) (`catalog.db` MVCC + FTS5 index for skills and MCP tools), [MemoryDatabase](../../src/main/data/memory/database.ts) (`memory.db` bi-temporal MVCC + FTS5 with `0o600` POSIX permissions), [SessionDatabase](../../src/main/data/sessions/database.ts) (`sessions.db`), and [ProviderDatabase](../../src/main/data/providers/database.ts) (`providers.db`). See [Storage & durability](storage-and-durability.md).
- **Shared search seam (`packages/coding-agent/src/search/`).** [searchHybridBm25](../../packages/coding-agent/src/search/hybrid-bm25.ts) provides a single zero-dependency multilingual ranking engine (identifier splitting, CJK bigrams, typo tolerance, proximity boost, negative-trigger dual-column scoring, and abstention metadata) shared by skills discovery, MCP search, prompt shortlisting, and memory recall.

### Where turn state lives

| Lifetime | Owner | Recorded or derived state |
| --- | --- | --- |
| Session (durable) | [Store contract](../../packages/coding-agent/src/session/session-store.ts), [SQLite store](../../src/main/ai/session/sqlite-session-store.ts), [CAS blobs](../../src/main/data/cas-blob-store.ts), [leases](../../src/main/data/mvcc.ts) | [Runs](../../src/main/ai/session/runs.ts) pin checkpoints and profiles; [checkpoints](../../src/main/ai/session/journal/checkpoints.ts) verify coverage and source digests; `CasBlobStore` pins retained observation handles; `SessionLeaseManager` fences concurrent run/compaction/delete operations. |
| Session cache | [SessionRuntime](../../packages/coding-agent/src/runtime/session-runtime.ts) | Usage calibration, observations, `activeFolds`, Lethal Trifecta flags (`privateDataRead`, `untrustedExternalIngested`), tail-latched scoped guidance, and replay anchors. Compaction resets derived state while retaining pinned observation handles. |
| Attempt | [Executor](../../packages/coding-agent/src/runtime/turn/executor.ts) | Active request, steering queue, cancellation signal, and journal handle until settlement. |
| Step | [Step projection](../../packages/coding-agent/src/extensions/step-projection.ts) | Applies a transformed snapshot once while preserving steering that arrived after the snapshot. |
| Across turns | [Task progress / PlanFence v2](../../packages/coding-agent/src/tools/task-progress-tool.ts) and [bi-temporal memory](../../src/main/ai/memory/memories.ts) | Session handoffs carry file/symbol/git-HEAD/memory-revision fingerprints; persistent knowledge belongs to user or registered project scopes in `memory.db` with turn-pinned MVCC snapshots. |

## Core Foundational Decisions

### 1. Zero-SDK Provider Substrate with Cross-Provider Replay (`@mico/ai-providers`)

OpenAI Responses, Chat Completions, Anthropic Messages, and Ollama each have a native `fetch` wire adapter. [Protocol handling](../../packages/ai-providers/README.md) separates optional feature negotiation from call parsing. A stream ending without a terminal finish event raises `incomplete_stream`. See [Provider protocols](provider-protocols.md) and [ADR-004](../adr/004-provider-normalization.md).

### 2. Policy-Free Core Loop (`@mico/agent-core`)

The [core](../../packages/agent-core/README.md) owns step limits, retry timing, repeated-failure guards, and termination without importing Node builtins. Bounded `TextGeneration` rejects tool calls and excessive output during auxiliary requests such as summaries. Workspace and approval decisions stay with the caller. See [ADR-003](../adr/003-layered-agent-host.md).

### 3. Pluggable Tools, Trust-Safe Prompts, Hybrid Ranking & Typed Extensions (`@mico/coding-agent`)

[Workspace tools](../../packages/coding-agent/src/tools/workspace-tools.ts) select capabilities by profile and dependencies; `setActiveTools()` narrows execution without mutating tool declarations. [Hybrid BM25](../../packages/coding-agent/src/search/hybrid-bm25.ts) ranks skills and MCP tools with negative-trigger suppression, while [skill lint & trust](../../packages/coding-agent/src/skills/trust.ts) quarantine unsafe skill files. The [extension runner](../../packages/coding-agent/src/extensions/runner.ts) applies hooks in order; [built-in verification and critique](../../packages/coding-agent/src/extensions/builtin/frontier.ts) remain opt-in. See [Tools, skills & MCP](tools-skills-mcp.md).

### 4. Tree Sessions, Shadow-Git Rewind, Context Folding & Shared Hot-Cache Compaction (`@mico/coding-agent`)

Branches choose which entries to replay; `checkpointWorkspace()` / `rewindWorkspace()` manage file snapshots independently. Active [FoldContext](../../packages/coding-agent/src/tools/fold-context-tool.ts) overlays and deterministic [log crushing](../../packages/coding-agent/src/context/log-crusher.ts) reclaim working-view space without mutating durable events, while desktop [replay](../../src/main/ai/session/journal/replay.ts) reconstructs turns from journal events and a pinned checkpoint. See [Context & memory](context-and-memory.md) and [ADR-005](../adr/005-prefix-immutable-context.md).

### 5. Four-Database MVCC/CAS/FTS5 Storage & Formal TLA+ Verification (Desktop Host)

Desktop persistence separates sessions, bi-temporal memory, skill/MCP catalogs, and provider config into four SQLite databases backed by monotonic MVCC watermarks, CAS blobs, and crash-tolerant leases. Twelve TLA+ state models verify concurrency, retry, lease/admission, MCP revalidation, approval lifecycle, and bi-temporal memory invariants in CI. See [Storage & durability](storage-and-durability.md) and [Formal Verification (TLA+)](evaluation-and-verification.md#formal-verification-tla).

## Pi v1.10.0 Concepts vs Mico Desktop Safety Guarantees

The original harness design drew on [Pi](https://pi.dev) for small tool sets, cross-provider normalization, append-only session trees, extension hooks, and cut-point compaction. Mico owns its wire adapters and enforces host-level durability, security, and formal guarantees beyond headless ergonomics:

| Dimension | Pi-inspired headless primitive | Mico Desktop safety guarantee |
| --- | --- | --- |
| History & external effects | Append-only `SessionTree` & JSONL branching | A headless branch never replaces the desktop journal's record of external actions; unknown started tool outcomes block automatic retry ([ADR-002](../adr/002-durable-journal-replay.md), [ADR-006](../adr/006-side-effect-governance.md)). |
| Storage durability & concurrency | Single-process JSONL files & in-memory locks | 4-DB SQLite with `MvccClock`, `CasBlobStore` content-addressed artifacts, and TTL-fenced `SessionLeaseManager` leases ([Storage & durability](storage-and-durability.md)). |
| Persistent memory | Flat prompt injection or external files | Bi-temporal MVCC + FTS5 `memory.db`, turn-pinned snapshots, non-destructive `rollback`, host-stamped provenance/taint blocking untrusted `hard_guardrail` writes, and revisioned tombstone guards ([Context & memory](context-and-memory.md)). |
| Skill safety | Local `SKILL.md` discovery | 6-rule static linter + 4-grade trust grader (`SAFE`/`CAUTION`/`UNSAFE`/`REJECT`) disabling model invocation on prompt injection, exfiltration, or persistence patterns ([Tools, skills & MCP](tools-skills-mcp.md)). |
| External MCP & data exfiltration | Direct tool forwarding | Window-scoped approvals, Lethal Trifecta guardrail (`privateDataRead` + `untrustedExternalIngested` + open-world write), 60s warm-TTL vs mandatory destructive/dirty/expired revalidation, and outbound Presenter secret-redaction firewall ([Tools, skills & MCP](tools-skills-mcp.md)). |
| Concurrency correctness | Unit tests | 12 TLA+ models checking safety invariants, transition properties, deadlock freedom, and weak-fairness liveness on every CI run ([Evaluation & verification](evaluation-and-verification.md#formal-verification-tla)). |

## Architecture Evolution (Phase A → Phase B → Phase C)

This roadmap tracks architectural milestones across three phases. Open items below are proposals with no committed release date.

![Progressive Mini Harness Evolution Roadmap (Phase A -> B -> C)](../diagrams/harness/05-mini-harness-roadmap.svg)

### Phase A (Landed) — Progressive L0–L5 Foundation

L0–L5 entry points, zero-SDK wire adapters, policy-free loop, and deterministic test harness are shipped. Run `pnpm eval --suite context-offline` to verify all five offline context probes (skills, MCP, memory + guardrail pinning, Hybrid BM25 routing & log crusher, and small-window compaction). See [Evaluation & verification](evaluation-and-verification.md).

### Phase B — Durable Context, Governance & Verification

**Landed.**
- Four-database SQLite MVCC/CAS/FTS5 storage (`sessions.db`, `memory.db`, `catalog.db`, `providers.db`), `CasBlobStore`, and `SessionLeaseManager`.
- Bi-temporal persistent memory with turn-pinned snapshots, `asOf`/`rollback`, provenance/taint enforcement, and TypeRetrieve `hard_guardrail` pinning.
- Multilingual [Hybrid BM25](../../packages/coding-agent/src/search/hybrid-bm25.ts) ranking with negative-trigger suppression and abstention reporting.
- Deterministic evidence-preserving [log/diff crushing](../../packages/coding-agent/src/context/log-crusher.ts), model-initiated [FoldContext](../../packages/coding-agent/src/tools/fold-context-tool.ts), and 29-extension [symbol outlines](../../packages/coding-agent/src/workspace/symbol-outline.ts).
- 6-rule [skill linting](../../packages/coding-agent/src/skills/lint.ts), 4-grade [trust grading](../../packages/coding-agent/src/skills/trust.ts), Lethal Trifecta session guard, and MCP stateful pooling with 60s warm-TTL/TOCTOU revalidation and outbound Presenter firewall.
- PlanFence v2 dependency/symbol/git-HEAD/memory-revision drift checks in [RecordTaskProgress](../../packages/coding-agent/src/tools/task-progress-tool.ts).
- Explicit [telemetry callbacks](../../packages/agent-core/src/telemetry.ts), read-only [DelegateResearch](../../packages/coding-agent/src/tools/delegate-research-tool.ts) with warm prefix fork, host-injectable workspace operations, and **12 TLA+ formal models** gating CI.

**Open.**
- Virtual filesystem host adapter with equivalent canonical-path and approval checks.
- Desktop mid-turn compaction and visual branch navigation backed by crash, restart, and single-execution retry tests.
- Programmable child agents with independent limits on tools, time, and token budget.

### Phase C — Frontier Autonomous Harness Horizon

**Landed.** The [paired A/B evaluation runner](../../packages/coding-agent/src/eval/) and [live context probes](../../scripts/eval/context-live.mjs) compare harness variants across Anthropic and OpenAI protocols (live requests consume provider quota).

**Open.**
- Isolated writable worker sandboxes with reviewed patch application and merge safety.
- Background semantic memory consolidation benchmarked against lexical/BM25 recall with provenance tracking and deletion controls.
- Resumable unattended goals with durable budgets, cross-restart approval expiry, and unknown-outcome gates before resuming. Re-evaluate optional prompts and verification gates as models evolve. [Research catalog](https://github.com/ai-boost/awesome-harness-engineering)

## Architecture view assessment

Use the system map to inspect trust boundaries, the desktop and agent maps to find owners, and the context and recovery maps to trace a request. The [ADR index](../adr/README.md) preserves the rationale behind these choices.

The five in-repo bilingual harness SVGs and the [interactive harness explorer](../diagrams/harness-explorer.html) are regenerated and verified directly from repository specs via `scripts/docs/`. The nine external Archify maps below reflect an earlier repository baseline pending Archify 3.4.0 regeneration (see [Archify optimization prompts](../diagrams/archify/optimization-prompts.md) for updated prompt specs covering the current architecture).

### Archify diagrams

Keep the HTML files together for offline navigation. Select a node to inspect its source ranges. For a node that opens another map, use Alt-click to inspect it instead. Source links on GitHub require network access.

Edit the JSON for the behavior you change. Each map pins its source references to a Git revision. When updating a map, check its ranges against the new commit before changing `meta.repository.revision`.

| Map source | Scope | Outputs |
| --- | --- | --- |
| [Desktop architecture](../diagrams/archify/mico-architecture.json) | Electron processes, IPC validation, native resources, or storage ownership | [Interactive](../diagrams/mico-architecture.html) · [SVG](../diagrams/mico-architecture.svg) |
| [System context](../diagrams/archify/mico-system-context.json) | External user, workspace, provider, MCP, and Electron trust boundaries | [Interactive](../diagrams/mico-system-context.html) · [SVG](../diagrams/mico-system-context.svg) |
| [Coding agent](../diagrams/archify/mico-coding-agent.json) | Headless and desktop execution paths, session storage, or the shared model loop | [Interactive](../diagrams/mico-coding-agent.html) · [SVG](../diagrams/mico-coding-agent.svg) |
| [Context assembly](../diagrams/archify/mico-context-assembly.json) | Model budget, dynamic context, and checkpoints | [Interactive](../diagrams/mico-context-assembly.html) · [SVG](../diagrams/mico-context-assembly.svg) |
| [AI providers](../diagrams/archify/mico-ai-providers.json) | Discovery, replay, protocol selection, or stream completion | [Interactive](../diagrams/mico-ai-providers.html) · [SVG](../diagrams/mico-ai-providers.svg) |
| [Desktop turn](../diagrams/archify/mico-runtime-workflow.json) | Admission, event delivery, settlement, or cancellation | [Interactive](../diagrams/mico-runtime-workflow.html) · [SVG](../diagrams/mico-runtime-workflow.svg) |
| [Durable turn and recovery](../diagrams/archify/mico-durability-recovery.json) | Safe compaction, journal ordering, unknown outcomes, restart recovery, and shutdown drain | [Interactive](../diagrams/mico-durability-recovery.html) · [SVG](../diagrams/mico-durability-recovery.svg) |
| [Tool execution](../diagrams/archify/mico-tool-execution.json) | Batch scheduling, permissions, interrupted operations, or replay order | [Interactive](../diagrams/mico-tool-execution.html) · [SVG](../diagrams/mico-tool-execution.svg) |
| [Chat Completions stream](../diagrams/archify/mico-provider-stream.json) | SSE parsing, tool arguments, or completion checks | [Interactive](../diagrams/mico-provider-stream.html) · [SVG](../diagrams/mico-provider-stream.svg) |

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

Review the light and dark screenshots in `$stage/*-review/` for overlapping labels and ambiguous connections. Open the desktop map locally, follow each package to its workflow, and check that **Back to parent** returns to the referring map.

### Diagram Sources & Local Validation

The five bilingual harness diagrams and the [offline explorer](../diagrams/harness-explorer.html) use [separate specifications](../diagrams/harness/specs/). Run these read-only checks from the repository root (scripts live in [`scripts/docs/`](../../scripts/docs/)). Omit `--check` to regenerate the files.

```sh
node scripts/docs/render-harness-diagrams.mjs --check
node scripts/docs/build-harness-explorer.mjs --check
```
