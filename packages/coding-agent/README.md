# @mico/coding-agent

[简体中文](README.zh-CN.md) · [Layered harness](../../docs/architecture/layered-harness.md) · [Session runtime](../../docs/architecture/session-runtime.md) · [ADR-011](../../docs/adr/011-unified-coding-agent-and-code-mode.md) · [Interactive map](../../docs/diagrams/mico-coding-agent.html)

The Node coding-agent harness coordinates sessions, workspace tools, policy checks, context assembly, subagents and extensions over the [model loop](../agent-core/README.md). [`@mico/code-mode`](../code-mode/README.md) owns the QuickJS-WASM sandbox, worker pool, replay runner and SDK generator. Renderer and preload use [`@mico/protocol`](../protocol/src/index.ts) for shared types and values.

## Entry points

| Need | Public entry | Ownership and host responsibilities |
| --- | --- | --- |
| Headless session | [`createAgentSession`](src/create-agent-session.ts) from [`@mico/coding-agent`](src/index.ts) | Supply a `provider` and `cwd` (or `null`). Opt into discovery, auto-compaction, subagents, and persistence. Call `dispose()`. |
| Desktop or multi-session host | [`CodingAgent`](src/runtime/coding-agent.ts) from [`@mico/coding-agent`](src/index.ts) | Supply a [`SessionStore`](src/ports/session-store.ts), models, approvals, and lifecycle. Desktop [`SessionHost`](../../src/main/ai/session/host/session-host.ts) wires SQLite storage and turn policy here. Also exports [`createWorkspaceTools`](src/runtime/tools/workspace-tools.ts), [`ToolRegistry`](src/tools/registry/registry.ts), [`ExtensionRunner`](src/extensions/runner.ts), [`WorktreePool`](src/agents/isolation/worktree-pool/index.ts), and governance/context APIs. |
| Leaf knowledge contracts and utilities | [`@mico/coding-agent/knowledge`](src/knowledge.ts) | Desktop adapters in `src/main/ai/{memory,workspace,mcp}` use skills, memory governance, evidence verification, recall, hybrid BM25, MCP types, symbol outlines and secret redaction without loading the turn runtime or `@mico/code-mode`. Memory contracts and schemas come directly from `@mico/protocol` and `@mico/protocol/schemas`. |
| Leaf OS sandbox and toolchain discovery | [`@mico/coding-agent/sandbox`](src/sandbox.ts) | Narrow leaf exports (`resolveActiveBashSandbox`, `resolveSandboxPosture`, `discoverLocalToolchains`, `SandboxPosture`, `redactSecrets`). Used by [`system-settings.ts`](../../src/main/desktop/settings/system-settings.ts) and [`agents.ts`](../../src/main/ipc/handlers/agents.ts) without loading the turn runtime. |
| Scripted test workspace | [`createTestHarness`](src/testing.ts) from `@mico/coding-agent/testing` | Provide trusted fixtures and scripted responses from `@mico/ai-providers/testing`. Defaults to `'auto-approve'`. Call `cleanup()`. |

The [session factory](src/create-agent-session.ts) combines `CodingAgent` and the in-memory store in an [`AgentSession`](src/runtime/agent-session.ts).

## Internal layered architecture

Directories under `packages/coding-agent/src/` group code by domain. [Architecture lint](../../scripts/lint/architecture.mjs) enforces import direction within and across domains. Internal modules import from the owning files and cannot import their own package entry points.

