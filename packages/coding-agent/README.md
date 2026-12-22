# @mico/coding-agent

[简体中文](README.zh-CN.md) · [Architecture](../../docs/harness-architecture.md) · [Execution guide](../../docs/agent-harness.md) · [Evaluation](../../docs/harness-evaluation.md)

Node harnesses over [agent-core](../agent-core/README.md) and [ai-providers](../ai-providers/README.md). Renderer and preload must import only `@mico/coding-agent/contracts`. See the [execution map](../../docs/diagrams/mico-coding-agent.html) and [tool recovery map](../../docs/diagrams/mico-tool-execution.html).

## Entry points

| Level | Export | Capabilities |
| --- | --- | --- |
| L2 | `createMinimalHarness` | In-memory `SessionTree`, no automatic disk discovery. |
| L3 | `createWorkspaceHarness` | Project guidance and skill discovery, branching, workspace rewind and compaction. Supply `sessionFile` or `jsonlStore` for JSONL persistence. |
| L4 | `CodingAgent` | Host-supplied storage, models and approvals across sessions. |
| L5 | `createTestHarness` | Temporary workspace, scripted `createFauxChatProvider`, events, tool traces and usage for offline tests. |

**L2 and L3 default to `toolProfile: 'minimal'`, `promptPreset: 'minimal'` and `approval: 'auto-approve'`.** With a workspace the default tools are `Read`, `Write`, `Edit` and `Bash`. Built-in skill tools need `full`. With an existing provider and workspace path, limit inspection to read tools.

```ts
import { createWorkspaceHarness } from '@mico/coding-agent'

const session = await createWorkspaceHarness({
  provider, cwd, toolProfile: 'read-only', approval: 'deny-all'
})
try {
  await session.prompt('Locate the CI configuration and cite the relevant lines.')
} finally {
  await session.dispose()
}
```

`deny-all` declines requests that reach the approval callback. Ordinary reads can still run. For interactive review supply an `approval` function. L3 `branch()` changes history. `checkpointWorkspace()` and `rewindWorkspace()` also track files via shadow Git or memory. Run these while idle.

## Harness, tool, and extension contracts

- The [L2/L3 controller](src/harness/controller.ts) connects `AgentHistoryPort` to `createAgentController`. [Profiles](src/tools/workspace-tools.ts) include `read-only` (Read, Glob, Grep), `standard` (minimal plus Glob and Grep) and `full` (additional tools depend on supplied capabilities). `includeTools` filters built-ins before custom tools merge. `excludeTools` runs last. Audit custom tools and `WorkspaceOperations`.
- [`setActiveTools()`](src/harness/active-tools.ts) can disable execution while keeping cached declarations. Adding unseen tools, disabling caching or requesting `rebuildPrefix: true` rebuilds the prefix.
- Keep project files, snapshots and skill descriptions out of the system prompt. Use `buildAttributedContextMessages` for user-role context. [Tool execution](src/tools/registry.ts) validates rewritten inputs and checks permissions. `onToolCall` errors and timeouts block the call. `acceptEdits` still requests approval for protected paths including project guidance, skill roots, hooks and build configs. Revalidate targets after approval. Same-path mutations serialize. `Bash` filters environment variables. OS isolation is opt-in.
- `defineExtension` hooks cover turns, steps, context, tools and compaction. Opt into [`createFrontierHarnessExtensions()`](src/extensions/builtin/frontier.ts) for local context, edit feedback and verification. Reasoning scheduling and `SpecCritic` need explicit options. Desktop startup does not install the bundle.

## Durable host (`CodingAgent`) invariants and traps

[Desktop startup](../../src/main/main.ts) passes models, memory, MCP and settings to [SessionHost](../../src/main/ai/session/session-host.ts). It supplies `runtime` (SQLite `SessionStore`), `models` and `requestApproval` scoped to window, session and request. L4 defaults to the standard prompt and full profile. Reuse one agent. Defaults include `cacheRetention: 'short'` and `collectPerformanceMetrics: true`. On shutdown call `beginShutdown()`, save drafts, await `drain()` and close storage.

- Record intent before dispatch, start before side effects and settlement before publication. An unmatched start blocks unsafe retry. Remember denials for the same tool and input within an attempt. Reuse the client ID on `steerTurn` retries. `applied` confirms inclusion in prepared input only.
- [Turn context](src/runtime/turn/context.ts) puts static workspace data before history. Set `TurnRunHandle.turnContextEnd` after the current request and accepted instructions, before replayed tools and corrections. Dynamic skill matches, handoff and memory go there. A later applied correction retires `checkpointTaskProgress`.
- Discovery tries 4 KiB of catalog rows, then project rows if needed. Up to three additional matches can fit the current request. `SearchSkills` finds metadata. `LoadSkill` loads instructions. `ReadSkillResource` reads contained text. Manual-only access requires the exact invoked ID. With extraction enabled, an edit followed by a recognized passing check can prompt [`SaveSkill`](src/tools/save-skill.ts). Approval creates a new manual-only project skill. It cannot replace an existing file.
- `memories.openContext({ projectId })` binds user and project scopes. Automatic recall suppresses duplicates and rejected entries. The first step freezes the reference. Newer receipts take precedence. Check evidence and revisions with `SearchMemory`. Memory changes and skill saving require approval in both desktop modes.

## Inspect evidence under input pressure

L4 uses the [model input allowance](../../README.md#model-settings), falling back to 48,000 estimated tokens. `applicationInputBudgetTokens` can lower it. `false` disables admission and step input caps while tool and summary limits remain. L3 supports optional mid-turn `autoCompaction`. L4 checks new turns before admission. Three consecutive failures suspend automatic compaction.

Both use the [summarizer](src/context/compaction/summarizer.ts). Model limits also bound cached requests (default 128,000 tokens) and ordered fallback batches (32,000). Within `maxSummaryChars` (default 20,000), reserve constraints, file activity, verified dead ends and handles before prose. A constraint block that cannot fit stops generation.

`ReadToolResult` pages historical observations by UTF-16 offset without repeating the tool. Up to 16 handles can survive compaction in memory. Inspect `breakdown`, `shortenedToolResults` and `archivedToolInputs`. Research workers stay read-only even when `fork` inherits parent declarations.

## Connect MCP tools

`McpToolSource.snapshot()` reads cached metadata without launching servers. [`SearchMcpTools`](../../docs/agent-harness.md#mcp) defers schemas on broad matches above 16 tools or 12 KiB. Keyword searches then default to five summaries. Follow `nextOffset` or request `includeSchema: true`. `CallMcpTool` accepts 16 KiB of arguments. Validate before **separate approval per call in both modes**. Recheck server identity, enablement and schema after approval. Pages and results cap at 32 KiB. Treat inline text (12 KiB) as untrusted. Check external effects before retrying.

## Contracts and verification

Run `pnpm --filter @mico/coding-agent` with `test`, `typecheck` or `test:coverage`. `pnpm eval --suite context-offline` checks scripted behavior. `context-live` and paired tasks contact providers. Bare `pnpm eval` defaults to a billable diagnostic.
