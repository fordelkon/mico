# @mico/coding-agent

[简体中文](README.zh-CN.md) · [Layered harness](../../docs/architecture/layered-harness.md) · [Session runtime](../../docs/architecture/session-runtime.md) · [Interactive map](../../docs/diagrams/mico-coding-agent.html)

The minimal Node agent kernel coordinates session lifecycle, core workspace tools, monotone policy gating, Ring-1 context pipelining, and composable plugins over the [model loop](../agent-core/README.md). Zero QuickJS, MXC, or YAML dependencies live in `@mico/coding-agent`. Five standalone `@mico/plugin-*` packages physically own optional capabilities (`governance`, `code-mode`, `subagents`, `knowledge`, `context`), while [`@mico/agent-runtime`](../agent-runtime/src/index.ts) composes the batteries-included desktop and headless runtime (`CodingAgent`, `createAgentSession`). Renderer and preload use [`@mico/protocol`](../protocol/src/index.ts) for shared types and values.

## Entry points

| Need | Public entry | Host responsibilities |
| --- | --- | --- |
| Minimal composable session (recommended) | [`createSession`](src/index.ts) from `@mico/coding-agent` | Supply a `provider` (or resolver), `cwd` (or `null`), an optional `PolicyGate`, `KernelSessionStore`, and only the `@mico/plugin-*` packages you need (`governance`, `code-mode`, `subagents`, `knowledge`, `context`). Zero QuickJS/MXC/YAML in the kernel. Call `dispose()`. |
| Kernel primitives for plugin authors | `@mico/coding-agent/primitives` ([primitives.ts](src/primitives.ts)) | Reuse workspace tools, path policy, secret redaction, hybrid search, context estimation, compaction helpers, tool execution batching, and extension runner primitives. |
| Lightweight kernel test workspace | [`createKernelTestHarness`](src/testing.ts) from `@mico/coding-agent/testing` | Provide fixtures, scripted responses, and optional plugins over `@mico/coding-agent`. Call `cleanup()`. |
| Batteries-included headless session | [`createAgentSession`](../agent-runtime/src/presets/create-agent-session.ts) from `@mico/agent-runtime` | Composes `@mico/coding-agent` + all five `@mico/plugin-*` packages. Supply a provider and `cwd` (or `null`). Opt into discovery and persistence. Call `dispose()`. |
| Desktop multi-session host | `CodingAgent` from `@mico/agent-runtime` | Supply a [`SessionStore`](../agent-runtime/src/ports/index.ts), models, approvals and lifecycle. [SessionHost](../../src/main/ai/session/session-host.ts) selects the assembled runtime. The [kernel adapters](../../src/main/ai/session/kernel-adapter.ts) target the separate `createSession` interface. |
| Scripted full test workspace | [`createTestHarness`](../agent-runtime/src/testing.ts) from `@mico/agent-runtime/testing` | Provide trusted fixtures and scripted responses. The test helper defaults to auto-approval. Call `cleanup()`. |

See [ADR-010](../../docs/adr/010-minimal-agent-kernel-and-plugins.md) for the 3-tier acyclic architecture (`@mico/coding-agent` -> five physical `@mico/plugin-*` packages -> `@mico/agent-runtime`). The [session factory](../agent-runtime/src/presets/create-agent-session.ts) combines `CodingAgent` and the in-memory store in an [`AgentSession`](../agent-runtime/src/runtime/agent-session.ts).

## Run a headless session

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createSession } from '@mico/coding-agent'