| Layer | Modules | Dependency boundary |
| --- | --- | --- |
| Contracts and workspace | `ports/`, `workspace/` | Both `ports/` (5 pure leaf contracts: `session-store.ts`, `subagent-store.ts`, `mcp.ts`, `tool-contract.ts`, `tool-capabilities.ts`) and `workspace/` are pure leaves independent of upper layers. [Paths](src/workspace/paths.ts), [project guidance](src/workspace/project-guidance.ts), [snapshots](src/workspace/snapshot.ts), [file activity](src/workspace/file-activity.ts), and [symbol outlines](src/workspace/outline/) stay independent of governance, knowledge, and runtime. |
| Knowledge | [Memory](src/knowledge/memory/), [skills](src/knowledge/skills/), [search](src/knowledge/search/) | Memory and skills share search primitives and [workspace paths](src/workspace/paths.ts). Search has no dependency on either consumer. Memory can also use secret redaction and symbol outlines. |
| Governance | `governance/` | Shell analysis, [path policy](src/governance/path-policy.ts), [sandbox posture](src/governance/sandbox-posture.ts), authorization (including unified `PermissionClassifier`), [information flow](src/governance/information-flow/taint-policy.ts) and [verification](src/governance/verification/) (with shared command patterns in [verification-patterns.ts](src/governance/security/verification-patterns.ts)). [Secret redaction](src/governance/security/secret-redactor.ts), [sandbox posture](src/governance/sandbox-posture.ts), and [path policy](src/governance/path-policy.ts) stay independent of policy evaluation. |
| Context | `context/` | Strict acyclic internal layering with zero dependency on `knowledge/`: [prompt](src/context/prompt/system-prompt.ts), [budget](src/context/budget/estimator.ts), [observations](src/context/observations/projection-state.ts), and [trace collection](src/context/trace-collector.ts) stay leaf modules; [replay anchors](src/context/replay-anchors.ts) and [compaction](src/context/compaction/summarizer.ts) build over leaves; [pipeline](src/context/pipeline/prepare-turn-input.ts) and [assembly](src/context/assembly/context-builder.ts) stay independent of each other and of diagnostics; [snapshot diagnostics](src/context/diagnostics/projection-snapshot.ts) sits on top. |
| Session | `session/` (`tree/`, `store/`, `presentation/`) | [Session storage](src/session/store/memory-session-store.ts) builds on [session trees](src/session/tree/session-tree.ts) and leaf [tool replay](src/session/tool-replay.ts). `tree/` and [reply assembly](src/session/presentation/display.ts) stay independent of `store/`, and the whole layer stays independent of [live session orchestration](src/runtime/session/runtime.ts). |
| Execution & orchestration | `tools/`, `extensions/`, `agents/` | 4-tier acyclic `tools/` DAG (`contract/` + `output/` ← `registry/` + `operations/` ← domain tools ← `code-mode/`) with [`ToolRegistry`](src/tools/registry/registry.ts) and [`RunCode`](src/tools/code-mode/run-code-tool.ts) over [`@mico/code-mode`](../code-mode/README.md); [`ExtensionRunner`](src/extensions/runner.ts) with 6 active hooks and zero `extensions -> context` edge; [`SubagentCoordinator`](src/agents/orchestration/coordinator.ts) and [`WorktreePool`](src/agents/isolation/worktree-pool/index.ts); independent of `runtime/` and `create-agent-session.ts`. |
| Composition & entrypoints | `runtime/`, `create-agent-session.ts`, `testing.ts`, `index.ts`, `knowledge.ts`, `sandbox.ts` | 5-tier acyclic `runtime/` DAG (`errors.ts` + `session/` ← `guards/`, `tools/`, `compaction/` ← `step/` ← `turn/` ← [`CodingAgent`](src/runtime/coding-agent.ts) / [`AgentSession`](src/runtime/agent-session.ts)), [`createAgentSession`](src/create-agent-session.ts), and narrow leaf barrels. |

### Governance

| Question | Start here |
| --- | --- |
| What does a command do? | [Shell syntax](src/governance/shell/syntax/) and [analysis](src/governance/shell/analysis/) feed one [command result](src/governance/shell/analyzed-command.ts). |
| Who may approve it? | [Authorization](src/governance/authorization/evaluator.ts) checks policy, [reusable grants](src/governance/authorization/grants/), [model review](src/governance/authorization/classifier/) and host approval. [Ports](src/ports/) describe stored records. |
| What can leave the workspace? | The session and RunCode use a [shared information-flow policy](src/governance/information-flow/taint-policy.ts). [Sandbox posture](src/governance/sandbox-posture.ts) describes isolation enforced by [process backends](src/tools/operations/sandbox/). |
| What supports completion? | The [verification extension](src/extensions/builtin/verification-gate.ts) checks [evidence](src/governance/verification/) and detects [repeated failures](src/extensions/builtin/oscillation-detector.ts). [Verification interval](src/governance/verification/interval.ts) computes the Young–Daly cadence used by [step metering](src/runtime/step/metering.ts). |

### Tool ownership

[Turn wiring](src/runtime/tools/tool-wiring.ts) selects tools and binds session services. `tools/` forms a 4-tier acyclic DAG: leaf [`contract/`](src/tools/contract/contract.ts) and [`output/`](src/tools/output/), then [`registry/`](src/tools/registry/registry.ts) (dispatch, batch scheduling, interceptors, preparation, settlement) and [`operations/`](src/tools/operations/) (paths, processes, mutation queue, toolchains, sandboxes), then isolated domain tool folders, and [`code-mode/`](src/tools/code-mode/) on top. Follow one call through [contracts](src/tools/contract/contract.ts), [dispatch and scheduling](src/tools/registry/registry.ts), and [permission checks](src/governance/authorization/). The [workspace tool guide](../../docs/architecture/tools-skills-mcp.md) explains approval and sandbox behavior.

