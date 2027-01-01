# @mico/coding-agent

[简体中文](README.zh-CN.md) · [Layered harness](../../docs/architecture/layered-harness.md) · [Session runtime](../../docs/architecture/session-runtime.md) · [ADR-011](../../docs/adr/011-unified-coding-agent-and-code-mode.md) · [Interactive map](../../docs/diagrams/mico-coding-agent.html)

The single cohesive Node coding-agent harness coordinates session lifecycle, workspace tools, governance policies, Ring-1 context assembly, subagent orchestration, and extensions over the [model loop](../agent-core/README.md). It owns `CodingAgent`, `AgentSession`, `createAgentSession`, `ToolRegistry`, `ContextBuilder`, `SubagentCoordinator`, `ExtensionRunner`, `WorktreePool`, `governance/*`, `context/*`, `agents/*`, `skills/*`, `memory/*`, `tools/*`, `runtime/*`, `presets/*`, and 12 TLA+ protocol models in [`models/`](models/). Zero `quickjs-emscripten` dependency lives directly in `@mico/coding-agent`: the standalone QuickJS-WASM sandbox, worker pool, replay runner, and SDK generator sit strictly below in [`@mico/code-mode`](../code-mode/README.md) (see [ADR-011](../../docs/adr/011-unified-coding-agent-and-code-mode.md)). Renderer and preload use [`@mico/protocol`](../protocol/src/index.ts) for shared types and values.

## Entry points

| Need | Public entry | Ownership and host responsibilities |
| --- | --- | --- |
| Headless session | [`createAgentSession`](src/presets/create-agent-session.ts) from [`@mico/coding-agent`](src/index.ts) | Supply a `provider` and `cwd` (or `null`). Opt into discovery, auto-compaction, subagents, and persistence. Call `dispose()`. |
| Desktop or multi-session host | [`CodingAgent`](src/runtime/coding-agent.ts) from [`@mico/coding-agent`](src/index.ts) | Supply a [`SessionStore`](src/ports/index.ts), models, approvals, and lifecycle. Desktop [`SessionHost`](../../src/main/ai/session/session-host.ts) wires SQLite storage and turn policy here. Also exports [`createWorkspaceTools`](src/runtime/tools/workspace-tools.ts), [`ToolRegistry`](src/tools/core/registry.ts), [`ExtensionRunner`](src/extensions/runner.ts), [`WorktreePool`](src/agents/isolation/worktree-pool/index.ts), and governance/context APIs. |
| Leaf knowledge contracts and utilities | [`@mico/coding-agent/knowledge`](src/knowledge.ts) | Low-level knowledge exports for skills (`skills/*`), memory governance, evidence verification and recall (`memory/*`), MCP types (`ports/mcp.ts`), symbol outlines (`workspace/outline/`), hybrid BM25 (`search/hybrid-bm25.ts`), and secret safety (`security/secret-redactor.ts`). Memory contracts and schemas come directly from `@mico/protocol` and `@mico/protocol/schemas`. Used by `src/main/ai/{memory,workspace,mcp}` without loading the turn runtime or `@mico/code-mode`. |
| Leaf OS sandbox and toolchain discovery | [`@mico/coding-agent/sandbox`](src/sandbox.ts) | Narrow leaf exports (`resolveActiveBashSandbox`, `resolveSandboxPosture`, `discoverLocalToolchains`, `SandboxPosture`, `redactSecrets`). Used by [`system-settings.ts`](../../src/main/desktop/system-settings.ts) and [`agents.ts`](../../src/main/ipc/handlers/agents.ts) without loading the turn runtime. |
| Scripted test workspace | [`createTestHarness`](src/testing.ts) from `@mico/coding-agent/testing` | Provide trusted fixtures and scripted responses from `@mico/ai-providers/testing`. Defaults to `'auto-approve'`. Call `cleanup()`. |

The [session factory](src/presets/create-agent-session.ts) combines `CodingAgent` and the in-memory store in an [`AgentSession`](src/runtime/agent-session.ts).

## Internal layered architecture

Import direction inside `packages/coding-agent/src/` is enforced as an acyclic DAG by [architecture lint](../../scripts/lint/architecture.mjs) (with barrel self-imports forbidden):

