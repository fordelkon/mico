# @mico/coding-agent

[简体中文](README.zh-CN.md) · [Architecture](../../docs/architecture/layered-harness.md) · [Session runtime](../../docs/architecture/session-runtime.md) · [Evaluation](../../docs/architecture/evaluation-and-verification.md)

Node harnesses over [agent-core](../agent-core/README.md) and [ai-providers](../ai-providers/README.md). Renderer/preload must import only `@mico/coding-agent/contracts`. See [execution](../../docs/diagrams/mico-coding-agent.html), [tool recovery](../../docs/diagrams/mico-tool-execution.html), [context & memory](../../docs/architecture/context-and-memory.md), and [tools & MCP](../../docs/architecture/tools-skills-mcp.md).

## Entry points

| Level | Export | Capabilities |
| --- | --- | --- |
| L2 | `createMinimalHarness` | In-memory `SessionTree`, no automatic disk discovery. |
| L3 | `createWorkspaceHarness` | Guidance/skill discovery, branching, shadow-Git/memory rewind, compaction (`sessionFile`/`jsonlStore` for JSONL). |
| L4 | `CodingAgent` | Host MVCC SQLite storage, models, memory, MCP, and approvals across sessions. |
| L5 | `createTestHarness` | Temp workspace, scripted `createFauxChatProvider`, events, traces, and usage. |

**L2/L3 default to `toolProfile: 'minimal'`, `promptPreset: 'minimal'`, `approval: 'auto-approve'`** (`Read`, `Write`, `Edit`, `Bash`). Built-in skill/memory/fold tools require `full`.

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

`deny-all` declines approval callbacks (ordinary reads still run). Call `branch()`, `checkpointWorkspace()`, and `rewindWorkspace()` while idle.

## Harness, tool, and extension contracts

- [Controller](src/harness/controller.ts) plugs `AgentHistoryPort` into `createAgentController`. [Profiles](src/tools/workspace-tools.ts): `read-only`, `minimal`, `standard` (+ `Glob`/`Grep`), `full`. `includeTools` filters built-ins before custom merge; `excludeTools` runs last. [`setActiveTools()`](src/harness/active-tools.ts) blocks execution while keeping cached declarations unless `rebuildPrefix: true` or unseen tools arrive.
- Keep files, snapshots, and skill/MCP metadata out of the system prompt (`buildAttributedContextMessages`). [Registry](src/tools/registry.ts) validates rewritten inputs, enforces [path policy](src/tools/path-policy.ts), revalidates post-approval, and serializes same-path writes. `onToolCall` errors/timeouts fail closed; `acceptEdits` still prompts on protected paths. `Bash` filters env vars, supports OS sandboxing, and pre-spills 512 KiB ANSI-stripped output to CAS.
- [`Read`](src/tools/filesystem/read-tool.ts) guards 8 lockfiles (`limit <= 200` or `Grep`) and emits JumpTable outlines across **29 extensions** ([`symbol-outline.ts`](src/workspace/symbol-outline.ts)) on unbounded reads. [`DelegateResearch`](src/tools/delegate-research-tool.ts) enforces Premise-Guard (`[checked:]`/`[memory:]`/`[hypothesis]`, `Premise Verdicts:`) and KV-cache `fork` mode while staying read-only.
- `defineExtension` hooks cover turns, steps, context, tools, and compaction; [`createFrontierHarnessExtensions()`](src/extensions/builtin/frontier.ts) is opt-in.

## Durable host (`CodingAgent`) invariants and traps

[Desktop startup](../../src/main/main.ts) wires MVCC SQLite (`sessions.db`, `memory.db`, `catalog.db`) into [SessionHost](../../src/main/ai/session/session-host.ts). L4 defaults: `promptPreset: 'standard'`, `toolProfile: 'full'`, `cacheRetention: 'short'`, `collectPerformanceMetrics: true`. Shutdown: `beginShutdown()` → flush drafts → `drain()` → close stores.

