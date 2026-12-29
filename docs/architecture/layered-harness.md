# Coding agent layers and host integration

[简体中文](layered-harness.zh-CN.md) · [Architecture hub](README.md) · [Session walkthrough](session-runtime.md) · [Interactive explorer](../diagrams/harness-explorer.html) · [ADR-003](../adr/003-layered-agent-host.md)

Start with the host. A desktop request reaches [SessionHost](../../src/main/ai/session/session-host.ts), which constructs `CodingAgent` with SQLite persistence and window-scoped approval. A headless caller opens an [AgentSession](../../packages/coding-agent/src/presets/create-agent-session.ts) backed by an in-memory store and optional JSONL history. Both run the same [turn executor](../../packages/coding-agent/src/runtime/turn/executor.ts). The host determines what survives a restart and who can authorize work.

![Desktop and headless callers share CodingAgent and the model loop](../diagrams/mico-coding-agent.svg)

## Where to change behavior

| Change | Start here | Check the boundary |
| --- | --- | --- |
| Provider request, discovery or stream format | [Protocol registry](../../packages/ai-providers/src/provider-registry.ts) and [adapters](../../packages/ai-providers/src/adapters/) | [Replay normalization](../../packages/ai-providers/src/replay/transform-messages.ts) keeps call IDs paired across models. |
| Retry, continuation or tool settlement order | [Model loop](../../packages/agent-core/src/loop/model-loop.ts) and [tool batch](../../packages/agent-core/src/loop/tool-batch.ts) | [ExecutionJournal](../../packages/agent-core/src/contracts.ts) receives facts before publication. |
| Headless defaults, prompts or cancellation | [Factory](../../packages/coding-agent/src/presets/create-agent-session.ts) and [session adapter](../../packages/coding-agent/src/runtime/agent-session.ts) | [Host tests](../../packages/coding-agent/src/runtime/agent-session.test.ts) exercise approval, queueing and cleanup. |
| Model selection, retries or pending input | [Admission](../../packages/coding-agent/src/runtime/turn/admission.ts) and [model profile](../../packages/coding-agent/src/models/model-profile.ts) | [ThreadStore](../../packages/coding-agent/src/ports/thread-store.ts) separates preview from `beginTurn`. |
| Instructions, observation pressure or checkpoints | [Context capture](../../packages/coding-agent/src/runtime/turn/context.ts), [step preparation](../../packages/coding-agent/src/runtime/turn/step-preparer.ts) and [compactor](../../packages/coding-agent/src/runtime/compaction/compactor.ts) | Check [context and memory](context-and-memory.md) before moving content across the replay boundary. |
| Tool availability, approval or path safety | [Tool composition](../../packages/coding-agent/src/runtime/workspace-tools.ts), [registry](../../packages/coding-agent/src/tools/registry.ts), [policy](../../packages/coding-agent/src/governance/policy/evaluator.ts) and [path checks](../../packages/coding-agent/src/workspace/fs/path-policy.ts) | [Tool execution](../diagrams/mico-tool-execution.html) distinguishes declared, authorized and started calls. |
| Program execution and nested calls | [RunCode](../../packages/coding-agent/src/tools/code-mode/run-code-tool.ts), [worker](../../packages/coding-agent/src/governance/sandbox/code-mode/worker-host.ts) and [nested runner](../../packages/coding-agent/src/tools/execution/nested-runner.ts) | Check tool filtering, approval pauses and [replay](../../packages/coding-agent/src/governance/sandbox/code-mode/replay-runner.ts). |
| Worker scope or delegated changes | [Coordinator](../../packages/coding-agent/src/agents/orchestration/coordinator.ts), [runner](../../packages/coding-agent/src/agents/orchestration/runner.ts) and [worktree isolation](../../packages/coding-agent/src/agents/isolation/) | Check [host policy](../../src/main/ai/session/agent-policy.ts), role and leases before assuming a worker can write. |
| Authorization and plan validity | [Execution modes](../../packages/protocol/src/types/permissions.ts), [approval grants](../../src/main/ai/session/stores/approval-grants-repo.ts) and [PlanFence v3](../../packages/coding-agent/src/runtime/turn/plan-fence-gate.ts) | Check the scope of a grant and whether changed dependencies require replanning. |
| Replay, branching, recovery or durability | [Session ports](../../packages/coding-agent/src/ports/index.ts), [in-memory store](../../packages/coding-agent/src/session/memory-session-store.ts) and [SQLite store](../../src/main/ai/session/sqlite-session-store.ts) | Follow the [journal](../../src/main/ai/session/journal/) and [recovery map](../diagrams/mico-durability-recovery.html) for interrupted calls. |
| Desktop requests or events | [Protocol types](../../packages/protocol/src/types/), [runtime schemas](../../packages/protocol/src/schemas/) and [IPC contracts](../../src/shared/ipc/contracts.ts) | [Desktop host](desktop-host.md) owns validation, sender identity and window delivery. |
| Evaluation scenarios, grading or scripted sessions | [Trial execution](../../packages/eval/src/trial-execution.ts), [grader](../../packages/eval/src/grader.ts) and [test helper](../../packages/coding-agent/src/testing.ts) | Keep evaluation dependencies outside production execution. See [verification](evaluation-and-verification.md). |