| Layer | Modules | Dependency boundary |
| --- | --- | --- |
| Strict leaves & Level-1 knowledge slices | Strict leaves: `ports/`, `governance/ports/`, `search/`, `security/`, `workspace/outline/`; Level-1 slices: `skills/`, `memory/`, `workspace/`, `prompt/` | Pure leaves and low-level knowledge/prompt slices (`memory/` may import `search/`, `security/`, and `workspace/outline/`, matching `skills/` on `search/`); strictly independent of `governance/`, `context/`, `tools/`, `extensions/`, `agents/`, `runtime/`, and `presets/`. Re-exported cleanly through [`knowledge.ts`](src/knowledge.ts). |
| Governance, context & session | `governance/`, `context/`, `session/`, `models/`, `presentation/` | Shell analysis, sandbox posture, policy/IFC/verification gates (`governance/`), [`ContextBuilder`](src/context/assembly/context-builder.ts), context assembly, budgeting, observations, tool history projection, compaction, replay and diagnostics (`context/`), and session stores; independent of `tools/`, `extensions/`, `agents/`, and `runtime/`. |
| Execution & orchestration | `tools/`, `extensions/`, `agents/` | Built-in workspace tools, [`ToolRegistry`](src/tools/core/registry.ts), [`RunCode`](src/tools/code-mode/run-code-tool.ts) wiring over [`@mico/code-mode`](../code-mode/README.md), [`ExtensionRunner`](src/extensions/runner.ts), [`SubagentCoordinator`](src/agents/orchestration/coordinator.ts), and [`WorktreePool`](src/agents/isolation/worktree-pool/index.ts); independent of `runtime/` and `presets/`. |
| Composition & entrypoints | `runtime/`, `presets/`, `testing.ts`, `index.ts`, `knowledge.ts`, `sandbox.ts` | [`CodingAgent`](src/runtime/coding-agent.ts), [`AgentSession`](src/runtime/agent-session.ts), [`createWorkspaceTools`](src/runtime/tools/workspace-tools.ts), [`createAgentSession`](src/presets/create-agent-session.ts), and narrow leaf barrels. |

### Governance

| Question | Start here |
| --- | --- |
| What does a command do? | [Shell syntax](src/governance/shell/syntax/) and [analysis](src/governance/shell/analysis/) feed one [command result](src/governance/shell/analyzed-command.ts). |
| Who may approve it? | [Authorization](src/governance/authorization/evaluator.ts) checks policy, [reusable grants](src/governance/authorization/grants/), [model review](src/governance/authorization/classifier/) and host approval. [Ports](src/governance/ports/) describe stored records. |
| What can leave the workspace? | The session and RunCode use a [shared information-flow policy](src/governance/information-flow/ifc-sink-policy.ts). [Sandbox posture](src/governance/sandbox/sandbox-posture.ts) describes isolation enforced by [process backends](src/tools/operations/sandbox/). |
| What supports completion? | The [verification extension](src/extensions/builtin/verification-gate.ts) checks [evidence](src/governance/verification/) and detects [repeated failures](src/extensions/builtin/oscillation-detector.ts). The runtime estimates the [verification interval](src/runtime/step/verification-interval.ts). |

### Tool ownership

[Turn wiring](src/runtime/tools/tool-wiring.ts) selects tools and binds session services. Follow one call through [registration](src/tools/core/contract.ts), [dispatch](src/tools/core/registry.ts), [scheduling and hooks](src/tools/execution/) and [permission checks](src/governance/authorization/). The [workspace tool guide](../../docs/architecture/tools-skills-mcp.md) explains approval and sandbox behavior.

| Change | Start in |
| --- | --- |
| File reads, changes and command execution | [filesystem](src/tools/filesystem/) and [shell](src/tools/shell/) define model-facing actions. [operations](src/tools/operations/) supplies local I/O, child processes, OS sandboxes and toolchain discovery. |
| External tools and programs | [mcp](src/tools/mcp/) handles external calls. [code-mode](src/tools/code-mode/) binds nested calls to the host registry. |
| Agent state and results | [knowledge](src/tools/knowledge/) exposes memory and skills. [tasks](src/tools/tasks/) manages handoffs and task graphs. [context](src/tools/context/) retrieves observations and folds exploration spans. [output](src/tools/output/) handles text limits and structured JSON. |