- Record intent before dispatch, start before side effects, settlement before publish. Interrupted `started` rows enter `unknown_pending_reconcile` and block retry/compaction until `reconcileToolExecution`. Reuse client IDs on `steerTurn`; `applied` confirms prepared-input inclusion only.
- [Turn context](src/runtime/turn/context.ts) anchors Ring-1 (root guidance + 32 KiB diagnostic, L0 `mcpServerMap`, L0 `SkillCatalog`) before history, quarantines `<session-constraints>`, latches scoped `AGENTS.md`/`DESIGN.md` safely, and keeps transient errors out of Ring-1. Set `turnContextEnd` before replayed tools/corrections.
- Skills use stat-gate caching, [`skills/lint`](src/skills/lint.ts) (6 rules + 0.45 collision), [`skills/trust`](src/skills/trust.ts) (`SAFE`/`CAUTION`/`UNSAFE`/`REJECT`; `REJECT` auto-disables model invocation), and [`hybrid-bm25`](src/search/hybrid-bm25.ts) (`SearchSkills` facets, `LoadSkill` applicability gate). [`SaveSkill`](src/tools/save-skill.ts) runs 4 gates and creates manual-only `.agents/skills/learned-<name>/SKILL.md` exclusively.
- Memory uses bi-temporal MVCC `memory.db` (10k/scope), 4-slot TypeRetrieve + `taskPhase` + `hybrid-bm25`, 6-state evidence verification, `forFilePath` hints on `Read`/`Edit`, taint hardening, and PlanFence v2 (`#symbol` + `memoryDependencies`). Memory writes and `SaveSkill` always require approval.

## Inspect evidence under input pressure

L4 uses [model window](../../README.md#model-settings) (48k fallback) + EMA calibration (`[0.6, 1.8]`); `applicationInputBudgetTokens: false` disables input caps while keeping tool/summary limits. During turns, [`provider-input.ts`](src/context/provider-input.ts) runs 4 stages: (1) ingest caps + [`smart-crusher`](src/context/smart-crusher.ts) & [`log-crusher`](src/context/log-crusher.ts) + dedupe/idle sweep, (2) sawtooth eviction (75%/85%), (3) zero-LLM `snipSupersededExplorations` + `archiveWrites`, (4) [`FoldContext`](src/tools/fold-context-tool.ts).

Compaction ([`summarizer.ts`](src/context/compaction/summarizer.ts)) runs 5-class TypeCompact triage, cache-rebuild ROI gating, a 3-failure breaker, `validateCompactionSummary` false-pass scrubbing, `session_constraints` merge, and `<eviction-landmarks>` (<= 16 handles). Desktop backs `TurnObservations` with durable SQLite CAS + FTS5 (`ObservationBackingStore`); [`ReadToolResult`](src/tools/read-tool-result.ts) supports 4 modes (`query`, `regex`, `lineStart`/`lineEnd`, UTF-16 paging) over local tools, 512 KiB `Bash` pre-spills, archived edits, and spilled MCP outputs.

## Connect MCP tools

`McpToolSource.snapshot()` reads cached metadata (64 servers / 2,048 tools / 16 MiB + `catalog.db` FTS5) offline. [`SearchMcpTools`](../../docs/architecture/session-runtime.md#mcp) uses Hybrid BM25 + facets and defers schemas above 16 tools or 12 KiB. `CallMcpTool` (16 KiB args) requires per-call approval (+ Lethal Trifecta guard), uses 60s warm-TTL fast path for non-destructive tools vs mandatory live revalidation for destructive/cold/dirty/expired calls, and runs the Presenter firewall (redaction → `extract` → 12 KiB inline → CAS spill).

## Contracts and verification

For a headless harness, set `validateResponse(text)` to a trusted synchronous format check. If the terminal text fails, the harness can use one remaining step to request a text-only correction. An unsolicited tool call is blocked even if the provider ignores tool choice. Exhaustion or a second invalid reply rejects the prompt. Both attempts count toward usage and remain visible in events and history. Consume the returned text after checking for cancellation. The default has no validator. Keep hidden grading rules outside this callback.

Run `pnpm --filter @mico/coding-agent` with `test`, `typecheck`, or `test:coverage`. Zero-cost deterministic evals run via `pnpm eval --suite subsystem-offline`, `harness-lint`, and `negative-control` (26 scenarios); `context-live` and bare `pnpm eval` contact billable providers. See [Evaluation and verification](../../docs/architecture/evaluation-and-verification.md) for the 5-layer evaluation stack and `scripts/eval/meta-gate.mjs`.