## Choosing a layer

L0–L5 describe how much behavior a caller wants. L2 and L3 are configurations of one factory. L4 supplies desktop services directly to the shared runtime. L5 exercises that runtime in controlled workspaces. The [import rules](../design.md) define package boundaries independently of these levels.

![Six ways to use or exercise the agent runtime](../diagrams/harness/01-architecture-spectrum.svg)

| Level | Public entry | What the caller owns |
| --- | --- | --- |
| L0 · Protocol | `createChatProvider` in `@mico/ai-providers` | Messages, stream consumption, tool validation and execution. |
| L1 · Loop | `runModelLoop` or `TextGeneration` in `@mico/agent-core` | Request inputs, cancellation, optional tool and journal ports. |
| L2 · Minimal session | `createAgentSession` in `@mico/coding-agent` | A provider, `cwd`, approval policy and owner cleanup. |
| L3 · Workspace session | Same factory with explicit options | Project discovery, extensions, available tools, budget and persistence. |
| L4 · Desktop | `CodingAgent` in `@mico/coding-agent` | Stores, models, per-turn policy, approvals, recovery and shutdown. |
| L5 · Test and evaluation | `createTestHarness` or `runPairedEvalSuite` in `@mico/eval` | Fixtures, responses or provider, approval settings and independent assertions. |

## One turn through both hosts

![Turn admission, authorization, execution and settlement](../diagrams/harness/02-execution-workflow.svg)

1. **Admit.** [CodingAgent](../../packages/coding-agent/src/runtime/coding-agent.ts) tracks active sessions. Admission selects a model and policy, previews new input or resolves a retry profile, then prepares context. The store accepts the run through `beginTurn`. A [TurnRunHandle](../../packages/coding-agent/src/ports/thread-store.ts) binds subsequent journal writes and terminal status to that attempt.
2. **Project.** The [step preparer](../../packages/coding-agent/src/runtime/turn/step-preparer.ts) assembles a bounded view of history. [Tool wiring](../../packages/coding-agent/src/runtime/turn/tool-wiring.ts) combines the profile, extension tools and available services. A stable declaration can remain in the cached prefix after execution is disabled.
3. **Execute.** The loop records the accepted model step before dispatch. The registry enforces policy on resolved tool arguments and records a start before side effects. Independent reads may settle out of order. Model history keeps the original request order. See [tools and approval](tools-skills-mcp.md).
4. **Continue or settle.** At a step boundary, pending steering can enter the next prepared request. The [settlement code](../../packages/coding-agent/src/runtime/turn/settlement.ts) distinguishes completion, cancellation and failure. [Storage and durability](storage-and-durability.md) describes recovery when the desktop process exits before settlement.

