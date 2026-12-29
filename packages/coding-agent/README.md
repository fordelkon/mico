# @mico/coding-agent

[简体中文](README.zh-CN.md) · [Layered harness](../../docs/architecture/layered-harness.md) · [Session runtime](../../docs/architecture/session-runtime.md) · [Interactive map](../../docs/diagrams/mico-coding-agent.html)

The Node runtime coordinates model calls, workspace tools, approval, context and compaction. Desktop and headless sessions share [`CodingAgent`](src/runtime/coding-agent.ts) and the [model loop](../agent-core/README.md). Their stores and approval handlers differ. Renderer and preload use [`@mico/protocol`](../protocol/src/index.ts) for shared types and values.

## Entry points

| Need | Public entry | Host responsibilities |
| --- | --- | --- |
| One headless session | [`createAgentSession`](src/presets/create-agent-session.ts) from `@mico/coding-agent` | Supply a provider and `cwd` (or `null`). Opt into discovery and persistence. Call `dispose()`. |
| A desktop or multi-session host | `CodingAgent` from `@mico/coding-agent` | Supply a [`SessionStore`](src/ports/index.ts), models, approvals and lifecycle. See [SessionHost](../../src/main/ai/session/session-host.ts). |
| A scripted test workspace | [`createTestHarness`](src/testing.ts) from `@mico/coding-agent/testing` | Provide trusted fixtures and scripted responses. The test helper defaults to auto-approval. Call `cleanup()`. |

The [session factory](src/presets/create-agent-session.ts) combines `CodingAgent` and the in-memory store in an [`AgentSession`](src/runtime/agent-session.ts). The [auto-classifier](src/governance/policy/auto-classifier/index.ts) has a separate `@mico/coding-agent/auto-classifier` entry.

## Run a headless session

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createAgentSession } from '@mico/coding-agent'

export async function locateCI(provider: ChatProvider, cwd: string) {
  const session = await createAgentSession({
    provider,
    cwd,
    tools: { profile: 'read-only' },
    context: { discoverGuidance: true },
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

[`SessionOptions`](src/presets/session-options.ts) requires only `provider` and `cwd`. Set `tools`, `policy`, `limits`, `context`, `storage` and `subagents` independently. `limits.maxDurationMs` counts active time and excludes overlapping approval waits once.

`createAgentSession` defaults to `policy.approval` = `'deny-all'`. This declines requests that reach the approval handler. Ordinary reads can still run. Choose a narrower [tool profile](src/runtime/workspace-tools.ts) to limit which built-ins are available.

- With a workspace, `minimal` (the default) offers Read, Write, Edit and Bash. `read-only` offers Read, Glob and Grep. `standard` combines both sets. `full` adds tools as their required services become available.
- `context.promptPreset` defaults to `minimal`. `context.discoverGuidance` and `context.discoverSkills` both default to `false`, independently of the profile. Observation handles default on for `full`. Set `context.autoCompaction` explicitly to enable automatic summaries.
- `tools.includeTools` filters built-ins before custom tools merge by name. `tools.excludeTools` also filters the merged tools. [`tools.setActive()`](src/tools/active-tools.ts) can restrict execution while retaining cached declarations. Review extension and custom tools when restricting capabilities.

## Code execution and subagents

A `full` workspace session defaults to `tools.codeMode` = `'hybrid'`, offering [`RunCode`](src/tools/code-mode/run-code-tool.ts) alongside ordinary tools. `off` removes `RunCode`. With `RunCode` enabled, `code-only` limits the outer tools to it and any available `ReadToolResult` and `FoldContext`. The [nested runner](src/tools/execution/nested-runner.ts) still checks inner calls. Changing which tools are displayed grants no additional permissions.

The [coordinator](src/agents/orchestration/coordinator.ts) provides `SpawnAgent`, `SendAgent`, `WaitAgents` and `StopAgent`. Full headless sessions use in-memory run records by default. Pass `subagents: { enabled: false }` to disable delegation. To opt into [worker coordination](../../docs/architecture/tools-skills-mcp.md#subagent-orchestration) with interactive questions and shared findings, use `subagents: { managedDelegation: true, coordination: true }` with the direct tools available.

Writable workers can edit the shared workspace. Isolated execution requires a worktree pool and a supported sandbox. Desktop [turn policy](../../src/main/ai/session/agent-policy.ts) resolves `sandboxMode` and `approvalMode` independently. The headless `policy.approval` option determines how the host answers approval requests.

## Session lifecycle

Each user input starts a turn. Retrying keeps the turn ID and creates a run with a new ID. Each step records one model response and its ordered tool calls. Use `session.history.messages()` for replay or initialize a new session with `storage: { messages }` to copy trusted history. `session.history.tree` exposes navigation, and `session.workspace` owns file checkpoints.

- Run one `prompt()` at a time. `steer()` supplies a correction at a step boundary. `followUp()` queues a new turn. `PromptResult` combines steps, traces, usage and events across the processed turns, with text from the last one. Check `aborted` before consuming text. Use `subscribe()` to retain events even if the prompt rejects.
- `tools.list()` previews tools until the first registry sync, then reads the synchronized list. Cached model declarations may still include disabled tools. Authorization runs on each call.
- `abort()` and the prompt signal also cancel during the initial store flush. `steer()` synchronously rejects blank, oversized and over-limit corrections. Rejected corrections never carry over to a later prompt. Await `session.abort()` before sending again.
- A trusted synchronous `validateResponse(text)` returns `null` on success or a format issue for one text-only correction if budget remains. A second failure rejects the prompt. Keep hidden grading rules outside this callback.
- [Session history](src/session/memory-session-store.ts) lives in memory by default. Set `storage.sessionFile` for a [JSONL tree](src/session/jsonl-session-store.ts). While idle, `history.branch()` changes the replay path, `history.compact()` summarizes history, and `workspace.checkpoint()` pairs the current leaf with an optional [workspace snapshot](src/workspace/snapshot.ts). `workspace.rewind()` can overwrite files. Checkpoints are local to that live session. `history.tree` provides read-only navigation. Editing a returned entry leaves replay history unchanged.
- On desktop, the [SQLite store](../../src/main/ai/session/sqlite-session-store.ts) records intent before dispatch, start before side effects and settlement before publication. An interrupted start with an unknown outcome blocks retry and compaction until [reconciliation](../../src/main/ai/session/journal/tool-journal-reconcile.ts).

## Connect MCP tools

Supply `mcp` to a full workspace session. [Tool wiring](src/runtime/turn/tool-wiring.ts) uses the saved catalog for discovery. An external call still requires policy checks and approval. See [desktop setup and limits](../../docs/architecture/session-runtime.md#mcp), [tools, skills and MCP](../../docs/architecture/tools-skills-mcp.md) and [context and memory](../../docs/architecture/context-and-memory.md).

## Verification

Run `pnpm --filter @mico/coding-agent test` and `pnpm --filter @mico/coding-agent typecheck`. For changes affecting test hosts, also check [evaluation and verification](../../docs/architecture/evaluation-and-verification.md).
