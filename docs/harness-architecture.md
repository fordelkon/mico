# Progressive Coding Agent Harness Architecture

[简体中文](harness-architecture.zh-CN.md) · [Interactive explorer](diagrams/harness-explorer.html) · [Execution guide](agent-harness.md) · [Design principles](design.md) · [Evaluation](harness-evaluation.md) · [Host integration](../packages/coding-agent/README.md)

Mico runs coding tasks through two entry points. Both use the same model loop and tool registry. The host decides how to preserve history, approve actions and recover after an interruption.

[Find the code](#where-to-change-behavior) · [Skills, memory and MCP](#skills-memory-and-mcp) · [Examples](#progressive-code-walkthroughs) · [Architecture decisions](adr/README.md)

| Entry point | How a turn runs | What survives |
| --- | --- | --- |
| **Headless** | `createMinimalHarness` or `createWorkspaceHarness` → `AgentController` → `runModelLoop` | A `SessionTree` in memory. The workspace harness can also write JSONL, branch history and take file snapshots. |
| **Desktop** | Renderer → preload → main IPC → `SessionHost` → `CodingAgent` → `runModelLoop` | A SQLite journal records model steps, tool starts and outcomes. Each new turn pins a checkpoint. Retries reuse that pin. |

**Approval defaults differ.** The headless harnesses default to `auto-approve` for operations that reach their approval handler. Configure a callback or `deny-all` for those operations when embedding Mico. Desktop routes approval to the window that owns the request. In either path, the tool policy can block a call before approval.

Follow a desktop turn through [admission and recovery](#execution-pipeline--security-gates), [context assembly](#cross-provider-replay-budgeting--prompt-caching) and [compaction](#append-only-session-tree--cut-point-compaction). For a visual trace, open the [desktop map](diagrams/mico-architecture.html), [turn workflow](diagrams/mico-runtime-workflow.html) or [coding agent map](diagrams/mico-coding-agent.html).

![Headless and desktop execution share the model loop](diagrams/mico-coding-agent.svg)

## Where to change behavior

The renderer displays events and sends typed requests. Main owns credentials, native resources and durable storage. Inside the agent, `@mico/coding-agent` builds the request and applies workspace policy, `@mico/agent-core` orders steps and `@mico/ai-providers` translates the request and response for the selected protocol.

| Change | Entry point | Responsibility |
| --- | --- | --- |
| Desktop IPC | [Chat](../src/renderer/hooks/chat/use-chat-sessions.ts) → [preload](../src/preload/desktop-api.ts) → [main](../src/main/ipc/register.ts) | The [manifest](../src/shared/IpcChannel.ts) names channels. Main validates senders and [checks request and response shapes](../src/main/ipc/define-channel.ts). |
| Model selection | [Models](../src/main/ai/models/models.ts) and [provider library](../src/main/ai/models/provider-library.ts) | Match enabled entries to providers. The [instance cache](../src/main/ai/models/provider-cache.ts) includes credentials. The retry profile digest excludes the API key. |
| Headless setup | [Minimal](../packages/coding-agent/src/harness/minimal.ts), [workspace](../packages/coding-agent/src/harness/workspace.ts), [test](../packages/coding-agent/src/harness/test.ts) | The [controller](../packages/coding-agent/src/harness/controller.ts) connects history, extensions and [active tools](../packages/coding-agent/src/harness/active-tools.ts). |
| Turn preparation | [Admission](../packages/coding-agent/src/runtime/turn/admission.ts) and [turn context](../packages/coding-agent/src/runtime/turn/context.ts) | Capture workspace sources, skills, MCP and memory. Estimate required input before opening the run. |
| Model steps | [Loop](../packages/agent-core/src/loop/model-loop.ts) and [stream collection](../packages/agent-core/src/loop/assistant-stream.ts) | Collect one assistant response, then [dispatch tools](../packages/agent-core/src/loop/tool-batch.ts) or finish. |
| Model protocols | [Factory](../packages/ai-providers/src/create-provider.ts), [registry](../packages/ai-providers/src/provider-registry.ts) and [transport](../packages/ai-providers/src/transport/) | Normalize history once, select an adapter and handle HTTP negotiation and errors. |
| Tool access | [Desktop policy](../src/main/ai/session/agent-policy.ts) and [authorization](../packages/coding-agent/src/tools/permissions.ts) | Apply settings, hooks and operation-specific checks before execution. |
| Context pressure | [Request projection](../packages/coding-agent/src/context/provider-input.ts) and [summary generation](../packages/coding-agent/src/context/compaction/summarizer.ts) | Shorten the outgoing copy or produce a checkpoint for future replay. |
| Evaluation | [Scenarios](../packages/coding-agent/src/eval/scenarios/index.ts), [grader](../packages/coding-agent/src/eval/grader.ts) and [context probes](../scripts/eval/context-offline.mjs) | Check workspace outcomes separately from context delivery. |

## Layered Harness Spectrum

Levels describe capabilities. L2 and L3 share a controller. L4 calls the loop directly and supplies a journal. L5 wraps L3 to test it. No desktop request needs to construct all six layers.

![L0–L5 Progressive Harness Spectrum & Enforced Package Seams](diagrams/harness/01-architecture-spectrum.svg)

### Harness Level Selection Decision Matrix

| Level | Use when you need | Defaults and limits |
| --- | --- | --- |
| L0 · `createChatProvider` | Protocol streaming or model discovery | Caller supplies history and tools. The adapter has no execution policy. |
| L1 · `runModelLoop` / `createAgentController` | Step ordering, cancellation or queued input | The controller adds history, steering and follow-ups. The host supplies execution. |
| L2 · `createMinimalHarness` | A focused coding script | With a workspace, the default profile registers `Read`, `Write`, `Edit` and `Bash`. Supply guidance explicitly. |
| L3 · `createWorkspaceHarness` | Discovery, branching, snapshots or compaction | Defaults to the minimal profile. Select `full` to enable built-in skill tools with discovered skills. JSONL and automatic compaction are opt-in. |
| L4 · `CodingAgent` | Concurrent sessions with host-owned storage and approvals | Desktop supplies SQLite and project policy. A custom host can use `InMemorySessionStore` for ephemeral runs. |
| L5 · `createTestHarness` | Repeatable tool, cache and replay tests | A scripted provider, temporary directory and recorded events. Ambient discovery defaults to off. File tools still use real disk unless replaced. |

## Deep Principle Walkthroughs

### Execution Pipeline & Security Gates

![Admission, tool authorization and settlement](diagrams/harness/02-execution-workflow.svg)

1. **Admit the request.** The renderer subscribes before invoking `startTurn`. Main verifies the sender. For a fresh request, [admission](../packages/coding-agent/src/runtime/turn/admission.ts) previews history, resolves the model and captures required context before `beginTurn`. A retry uses the original profile and checkpoint.

2. **Run one step.** Text can stream immediately. The desktop journal records the accepted assistant step before dispatch. Calls truncated by an output limit receive error results without running. Model retries reuse the prepared input. A correction enters the next admitted step after pending tools settle.

3. **Review calls.** The [scheduler](../packages/coding-agent/src/tools/execution/batch.ts) groups adjacent concurrency-safe calls. [Interceptors](../packages/coding-agent/src/tools/execution/interceptors.ts) can ask, block or rewrite. A rewrite triggers another safety check. The [registry](../packages/coding-agent/src/tools/registry.ts) validates and authorizes the operation using the resolved input.

4. **Execute and record.** The desktop [tool journal](../src/main/ai/session/journal/tool-journal.ts) records starts before execution and settlements before publishing complete results. Output previews can arrive earlier. [Replay](../packages/coding-agent/src/session/tool-replay.ts) restores submission order. A start without a known outcome blocks retry of that turn. Inspect possible effects before making a new request.

5. **Finish or cancel.** [Settlement](../packages/coding-agent/src/runtime/turn/settlement.ts) persists completion before reporting success. Cancellation can reach the UI immediately while tools and storage finish. On restart, main marks interrupted attempts for recovery. [Recovery diagram](diagrams/mico-durability-recovery.html)

#### Which operations need approval?

The [permission policy](../packages/coding-agent/src/tools/permission-policy.ts) evaluates the operation and its target. `acceptEdits` can skip review for ordinary file writes. Protected paths, persistent memory writes and external MCP calls still go through approval. Settings and hooks can require review of a normally allowed read or block the call. A required approval without a handler fails.

[ToolApprovals](../src/main/ai/session/approvals.ts) checks the responding window. [PendingApprovalStore](../src/renderer/hooks/chat/pending-approvals.ts) tracks prompts for display. An explicit denial suppresses another prompt for the same tool and input during the attempt. File approvals trigger [path revalidation](../packages/coding-agent/src/tools/path-policy.ts). Optional shell sandboxing depends on [operations](../packages/coding-agent/src/tools/operations/) and platform support. [Tool execution diagram](diagrams/mico-tool-execution.html)

### Cross-Provider Replay, Budgeting & Prompt Caching

Open the [context assembly map](diagrams/mico-context-assembly.html) to see what enters one desktop request. The [replay map](diagrams/harness/03-replay-dataflow.svg) follows that request into the provider.

#### Input budget

The [shared calculation](../packages/coding-agent/src/contracts/context-budget.ts) subtracts the configured output allowance from the model window. Without an explicit allowance it reserves one quarter of the window, rounded up and capped at 16,384 tokens. For an 8,192-token window, input gets 6,144 estimated tokens and output gets 2,048.

Desktop admission uses the model allowance when known and falls back to 48,000 estimated input tokens otherwise. An explicit numeric host budget can lower the limit. `applicationInputBudgetTokens: false` disables this admission check. It cannot increase provider capacity. The [estimator](../packages/coding-agent/src/context/context-estimator.ts) counts visible messages and tool schemas in seven categories. Framing and hidden provider state can make actual usage differ.

[Model settings](../src/renderer/components/settings/providers/model-dialog.tsx) use the same calculation to preview the input allowance. The [executor](../packages/coding-agent/src/runtime/turn/executor.ts) checks the step estimate before sending. If the recorded estimate exceeds the limit, the turn stops. The transient runtime meter is optional. Both desktop and headless requests omit it if its estimated cost exceeds the remaining input budget. Review completed actions and use `/compact` before continuing.

#### What goes into a request

For a fresh desktop turn, required context includes the captured memory reference and any explicitly invoked skill. The first step admits optional catalog data, handoff and skill suggestions only when they fit. The attempt keeps these decisions across later steps. A useful way to read [turn context](../packages/coding-agent/src/runtime/turn/context.ts) is in outgoing message order.

| Position | Contents | Why it sits here |
| --- | --- | --- |
| Prefix | System prompt, attributed workspace guidance and admitted skill catalog. Tool declarations travel alongside messages. | Keep unchanged material stable across requests. Workspace text remains user-role context. |
| Replay | Pinned checkpoint and uncovered history, including the current request and accepted explicit skill context. | Reconstruct paired tool calls and results from the selected history. |
| Turn boundary | Current skill matches, eligible handoff and saved memory reference. | Keep request-specific information near the original request, even when retrying steps. |
| Later steps | Model replies, results, steering and newly discovered scoped instructions. A transient meter may appear under pressure. | Add scoped guidance at its discovery point and keep the meter out of durable history. |

The headless workspace harness captures [workspace sources](../packages/coding-agent/src/workspace/sources.ts) at creation. It uses shared request budgeting when observations are enabled, `autoCompaction` is configured or `applicationInputBudgetTokens` is supplied. The [headless controller](../packages/coding-agent/src/harness/controller.ts) selects suggestions for the current request when `LoadSkill` is active.

#### Skills, memory and MCP

**Skills.** [Discovery](../packages/coding-agent/src/skills/snapshot.ts) resolves same-name collisions before applying disable settings. [Catalog selection](../packages/coding-agent/src/prompt/agent-instructions.ts) first tries all model-invocable metadata rows within 4 KiB, then project rows alone. If neither fits, it keeps a search notice. Up to three deferred matches share a 2 KiB row budget. Exact names outrank keyword overlap. The header and notices are counted separately in the request estimate.

With the relevant tools enabled, [SearchSkills, LoadSkill and ReadSkillResource](../packages/coding-agent/src/tools/skill-tools.ts) expose metadata, instructions and resources separately. An explicit desktop invocation includes the selected body immediately and skips automatic suggestions. Manual-only skills require that invocation in the current turn. Discovery can read files locally without sending their bodies to the model.

**Skill extraction.** With `suggestExtraction` enabled for an eligible full-profile project turn, a successful `Edit` or `Write` followed by a recognized passing `Bash` verification can produce one reminder. The model may propose a repeatable workflow. A later edit invalidates the opportunity. [SaveSkill](../packages/coding-agent/src/tools/save-skill.ts) screens the proposal and checks the target. Approval permits exclusive creation of `.agents/skills/learned-<name>/SKILL.md`. Existing files cannot be overwritten. The new skill requires explicit invocation on a later turn. [Turn tests](../packages/coding-agent/src/runtime/turn/context.test.ts)

**Memory.** When automatic recall is enabled, the [desktop memory service](../src/main/ai/memory/memories.ts) reads allowed scopes. [Recall](../src/main/ai/memory/recall.ts) resolves project overrides before ranking, skips rejected records and samples both ends of long requests. It suppresses redundant facts while preserving explicit keys and distinctions in scope or evidence. The reference includes preferences and up to three topic summaries, subject to settings and size. Evidence checks can mark a project claim stale.

The [reference](../packages/coding-agent/src/memory/reference.ts) filters older revisions against replayed write receipts, then keeps the first projection for that attempt. Later writes appear through tool results. `SearchMemory` can still retrieve individual records. `RememberMemory` and `ForgetMemory` require approval. Compaction does not write persistent memory.

**MCP.** Project turns with selected tools expose [SearchMcpTools and CallMcpTool](../packages/coding-agent/src/tools/mcp-tools.ts). Search ranks the captured local catalog by tool name, identifiers and description. Large catalogs defer schemas for broad queries. A deferred keyword page defaults to five matches. Request a specific server and tool for its schema. The [desktop host](../src/main/ai/mcp/servers.ts) checks settings and arguments before prompting, then rechecks permissions, server identity and the tool definition before dispatch. [MCP configuration and limits](agent-harness.md#mcp)

#### Replay and cache reuse

[Request preparation](../packages/coding-agent/src/context/provider-input.ts) can shorten older results, replace repeated output with handles and archive settled edit arguments on a copy. [ReadToolResult](../packages/coding-agent/src/tools/read-tool-result.ts) can recover retained local observations without rerunning a command. Handle availability depends on the session cache. Durable events keep their original content.

[Replay anchors](../packages/coding-agent/src/context/replay-anchors.ts) reconcile messages and tool definitions with the last request. Stale continuation IDs must not bring back compacted history. [Provider normalization](../packages/ai-providers/src/replay/) removes incompatible reasoning and repairs orphaned call/result pairs. A stable prefix can help cache reuse. Only provider usage can show a reported hit. [Protocol map](diagrams/mico-ai-providers.html) · [Chat Completions stream](diagrams/mico-provider-stream.html)

### Append-Only Session Tree & Cut-Point Compaction

![Append-Only SessionTree, JsonlSessionStore & Cut-Point Compaction](diagrams/harness/04-session-tree-compaction.svg)

**Choose a boundary.** When enabled, [workspace compaction](../packages/coding-agent/src/harness/compaction.ts) can run before a prompt or between steps. The trigger uses the larger of the current estimate and the previous usage reading adjusted for reclaimed observations. Cache costs can defer a soft trigger. The [cut point](../packages/coding-agent/src/context/compaction/cut-point.ts) keeps results paired with calls. When splitting a turn, its earlier portion joins the summary input.

Desktop [automatic compaction](../packages/coding-agent/src/runtime/compaction/automatic.ts) runs at most once during fresh admission. If required input exceeds budget, the host must find new completed history, compact it successfully and remeasure within budget before opening the turn. High previous usage can prompt an earlier attempt. Three consecutive automatic failures suspend automatic retries. The [durable compactor](../packages/coding-agent/src/runtime/compaction/compactor.ts) uses completed turn boundaries and may keep the latest whole turn when space permits.

**Generate the checkpoint.** Both paths use the [summarizer](../packages/coding-agent/src/context/compaction/summarizer.ts). It can reuse the live prefix when the request fits, keeping tool declarations with `toolChoice: 'none'`. The default cached-input ceiling is 128,000 estimated tokens. L3 can replace it with the configured model allowance. Both paths respect known model limits. Custom summary instructions use a separate system message in the batch path.

When the prefix cannot be reused, the [batch planner](../packages/coding-agent/src/context/compaction/summary-input.ts) fits JSONL evidence and the previous provisional summary into at most 32,000 estimated tokens per request, further bounded by model input space. Oversized records can start in spare space at the end of a batch. Only a successful batch advances the cursor. Context overflow can shrink the evidence allowance up to four times. The operation allows at most 64 requests.

**Protect extracted facts.** A bounded heuristic recognizes prohibitions, procedural requirements and explicit corrections such as `Correction:` or `更正：`. If the extracted `<pinned-constraints>` section cannot fit, the operation fails before a model call. File activity, confirmed failures and retrieval landmarks take priority over generated prose. An empty result after removing model-supplied structural sections is rejected. This process can miss instructions. A checkpoint is historical evidence and grants no permissions.

**Commit and replay.** Desktop rechecks the source and model before committing. A failed or cancelled summary leaves prior history intact. [SessionTree](../packages/coding-agent/src/session/session-tree.ts) and [JSONL](../packages/coding-agent/src/session/jsonl-session-store.ts) preserve earlier branches. Moving the branch pointer changes replay. Restoring files requires a [workspace snapshot](../packages/coding-agent/src/workspace/snapshot.ts). Treat file restoration and history changes as separate operations.

## Progressive Code Walkthroughs

The examples use public exports. L0, L1, L4 and L5 use scripted responses. L2 and L3 need a configured endpoint and workspace. Replace placeholder paths and model IDs before running them.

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

### Level 4: Durable Host (`CodingAgent` + `InMemorySessionStore` / SQLite `SessionStore`)

[SessionHost](../src/main/ai/session/session-host.ts) supplies the SQLite store and window-scoped approvals on desktop. This example replaces both dependencies to exercise `CodingAgent` in memory.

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

Package exports and `architecture/process-imports` enforce [import boundaries](design.md#enforce-boundaries-with-mechanisms-not-vigilance). Renderer and preload use `@mico/coding-agent/contracts`. The executable package belongs in Node hosts.

`ChatProvider` supplies a stream. `ToolExecutionPort` receives one batch with calls, cancellation, output and settlement callbacks. `AgentHistoryPort` stores completed steps for headless runs. The desktop passes an `ExecutionJournal` directly into the loop so it can persist individual starts and outcomes during a step.

### Where turn state lives

| Lifetime | Owner | Recorded or derived state |
| --- | --- | --- |
| Session | [Store contract](../packages/coding-agent/src/session/session-store.ts) and [SQLite implementation](../src/main/ai/session/sqlite-session-store.ts) | [Runs](../src/main/ai/session/runs.ts) pin the selected checkpoint. [Checkpoint storage](../src/main/ai/session/journal/checkpoints.ts) verifies coverage and the source digest. |
| Session cache | [SessionRuntime](../packages/coding-agent/src/runtime/session-runtime.ts) | Usage readings, observations, scoped guidance and replay anchors. Compaction resets derived state and can retain selected observation handles. |
| Attempt | [Executor](../packages/coding-agent/src/runtime/turn/executor.ts) | Owns the active request, steering, cancellation and journal handle until settlement. |
| Step | [Step projection](../packages/coding-agent/src/extensions/step-projection.ts) | Applies a transformed snapshot once and preserves steering that arrived after the snapshot. |
| Across turns | [Task progress](../packages/coding-agent/src/contracts/task-progress.ts) and [memory](../packages/coding-agent/src/memory/reference.ts) | A handoff belongs to a session. Saved knowledge belongs to the user or registered project. |

## Core Foundational Decisions

### 1. Zero-SDK Provider Substrate with Cross-Provider Replay (`@mico/ai-providers`)

OpenAI Responses, Chat Completions, Anthropic Messages and Ollama each have a wire adapter. [Protocol handling](../packages/ai-providers/README.md) separates optional feature negotiation from call parsing. A stream that ends without a terminal event raises `incomplete_stream`. Usage fields are optional.

### 2. Policy-Free Core Loop (`@mico/agent-core`)

The [core](../packages/agent-core/README.md) owns step limits, retry timing, repeated failures and termination. Its bounded `TextGeneration` rejects tool calls and excessive output during auxiliary requests such as summaries. Workspace and approval decisions stay with the caller.

### 3. Pluggable Tools, Trust-Safe Prompts & Typed Extensions (`@mico/coding-agent`)

[Workspace tools](../packages/coding-agent/src/tools/workspace-tools.ts) select capabilities by profile and available dependencies. `setActiveTools()` can narrow execution without rebuilding declarations. The [extension runner](../packages/coding-agent/src/extensions/runner.ts) applies hooks in order. The first after-step decision to continue or stop wins. [Built-in verification and critique](../packages/coding-agent/src/extensions/builtin/frontier.ts) are optional.

### 4. Tree Sessions, Shadow-Git Rewind & Shared Hot-Cache Compaction (`@mico/coding-agent`)

A branch chooses which entries to replay. `branchWithSummary` can preserve lessons from the abandoned path. `checkpointWorkspace()` captures file state separately for `rewindWorkspace()`. Desktop [replay](../src/main/ai/session/journal/replay.ts) uses journal events and a pinned checkpoint. [ADR-005](adr/005-prefix-immutable-context.md) explains the trade-off between stable prefixes and fresh context.

## Pi v1.10.0 Concepts vs Mico Desktop Safety Guarantees

The original design drew on [Pi](https://pi.dev) for small tool sets, provider normalization, append-only trees, extension hooks and compaction boundaries. Mico owns its HTTP adapters and desktop durability rules. In particular, a headless branch cannot replace the desktop journal’s record of an external action. See [journal and replay](adr/002-durable-journal-replay.md) and [side-effect governance](adr/006-side-effect-governance.md).

## Mini Harness Evolution Roadmap (Phase A → Phase B → Phase C)

This historical roadmap groups work by theme. Some later milestones have shipped independently. Open items below are proposals with no release date.

![Progressive Mini Harness Evolution Roadmap (Phase A -> B -> C)](diagrams/harness/05-mini-harness-roadmap.svg)

### Phase A (Landed) — Foundation

L0–L5 entry points exist. Run `pnpm eval --suite context-offline` to check context selection, memory, MCP approvals and small-window compaction with scripted responses. [Evaluation](harness-evaluation.md) distinguishes these checks from live model comparisons.

### Phase B — Near-Term Mini Harness Evolution

**Available.** [Telemetry](../packages/agent-core/src/telemetry.ts) uses explicit callbacks. [DelegateResearch](../packages/coding-agent/src/tools/delegate-research-tool.ts) uses a read-only tool set. Workspace operations can be supplied by the host.

**Proposed.** A virtual filesystem would need equivalent path and approval checks. Desktop mid-turn compaction and branch navigation would need restart and retry tests. Programmable child agents would need independent limits on tools, time and input.

### Phase C — Frontier Autonomous Harness Horizon

**Available.** The [paired evaluation runner](../packages/coding-agent/src/eval/) and [live context probes](../scripts/eval/context-live.mjs) can compare variants. Live requests consume provider quota.

**Proposed.** Writable workers need isolated changes and reviewed patches. Background memory consolidation needs evidence tracking, deletion controls and a comparison with lexical recall. Resumable goals need durable limits and a check for uncertain side effects before resuming. Re-evaluate optional prompts and checks as models change. [Research catalog](https://github.com/ai-boost/awesome-harness-engineering)

## Architecture view assessment

Use the system map to inspect trust boundaries, the desktop and agent maps to find owners, and the context and recovery maps to trace a request. The [ADR index](adr/README.md) preserves the rationale behind these choices. Deployment topology and a full database entity diagram remain outside these views.

### Archify diagrams

Keep the HTML files together for offline navigation. Select a node to inspect its source ranges. For a node that opens another map, use Alt-click to inspect it instead. Source links on GitHub require network access.

Edit the JSON for the behavior you change. Each map pins its source references to a Git revision. When updating a map, check its ranges against the new commit before changing `meta.repository.revision`.

| Map source | Scope | Outputs |
| --- | --- | --- |
| [Desktop architecture](diagrams/archify/mico-architecture.json) | Electron processes, IPC validation, native resources or storage ownership | [Interactive](diagrams/mico-architecture.html) · [SVG](diagrams/mico-architecture.svg) |
| [System context](diagrams/archify/mico-system-context.json) | External user, workspace, provider, MCP and Electron trust boundaries | [Interactive](diagrams/mico-system-context.html) · [SVG](diagrams/mico-system-context.svg) |
| [Coding agent](diagrams/archify/mico-coding-agent.json) | Headless and desktop execution paths, session storage or the shared model loop | [Interactive](diagrams/mico-coding-agent.html) · [SVG](diagrams/mico-coding-agent.svg) |
| [Context assembly](diagrams/archify/mico-context-assembly.json) | Model budget, dynamic context and checkpoints | [Interactive](diagrams/mico-context-assembly.html) · [SVG](diagrams/mico-context-assembly.svg) |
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

The five bilingual harness diagrams and the [offline explorer](diagrams/harness-explorer.html) use [separate specifications](diagrams/harness/specs/). Run these read-only checks from the repository root. Omit `--check` to regenerate the files.

```sh
node scripts/docs/render-harness-diagrams.mjs --check
node scripts/docs/build-harness-explorer.mjs --check
```
