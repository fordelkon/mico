# @mico/coding-agent

[简体中文](README.zh-CN.md) · [Layered harness](../../docs/architecture/layered-harness.md) · [Session runtime](../../docs/architecture/session-runtime.md) · [Interactive map](../../docs/diagrams/mico-coding-agent.html)

The Node runtime coordinates model calls, workspace tools, approval, context and compaction. Desktop and headless sessions share [`CodingAgent`](src/runtime/coding-agent.ts) and the [model loop](../agent-core/README.md). Their stores and approval handlers differ. Renderer and preload use [`@mico/protocol`](../protocol/src/index.ts) for shared types and values.

## Entry points

| Need | Public entry | Host responsibilities |
| --- | --- | --- |
| One headless session | [`createAgentSession`](src/presets/create-agent-session.ts) from `@mico/coding-agent` | Supply a provider and `cwd` (or `null`). Opt into discovery and persistence. Call `dispose()`. |
| A desktop or multi-session host | `CodingAgent` from `@mico/coding-agent` | Supply a [`SessionStore`](src/ports/index.ts), models, approvals and lifecycle. See [SessionHost](../../src/main/ai/session/session-host.ts). |
| A scripted test workspace | [`createTestHarness`](../eval/src/test-harness.ts) from `@mico/eval` | Provide trusted fixtures and scripted responses. The test helper defaults to auto-approval. Call `cleanup()`. |

The [package root](src/index.ts) exports the session factory and types. The [internal host](src/runtime/agent-host.ts) adapts `CodingAgent` to the promise-based `AgentSession` interface. The separate [auto-classifier](src/governance/policy/auto-classifier/index.ts) entry is `@mico/coding-agent/auto-classifier`.

## Run a headless session

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createAgentSession } from '@mico/coding-agent'

export async function locateCI(provider: ChatProvider, cwd: string) {
  const session = await createAgentSession({
    provider,
    cwd,
    toolProfile: 'read-only',
    discoverGuidance: true,
    approval: 'deny-all',
    maxSteps: 6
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

`createAgentSession` defaults to `approval: 'deny-all'`. This declines requests that reach the approval handler. Ordinary reads can still run. Choose a narrower [tool profile](src/runtime/workspace-tools.ts) to limit which built-ins are available.

- With a workspace, `minimal` (the default) offers Read, Write, Edit and Bash. `read-only` offers Read, Glob and Grep. `standard` combines both sets. `full` adds tools as their required services become available.
- `promptPreset` defaults to `minimal`. `discoverGuidance` and `discoverSkills` both default to `false`, independently of the profile. Observation handles default on for `full`. Set `autoCompaction` explicitly to enable automatic summaries.
- `includeTools` filters built-ins before custom tools merge by name. `excludeTools` also filters the merged tools. [`setActiveTools()`](src/tools/active-tools.ts) can restrict execution while retaining cached declarations. Review extension and custom tools when restricting capabilities.

## Code execution and subagents

A `full` workspace session defaults to `codeMode: 'hybrid'`, offering [`RunCode`](src/tools/code-mode/run-code-tool.ts) alongside ordinary tools. `off` removes `RunCode`. With `RunCode` enabled, `code-only` limits the outer tools to it and any available `ReadToolResult` and `FoldContext`. The [nested runner](src/tools/execution/nested-runner.ts) still checks inner calls. Changing which tools are displayed grants no additional permissions.

The [coordinator](src/agents/orchestration/coordinator.ts) provides `SpawnAgent`, `SendAgent`, `WaitAgents` and `StopAgent`. Full headless sessions use in-memory run records by default. Pass `subagents: { enabled: false }` to disable delegation. Writable work also requires worktree isolation, file leases and a supported sandbox. Desktop [turn policy](../../src/main/ai/session/agent-policy.ts) resolves `sandboxMode` and `approvalMode` independently. The headless `approval` option determines how the host answers approval requests.

## Session lifecycle

- Run one `prompt()` at a time. `steer()` supplies a correction at a step boundary. `followUp()` queues a new turn. The result combines steps, traces, usage and events across the processed turns, with text from the last one. Check `aborted` before consuming text. Use `subscribe()` to retain events even if the prompt rejects.
- `abort()` and the prompt signal also cancel during the initial store flush. `steer()` synchronously rejects blank, oversized and over-limit corrections. Rejected corrections never carry over to a later prompt.
- A trusted synchronous `validateResponse(text)` returns `null` on success or a format issue for one text-only correction if budget remains. A second failure rejects the prompt. Keep hidden grading rules outside this callback.
- [Session history](src/session/memory-session-store.ts) lives in memory by default. Set `sessionFile` for a [JSONL tree](src/session/jsonl-session-store.ts). While idle, `branch()` changes the replay path, `compact()` summarizes history, and `checkpointWorkspace()` pairs the current leaf with an optional [workspace snapshot](src/workspace/snapshot.ts). `rewindWorkspace()` can overwrite files. Checkpoints are local to that live session.
- On desktop, the [SQLite store](../../src/main/ai/session/sqlite-session-store.ts) records intent before dispatch, start before side effects and settlement before publication. An interrupted start with an unknown outcome blocks retry and compaction until [reconciliation](../../src/main/ai/session/journal/tool-journal-reconcile.ts).

## Connect MCP tools

Supply `mcp` to a full workspace session. [Tool wiring](src/runtime/turn/tool-wiring.ts) uses the saved catalog for discovery. An external call still requires policy checks and approval. See [desktop setup and limits](../../docs/architecture/session-runtime.md#mcp), [tools, skills and MCP](../../docs/architecture/tools-skills-mcp.md) and [context and memory](../../docs/architecture/context-and-memory.md).

## Verification

Run `pnpm --filter @mico/coding-agent test` and `pnpm --filter @mico/coding-agent typecheck`. For changes affecting test hosts, also check [evaluation and verification](../../docs/architecture/evaluation-and-verification.md).