A provider retry repeats the prepared request before the first chunk. A new attempt after a desktop interruption replays durable evidence. An unresolved tool start must be reconciled before that attempt can proceed.

## Code walkthroughs

### Level 0 · Protocol adapters

Use the [provider quick start](../../packages/ai-providers/README.md#quick-start) for a single stream. The [factory](../../packages/ai-providers/src/create-provider.ts) normalizes history for the target protocol. A stream can carry text, reasoning, tool inputs and a terminal `provider-finish`. The caller handles incomplete streams and validates completed tool inputs before execution.

![Projection and cross-provider replay](../diagrams/harness/03-replay-dataflow.svg)

### Level 1 · Model loop

This example supplies one user message and consumes text as it arrives. [`runModelLoop`](../../packages/agent-core/README.md) resolves with no value. Capture steps via `onStep` or inspect `agent_end` for completed history. Use `TextGeneration` for a bounded tool-free result.

```ts
import { runModelLoop } from '@mico/agent-core'
import type { ChatProvider } from '@mico/ai-providers'

export async function runOneStep(provider: ChatProvider, signal: AbortSignal) {
  await runModelLoop({
    provider,
    signal,
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'Summarize the failure.' }] }],
    thinkingEffort: 'none',
    maxSteps: 1,
    emit(chunk) {
      if (chunk.type === 'text-delta') console.log(chunk.delta)
    }
  })
}
```

This example supplies no registry, so a model request to execute a tool fails. If the text needs a length continuation, the one-step budget is already spent and the default is `StepLimitError`. Callers such as subagents can opt into one additional tool-free synthesis via `onStepLimit`. Approval waits can pause the loop's active clock.

### Levels 2 and 3 · Session configuration

For a small read-only investigation see the [headless example](../../packages/coding-agent/README.md#run-a-headless-session). The factory defaults to minimal tools and prompt, no implicit guidance or skill discovery and `policy.approval` = `'deny-all'`. This policy declines pending approval requests while allowing ordinary reads. For a longer investigation, opt into workspace discovery, persist the conversation and add an extension to preserve check names during compaction.

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createAgentSession, defineExtension } from '@mico/coding-agent'

const keepChecks = defineExtension({
  name: 'keep-checks',
  setup(api) {
    api.onBeforeCompact(() => ({ customInstructions: 'Keep failing check names.' }))
  }
})

export async function openInvestigation(provider: ChatProvider, cwd: string, sessionFile: string) {
  return createAgentSession({
    provider,
    cwd,
    storage: { sessionFile },
    tools: {
      profile: 'full',
      codeMode: 'off',
      includeTools: ['Read', 'Glob', 'Grep', 'SearchSkills', 'LoadSkill', 'ReadToolResult']
    },
    subagents: { enabled: false },
    context: { promptPreset: 'standard', discoverGuidance: true, discoverSkills: true },
    policy: { approval: 'deny-all' },
    extensions: [keepChecks],
    limits: { maxSteps: 8 }
  })
}
```

The caller owns the returned session. Await `prompt()`, check `result.aborted` and call `dispose()` in a `finally` block. Use trusted extensions because they may register custom tools after the built-in allowlist. [`defineExtension`](../../packages/coding-agent/src/extensions/types.ts) defines hook contracts and the [runner](../../packages/coding-agent/src/extensions/runner.ts) applies timeouts and error handling.

![Branching, replay and checkpoint coverage](../diagrams/harness/04-session-tree-compaction.svg)

Three operations affect different state. [`history.branch()`](../../packages/coding-agent/src/session/session-tree.ts) changes the replay path. `history.compact()` summarizes completed history for future requests. `workspace.rewind()` can restore files from a [snapshot](../../packages/coding-agent/src/workspace/snapshot.ts) and move the tree back to the saved leaf. The session retains up to 16 such checkpoints in memory. A JSONL tree alone cannot restore those files.

### Level 4 · Desktop composition

[SessionHost](../../src/main/ai/session/session-host.ts) wires `SqliteSessionStore`, `ToolApprovals`, per-turn policy and telemetry into `CodingAgent`. The [store contract](../../packages/coding-agent/src/ports/index.ts) combines thread, observation, governance and task-progress ports. The desktop implementation supplies leases and a journal. The headless implementation uses an in-memory session tree. Keep persistence-specific details behind these ports.

Desktop resolves the filesystem scope (`sandboxMode`) separately from its approval policy (`approvalMode`). Interactive prompts return to the requesting window. Child agents can narrow inherited permissions. Scheduled runs pin `read-only` and `dont-ask`, restrict tools to a list of reads and disable automatic classification, Code Mode and subagents. See [desktop lifecycle and IPC](desktop-host.md) and the [session walkthrough](session-runtime.md).

### Level 5 · Deterministic tests

The [test helper](../../packages/coding-agent/src/testing.ts) creates a temporary workspace and uses a scripted provider. It defaults to auto-approval. Set the intended policy explicitly when testing denial. Verify both the trace and the file because scripted prose cannot establish whether a write occurred.

```ts
import { fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { createTestHarness } from '@mico/eval'

const harness = await createTestHarness({
  files: { 'status.txt': 'pending' },
  policy: { approval: 'deny-all' },
  responses: [
    fauxResponse([fauxToolCall('Write', { file_path: 'status.txt', content: 'done' })]),
    fauxResponse('The write was denied.')
  ]
})
try {
  const result = await harness.prompt('Mark the task done.')
  const trace = result.toolTraces[0]
  const content = await harness.readFile('status.txt')
  if (result.aborted || trace?.errorKind !== 'denied' || content !== 'pending') {
    throw new Error('Expected a denied write and an unchanged file.')
  }
} finally {
  await harness.cleanup()
}
```

[Evaluation trials](../../packages/eval/src/trial-execution.ts) also open `createAgentSession`. A live provider can incur charges. See [evaluation and verification](evaluation-and-verification.md) for offline suites and evidence requirements.

## Architecture evolution (Phase A → Phase B → Phase C)

The host migration kept one execution path. These are the public entry points for older integrations.

![Host integration and migration](../diagrams/harness/05-mini-harness-roadmap.svg)

| Previous responsibility | Current owner | Check when migrating |
| --- | --- | --- |
| Controller-managed model history | `runModelLoop` for a single run or `createAgentSession` for managed history | Consumers needing a final string should use the session result or bounded text generation. |
| Separate minimal and workspace harnesses | `createAgentSession` with explicit options | `SessionOptions` groups related settings. Desktop and headless sessions share `CodingAgent`. |
| Shared coding-agent contracts | `@mico/protocol` and `@mico/protocol/schemas` | Keep runtime schema imports out of preload and renderer. |
| Test harness and faux responses | `@mico/eval` and `@mico/ai-providers/testing` | Keep scripts and fixtures on the test side of the dependency graph. |

## Architecture view assessment

Use the system map to inspect trust boundaries, the desktop and agent maps to find owners, and the context and recovery maps to trace a request. The [ADR index](../adr/README.md) preserves the rationale behind these choices.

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

See [Archify maintenance](../diagrams/archify/optimization-prompts.md) for generation and review. The [interactive explorer](../diagrams/harness-explorer.html) and the five bilingual harness views use [separate specifications](../diagrams/harness/specs/). Run these read-only checks from the repository root. Omit `--check` to regenerate the files.

```sh
node scripts/docs/render-harness-diagrams.mjs --check
node scripts/docs/build-harness-explorer.mjs --check
```