### Runtime ownership

Start at [`CodingAgent`](src/runtime/coding-agent.ts) for host operations or [`AgentSession`](src/runtime/agent-session.ts) for one headless session. Both use the same turn executor.

| Directory | Responsibility |
| --- | --- |
| [session](src/runtime/session/runtime.ts) | Keep live state across turns. Compaction resets the context window while preserving session permissions, workers and Code Mode storage. |
| [turn](src/runtime/turn/executor.ts) | Register requests, admit each run, drive the model loop and settle the journal. |
| [context](src/runtime/context/turn-capture.ts) | Capture workspace sources, arrange the prompt and select optional references for the run. |
| [step](src/runtime/step/preparer.ts) | Prepare each model request, stage worker reports, check the final budget and build diagnostics. Acknowledge reports only after the corresponding journal write. |
| [tools](src/runtime/tools/tool-wiring.ts) | Bind session services and interceptors to the tools selected for this run. |
| [guards](src/runtime/guards/plan-fence-gate.ts) | Check plan dependencies and track sensitive or untrusted data across tool calls. |
| [compaction](src/runtime/compaction/compactor.ts) | Coordinate manual, pre-turn and mid-turn summaries. Each path validates its own commit boundary. |

## Run a headless session

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createAgentSession } from '@mico/coding-agent'