| Change | Start in |
| --- | --- |
| File reads, changes and command execution | [filesystem](src/tools/filesystem/) (including the 3-file [edit-plan](src/tools/filesystem/edit-plan/)) and [shell](src/tools/shell/) define model-facing actions. [operations](src/tools/operations/) supplies local I/O, child processes, [file mutation queues](src/tools/operations/file-mutation-queue.ts), OS sandboxes and toolchain discovery. |
| External tools and programs | [mcp](src/tools/mcp/) handles external calls. [code-mode](src/tools/code-mode/) binds nested calls to the host registry through [`nested-runner.ts`](src/tools/code-mode/nested-runner.ts). |
| Agent state and results | [knowledge](src/tools/knowledge/) exposes memory and skills. [tasks](src/tools/tasks/) manages handoffs and task graphs. [context](src/tools/context/) retrieves observations and folds exploration spans. [output](src/tools/output/) handles text limits and structured JSON. |

### Runtime ownership

Start at [`CodingAgent`](src/runtime/coding-agent.ts) for host operations or [`AgentSession`](src/runtime/agent-session.ts) for one headless session. Both compose the same 5-tier acyclic `runtime/` DAG:

| Directory | Tier & responsibility |
| --- | --- |
| [errors.ts](src/runtime/errors.ts), [session](src/runtime/session/runtime.ts) | **R0** — Leaf error primitives and live state across turns, including [`ActiveToolController`](src/runtime/session/active-tools.ts) and [model profiles](src/runtime/session/model-profile.ts). Compaction resets the context window while preserving session permissions, workers and Code Mode storage. |
| [guards](src/runtime/guards/plan-fence-gate.ts) | **R1** — Enforce [plan dependencies](src/runtime/guards/plan-fence.ts) and track sensitive or untrusted data across tool calls. |
| [tools](src/runtime/tools/tool-wiring.ts) | **R1** — Bind session services and interceptors to the tools selected for this run. |
| [compaction](src/runtime/compaction/compactor.ts) | **R1** — Coordinate manual, pre-turn and mid-turn summaries. Each path validates its own commit boundary. |
| [step](src/runtime/step/preparer.ts) | **R2** — Assemble [prompt rings](src/runtime/step/ring-assembly.ts), select [optional references](src/runtime/step/optional-references.ts) ([skills](src/runtime/step/skill-discovery.ts), [workspace sources](src/runtime/step/workspace-sources.ts), [memory references](src/runtime/step/memory-reference.ts)), prepare each model request, stage worker reports, check the final budget and build diagnostics. Acknowledge reports only after the corresponding journal write. |
| [turn](src/runtime/turn/executor.ts) | **R3** — Register requests, [capture initial turn context](src/runtime/turn/capture.ts), admit each run, drive the model loop and settle the journal. |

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

[`SessionOptions`](src/create-agent-session.ts) requires only `provider` and `cwd`. Set `tools`, `policy`, `limits`, `context`, `storage`, and `subagents` independently. `limits.maxDurationMs` counts active time and excludes overlapping approval waits once.

`createAgentSession` defaults to `policy.approval` = `'deny-all'`. This declines requests that reach the approval handler. Ordinary reads can still run. Choose a narrower [tool profile](src/runtime/tools/workspace-tools.ts) to limit which built-ins are available.

- With a workspace, `minimal` (the default) offers Read, Write, Edit, and Bash. `read-only` offers Read, Glob, and Grep. `standard` combines both sets. `full` adds tools as their required services become available.
- `context.promptPreset` defaults to `minimal`. `context.discoverGuidance` and `context.discoverSkills` both default to `false`, independently of the profile. Observation handles default on for `full`. Set `context.autoCompaction` explicitly to enable automatic summaries.
- `tools.includeTools` filters built-ins before custom tools merge by name. `tools.excludeTools` also filters the merged tools. [`tools.setActive()`](src/runtime/session/active-tools.ts) can restrict execution while retaining cached declarations. Review extension hooks and custom tools when restricting capabilities.

## Code execution and subagents

A `full` workspace session defaults to `tools.codeMode` = `'hybrid'`, offering [`RunCode`](src/tools/code-mode/run-code-tool.ts) alongside ordinary tools. `off` removes `RunCode`. With `RunCode` enabled, `code-only` limits the outer tools to it and any available `ReadToolResult` and `FoldContext`. [`RunCode`](src/tools/code-mode/run-code-tool.ts) and [`binding.ts`](src/tools/code-mode/binding.ts) delegate QuickJS-WASM execution, worker pooling, replay, and SDK generation to [`@mico/code-mode`](../code-mode/README.md), while the [nested runner](src/tools/code-mode/nested-runner.ts) still enforces inner tool permissions. Changing which tools are displayed grants no additional permissions.