export async function locateCI(provider: ChatProvider, cwd: string) {
  const session = await createSession({
    provider,
    cwd,
    tools: { preset: 'readonly' },
    policy: 'deny-all',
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

For batteries-included sessions with all five plugins wired, import `createAgentSession` from `@mico/agent-runtime`. [`SessionOptions`](../agent-runtime/src/presets/session-options.ts) requires only `provider` and `cwd`. Set `tools`, `policy`, `limits`, `context`, `storage` and `subagents` independently. `limits.maxDurationMs` counts active time and excludes overlapping approval waits once.

`createAgentSession` defaults to `policy.approval` = `'deny-all'`. This declines requests that reach the approval handler. Ordinary reads can still run. Choose a narrower [tool profile](../agent-runtime/src/runtime/workspace-tools.ts) to limit which built-ins are available.

- With a workspace, `minimal` (the default) offers Read, Write, Edit and Bash. `read-only` offers Read, Glob and Grep. `standard` combines both sets. `full` adds tools as their required services become available.
- `context.promptPreset` defaults to `minimal`. `context.discoverGuidance` and `context.discoverSkills` both default to `false`, independently of the profile. Observation handles default on for `full`. Set `context.autoCompaction` explicitly to enable automatic summaries.
- `tools.includeTools` filters built-ins before custom tools merge by name. `tools.excludeTools` also filters the merged tools. [`tools.setActive()`](../plugin-knowledge/src/tools/active-tools.ts) can restrict execution while retaining cached declarations. Review extension and custom tools when restricting capabilities.

## Code execution and subagents

A `full` workspace session defaults to `tools.codeMode` = `'hybrid'`, offering [`RunCode`](../plugin-code-mode/src/tools/run-code-tool.ts) alongside ordinary tools. `off` removes `RunCode`. With `RunCode` enabled, `code-only` limits the outer tools to it and any available `ReadToolResult` and `FoldContext`. The [nested runner](../plugin-code-mode/src/nested-runner.ts) still checks inner calls. Changing which tools are displayed grants no additional permissions.

The [coordinator](../plugin-subagents/src/orchestration/coordinator.ts) provides `SpawnAgent`, `SendAgent`, `WaitAgents` and `StopAgent`. Full headless sessions use in-memory run records by default. Pass `subagents: { enabled: false }` to disable delegation. To opt into [worker coordination](../../docs/architecture/tools-skills-mcp.md#subagent-orchestration) with interactive questions and shared findings, use `subagents: { managedDelegation: true, coordination: true }` with the direct tools available.

Writable workers can edit the shared workspace. Isolated execution requires a worktree pool and a supported sandbox. Desktop [turn policy](../../src/main/ai/session/agent-policy.ts) resolves `sandboxMode` and `approvalMode` independently. The headless `policy.approval` option determines how the host answers approval requests.

## Session lifecycle

Each user input starts a turn. Retrying keeps the turn ID and creates a run with a new ID. Each step records one model response and its ordered tool calls. Use `session.history.messages()` for replay or initialize a new session with `storage: { messages }` to copy trusted history. `session.history.tree` exposes navigation, and `session.workspace` owns file checkpoints.

- Run one `prompt()` at a time. `steer()` supplies a correction at a step boundary. `followUp()` queues a new turn. `PromptResult` combines steps, traces, usage and events across the processed turns, with text from the last one. Check `aborted` before consuming text. Use `subscribe()` to retain events even if the prompt rejects.
- `tools.list()` previews tools until the first registry sync, then reads the synchronized list. Cached model declarations may still include disabled tools. Authorization runs on each call.
- `abort()` and the prompt signal also cancel during the initial store flush. `steer()` synchronously rejects blank, oversized and over-limit corrections. Rejected corrections never carry over to a later prompt. Await `session.abort()` before sending again.
- A trusted synchronous `validateResponse(text)` returns `null` on success or a format issue for one text-only correction if budget remains. A second failure rejects the prompt. Keep hidden grading rules outside this callback.
- [Session history](../agent-runtime/src/session/memory-session-store.ts) lives in memory by default. Set `storage.sessionFile` for a [JSONL tree](src/session/jsonl-session-store.ts). While idle, `history.branch()` changes the replay path, `history.compact()` summarizes history, and `workspace.checkpoint()` pairs the current leaf with an optional [workspace snapshot](src/workspace/snapshot.ts). `workspace.rewind()` can overwrite files. Checkpoints are local to that live session. `history.tree` provides read-only navigation. Editing a returned entry leaves replay history unchanged.
- On desktop, the [SQLite store](../../src/main/ai/session/sqlite-session-store.ts) records intent before dispatch, start before side effects and settlement before publication. An interrupted start with an unknown outcome blocks retry and compaction until [reconciliation](../../src/main/ai/session/journal/tool-journal-reconcile.ts).

## Connect MCP tools

Supply `mcp` to a full workspace session. [Tool wiring](../agent-runtime/src/runtime/turn/tool-wiring.ts) uses the saved catalog for discovery. An external call still requires policy checks and approval. See [desktop setup and limits](../../docs/architecture/session-runtime.md#mcp), [tools, skills and MCP](../../docs/architecture/tools-skills-mcp.md) and [context and memory](../../docs/architecture/context-and-memory.md).

## Verification

Run `pnpm --filter @mico/coding-agent test` and `pnpm --filter @mico/coding-agent typecheck` (and `@mico/agent-runtime` for full assembled runtime checks). For changes affecting test hosts, also check [evaluation and verification](../../docs/architecture/evaluation-and-verification.md).