export async function locateCI(provider: ChatProvider, cwd: string) {
  const session = await createAgentSession({
    provider,
    cwd,
    tools: { profile: 'read-only' },
    policy: { approval: 'deny-all' },
    limits: { maxSteps: 6 }
  })
  try {
    const result = await session.prompt('Locate the CI configuration and cite its checks.')
    if (result.aborted) return null
    return result.text
  } finally {
    await session.dispose()
  }
}
```

[`SessionOptions`](src/presets/session-options.ts) requires only `provider` and `cwd`. Set `tools`, `policy`, `limits`, `context`, `storage`, and `subagents` independently. `limits.maxDurationMs` counts active time and excludes overlapping approval waits once.

`createAgentSession` defaults to `policy.approval` = `'deny-all'`. This declines requests that reach the approval handler. Ordinary reads can still run. Choose a narrower [tool profile](src/runtime/tools/workspace-tools.ts) to limit which built-ins are available.

- With a workspace, `minimal` (the default) offers Read, Write, Edit, and Bash. `read-only` offers Read, Glob, and Grep. `standard` combines both sets. `full` adds tools as their required services become available.
- `context.promptPreset` defaults to `minimal`. `context.discoverGuidance` and `context.discoverSkills` both default to `false`, independently of the profile. Observation handles default on for `full`. Set `context.autoCompaction` explicitly to enable automatic summaries.
- `tools.includeTools` filters built-ins before custom tools merge by name. `tools.excludeTools` also filters the merged tools. [`tools.setActive()`](src/tools/core/active-tools.ts) can restrict execution while retaining cached declarations. Review extension and custom tools when restricting capabilities.

## Code execution and subagents

A `full` workspace session defaults to `tools.codeMode` = `'hybrid'`, offering [`RunCode`](src/tools/code-mode/run-code-tool.ts) alongside ordinary tools. `off` removes `RunCode`. With `RunCode` enabled, `code-only` limits the outer tools to it and any available `ReadToolResult` and `FoldContext`. [`RunCode`](src/tools/code-mode/run-code-tool.ts) and [`binding.ts`](src/tools/code-mode/binding.ts) delegate QuickJS-WASM execution, worker pooling, replay, and SDK generation to [`@mico/code-mode`](../code-mode/README.md), while the [nested runner](src/tools/execution/nested-runner.ts) still enforces inner tool permissions. Changing which tools are displayed grants no additional permissions.

The [coordinator](src/agents/orchestration/coordinator.ts) provides `SpawnAgent`, `SendAgent`, `WaitAgents`, and `StopAgent`. Full headless sessions use in-memory run records by default. Pass `subagents: { enabled: false }` to disable delegation. To opt into [worker coordination](../../docs/architecture/tools-skills-mcp.md#subagent-orchestration) with interactive questions and shared findings, use `subagents: { managedDelegation: true, coordination: true }` with the direct tools available.

Writable workers can edit the shared workspace. Isolated execution requires a worktree pool and a supported sandbox. Desktop [turn policy](../../src/main/ai/session/agent-policy.ts) resolves `sandboxMode` and `approvalMode` independently. The headless `policy.approval` option determines how the host answers approval requests.

To trace a delegation, start with [planning](src/agents/orchestration/planning/) for the launch context and workspace choice, then follow [execution](src/agents/orchestration/execution/) through the worker loop. [Policies](src/agents/orchestration/policies/) govern budget, compaction and evidence requirements. [Communication](src/agents/orchestration/communication/) routes live messages. [State](src/agents/orchestration/state/) tracks runs, task graph updates and worktree decisions. [Isolation](src/agents/isolation/) manages file leases, worktrees and patch transactions.

## Session lifecycle

Each user input starts a turn. Retrying keeps the turn ID and creates a run with a new ID. Each step records one model response and its ordered tool calls. Use `session.history.messages()` for replay or initialize a new session with `storage: { messages }` to copy trusted history. `session.history.tree` exposes navigation, and `session.workspace` owns file checkpoints.

- Run one `prompt()` at a time. `steer()` supplies a correction at a step boundary. `followUp()` queues a new turn. `PromptResult` combines steps, traces, usage, and events across the processed turns, with text from the last one. Check `aborted` before consuming text. Use `subscribe()` to retain events even if the prompt rejects.
- `tools.list()` previews tools until the first registry sync, then reads the synchronized list. Cached model declarations may still include disabled tools. Authorization runs on each call.
- `abort()` and the prompt signal also cancel during the initial store flush. `steer()` synchronously rejects blank, oversized, and over-limit corrections. Rejected corrections never carry over to a later prompt. Await `session.abort()` before sending again.
- A trusted synchronous `validateResponse(text)` returns `null` on success or a format issue for one text-only correction if budget remains. A second failure rejects the prompt. Keep hidden grading rules outside this callback.
- [Session history](src/session/memory-session-store.ts) lives in memory by default. Set `storage.sessionFile` for a [JSONL tree](src/session/jsonl-session-store.ts). While idle, `history.branch()` changes the replay path, `history.compact()` summarizes history, and `workspace.checkpoint()` pairs the current leaf with an optional [workspace snapshot](src/workspace/snapshot.ts). `workspace.rewind()` can overwrite files. Checkpoints are local to that live session. `history.tree` provides read-only navigation. Editing a returned entry leaves replay history unchanged.
- Workspace checkpoints use an isolated Git repository when available. If Git capture fails, the memory fallback requires every included file to be readable and at most 4 MiB. An incomplete directory scan or memory backup fails the checkpoint before it can be used for rewind.
- On desktop, the [SQLite store](../../src/main/ai/session/sqlite-session-store.ts) records intent before dispatch, start before side effects, and settlement before publication. An interrupted start with an unknown outcome blocks retry and compaction until [reconciliation](../../src/main/ai/session/journal/tool-journal-reconcile.ts).

## Connect MCP tools

Supply `mcp` to a full workspace session. [Tool wiring](src/runtime/tools/tool-wiring.ts) uses the saved catalog for discovery. An external call still requires policy checks and approval. See [desktop setup and limits](../../docs/architecture/session-runtime.md#mcp), [tools, skills and MCP](../../docs/architecture/tools-skills-mcp.md), and [context and memory](../../docs/architecture/context-and-memory.md).

## Verification

Run `pnpm --filter @mico/coding-agent test`, `pnpm --filter @mico/coding-agent typecheck`, and `pnpm run verify:tla` (verifies the 12 TLA+ protocol models under [`models/`](models/)). For changes affecting test hosts, also check [evaluation and verification](../../docs/architecture/evaluation-and-verification.md).