The [coordinator](src/agents/orchestration/coordinator.ts) provides `SpawnAgent`, `SendAgent`, `WaitAgents`, and `StopAgent`. Full headless sessions use in-memory run records by default. Pass `subagents: { enabled: false }` to disable delegation. To opt into [worker coordination](../../docs/architecture/tools-skills-mcp.md#subagent-orchestration) with interactive questions and shared findings, use `subagents: { managedDelegation: true, coordination: true }` with the direct tools available.

Writable workers can edit the shared workspace. Isolated execution requires a worktree pool and a supported sandbox. Desktop [turn policy](../../src/main/ai/session/host/agent-policy.ts) resolves `sandboxMode` and `approvalMode` independently. The headless `policy.approval` option determines how the host answers approval requests.

To trace a delegation, start with [planning](src/agents/orchestration/planning/) for the launch context and workspace choice, then follow [execution](src/agents/orchestration/execution/) through the worker loop. [Policies](src/agents/orchestration/policies/) govern budget, compaction and evidence requirements. [Communication](src/agents/orchestration/communication/) routes live messages. [State](src/agents/orchestration/state/) tracks runs, task graph updates and worktree decisions. [Isolation](src/agents/isolation/) manages file leases, worktrees and patch transactions.

## Session lifecycle

Each user input starts a turn. Retrying keeps the turn ID and creates a run with a new ID. Each step records one model response and its ordered tool calls. Use `session.history.messages()` for replay or initialize a new session with `storage: { messages }` to copy trusted history. `session.history.tree` exposes navigation, and `session.workspace` owns file checkpoints.

- Run one `prompt()` at a time. `steer()` supplies a correction at a step boundary. `followUp()` queues a new turn. `PromptResult` combines steps, traces, usage, and events across the processed turns, with text from the last one. Check `aborted` before consuming text. Use `subscribe()` to retain events even if the prompt rejects.
- `tools.list()` previews tools until the first registry sync, then reads the synchronized list. Cached model declarations may still include disabled tools. Authorization runs on each call.
- `abort()` and the prompt signal also cancel during the initial store flush. `steer()` synchronously rejects blank, oversized, and over-limit corrections. Rejected corrections never carry over to a later prompt. Await `session.abort()` before sending again.
- A trusted synchronous `validateResponse(text)` returns `null` on success or a format issue for one text-only correction if budget remains. A second failure rejects the prompt. Keep hidden grading rules outside this callback.
- [Session history](src/session/store/memory-session-store.ts) lives in memory by default. Set `storage.sessionFile` for a [JSONL tree](src/session/tree/jsonl-session-store.ts). While idle, `history.branch()` changes the replay path, `history.compact()` summarizes history, and `workspace.checkpoint()` pairs the current leaf with an optional [workspace snapshot](src/workspace/snapshot.ts). `workspace.rewind()` can overwrite files. Checkpoints are local to that live session. `history.tree` provides read-only navigation. Editing a returned entry leaves replay history unchanged.
- Workspace checkpoints use an isolated Git repository when available. If Git capture fails, the memory fallback requires every included file to be readable and at most 4 MiB. An incomplete directory scan or memory backup fails the checkpoint before it can be used for rewind.
- On desktop, the [SQLite store](../../src/main/ai/session/store/sqlite-session-store.ts) records intent before dispatch, start before side effects, and settlement before publication. An interrupted start with an unknown outcome blocks retry and compaction until [reconciliation](../../src/main/ai/session/journal/tool-journal-reconcile.ts).

## Connect MCP tools

Supply `mcp` to a full workspace session. [Tool wiring](src/runtime/tools/tool-wiring.ts) uses the saved catalog for discovery. An external call still requires policy checks and approval. See [desktop setup and limits](../../docs/architecture/session-runtime.md#mcp), [tools, skills and MCP](../../docs/architecture/tools-skills-mcp.md), and [context and memory](../../docs/architecture/context-and-memory.md).

## Verification

Run `pnpm --filter @mico/coding-agent test`, `pnpm --filter @mico/coding-agent typecheck`, and `pnpm run verify:tla` (verifies the 12 TLA+ protocol models under [`models/`](models/)). For changes affecting test hosts, also check [evaluation and verification](../../docs/architecture/evaluation-and-verification.md).
