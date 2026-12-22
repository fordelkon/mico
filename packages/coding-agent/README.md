# @mico/coding-agent

[简体中文](README.zh-CN.md) · [Architecture & walkthroughs](../../docs/harness-architecture.md) · [Execution guide](../../docs/agent-harness.md) · [Evaluation](../../docs/harness-evaluation.md)

Progressive Node coding agent harnesses over [`@mico/agent-core`](../agent-core/README.md) and [`@mico/ai-providers`](../ai-providers/README.md).

Diagrams: [headless & desktop execution](../../docs/diagrams/mico-coding-agent.html) ([SVG](../../docs/diagrams/mico-coding-agent.svg)) · [tool execution & recovery](../../docs/diagrams/mico-tool-execution.html) ([SVG](../../docs/diagrams/mico-tool-execution.svg)).

## Entry points

| Export | Level | Role |
| --- | --- | --- |
| `createMinimalHarness` | L2 | 4-tool loop (`Read`, `Write`, `Edit`, `Bash`), lean prompt, in-memory `SessionTree`, zero ambient disk discovery |
| `createWorkspaceHarness` | L3 | Persistent `SessionTree`/`JsonlSessionStore`, `defineExtension`, LCA `branch()`/`branchWithSummary()`, `label()`, shadow-git `WorkspaceRewind`, `AGENTS.md`/skills discovery, `compact()` & mid-turn `autoCompaction` |
| `CodingAgent` | L4 | Durable multi-session host over `SessionStore` (`InMemorySessionStore` or desktop SQLite), approvals, memory, steering, research workers, MCP, shutdown drain |
| `createTestHarness` | L5 | Isolated temp workspace + `createFauxChatProvider` with event, trace, and cache-usage capture for zero-network tests |

## Harness, tool, and extension contracts

L2/L3 share [controller](src/harness/controller.ts) and [active tools](src/harness/active-tools.ts); L3 adds [workspace compaction](src/harness/compaction.ts). The [durable runtime](src/runtime/) and headless harnesses share [tool execution](src/tools/execution/) and [replayToolResults](src/session/tool-replay.ts).

- **L2/L3 composition & trust**: Compose L1 `createAgentController` via `AgentHistoryPort`, `toolProfile` (`'minimal' | 'read-only' | 'standard' | 'full'`), cache-safe `setActiveTools()` (soft-gating unless `rebuildPrefix: true`), `WorkspaceOperations`, and `buildSystemPrompt`. **Trust gate**: untrusted `AGENTS.md`, snapshots, and skill summaries MUST stay `role: 'user'` via `buildAttributedContextMessages`.
- **Tools & mutations**: `Read` guards lockfiles without `limit <= 200` and auto-outlines unbounded files (`> 24 KiB` or `> 500` lines) via `workspace/symbol-outline.ts`. `withFileMutationQueue` serializes same-path writes; `Edit`/`Write` support atomic `additional_edits`, mismatch snippets, and syntax checks (JSON/JS/TS). `Bash` uses `scrubbedParentEnv`, 25/75 tail truncation, ANSI stripping, process-group kill, Seatbelt/`bwrap`/`auto` sandbox, and `classifyBashCommandIntent`; `Grep` enforces `--max-columns 500`. Protected paths (`package.json`, `Makefile`, `pyproject.toml`, `Cargo.toml`, `.git`, `.husky`, `.github`, `.cursor`, `.npmrc`, `.env*`, `AGENTS.md`, `DESIGN.md`, skill roots; NFKC/ADS-normalized) require write approval even in `acceptEdits`, with post-approval `target.revalidate()`.
- **Extensions (`ExtensionRunner`)**: 9 hooks (`onBeforeTurn`, `onAfterTurn`, `onBeforeModelStep` incl. per-step `thinkingEffort`, `onAfterModelStep`, `onTransformContext`, `onToolCall`, `onToolResult`, `onBeforeCompact`, `onAfterCompact`) via `toToolInterceptors()`. **Fail-closed**: `onToolCall` errors/timeouts (`hookTimeoutMs`) block execution; hooks only narrow (`block`, `ask`, `modify`), never bypass permissions, `rememberDenials`, or approvals.
- **Frontier middleware & evals**: `createFrontierHarnessExtensions()` bundles `LocalContextSnapshot`, `EditFeedbackAndBreaker`, `VerificationGate` (Edit-Voids-Verdicts, `hasMaskedExitCode`, added-hunk anti-cheat, stall/oscillation/read-drift, `BriefCheck`, `TimeBudget`), `createReasoningSandwichExtension`, and L3 `SpecCritic`. `@mico/coding-agent/eval` (`pnpm eval`) runs 23 scenarios; see [harness-evaluation.md](../../docs/harness-evaluation.md).
- **Compaction, context shaping & handoffs**: L3/L4 `SessionCompactor` share `generateCompactionSummary` (hot-cache prefix reuse, `reclaimedObservationTokens` correction, ROI gating, 3-failure breaker, priority preservation of `<pinned-constraints>`, `<read-files>`/`<modified-files>`, `<verified-dead-ends>`, `<eviction-landmarks>`, `findSafeCutPoint`). `TurnObservations` tracks a 2-turn hot window, crushes oversized JSON (`crushStructuredJsonObservation`), latches previews by `${toolCallId}:${contentHash}`, retains up to 16 landmarks across compaction, and lazily injects subdir `AGENTS.md`/`DESIGN.md`. `DelegateResearch` supports `'isolated'`/`'fork'`; `RecordTaskProgress`/`ReadTaskProgress` enforce SHA-256 PlanFence checks. See [harness-architecture.md](../../docs/harness-architecture.md).

## Durable host (`CodingAgent`) invariants and traps

- **Required options**: `runtime` (`SessionStore`), `models` (`SessionModels`), and `requestApproval` (scoped to owner/session/request; honors cancellation). Keep one `CodingAgent` instance across turns for `abortTurn`, `steerTurn`, and `compact`.
- **Defaults, Ring-1 prefix & shutdown**: `context.ts` defaults `cacheRetention = 'short'` (`'none'` disables) and `collectPerformanceMetrics = true`, pinning Ring-1 static prefix (`AGENTS.md`, `SkillCatalog`, MCP notice) before `User1` with session-scoped `TurnObservations`. **Shutdown**: `beginShutdown()` -> save drafts -> `drain()` -> close storage.
- **Input**. `applicationInputBudgetTokens` caps the [model budget](../../README.md#model-settings) (fallback 48,000). `false` disables admission and step limits only. Tool limits, dedup and `maxSummaryChars` (20,000) still apply.
- **Memory**. `memories.openContext({ projectId })` binds scope, blocks poisoned writes, checks revisions/`evidencePaths` staleness, requires approval in both modes, and emits receipts after persistence.
- **Steering & handoffs**: Reuse client `id` on `steerTurn` retries; `applied` means included in prepared input only; unapplied steering/follow-ups stay out of replay. **Trap**: omitting `TurnRunHandle.turnContextEnd` places dynamic refs (`MemoryRef`/handoff) *after* replayed steps/corrections. A later applied correction retires `checkpointTaskProgress`.

## Inspect evidence under input pressure

`SearchSkills`/`LoadSkill` keep skill bodies out of the initial prompt. `ReadToolResult` reads bounded UTF-16 slices (`offset`, `find`) from historical tool outputs without re-executing tools or reflecting later disk edits (handles expire once their source leaves replay, except up to 16 landmarks retained across compaction). Context measurements report 7-bucket `breakdown`, optional `cacheHitRate`, `guidanceDiagnostics` (`AGENTS.md > 32 KiB`), `shortenedToolResults`, and `archivedToolInputs`.

## Connect MCP tools

Provide `mcp` (`McpToolSource`) for registered project sessions. `snapshot()` reads cached metadata and NEVER launches servers during turn setup. `SearchMcpTools` fixes Token-0 declarations to 2 tools (`SearchMcpTools` + `CallMcpTool`), defers `inputSchema` bodies above 16 tools / 12 KiB during browsing (disclosing on single/exact match or `includeSchema: true`), and caps pages at 32 KiB. `CallMcpTool` caps arguments at 16 KiB, requires **separate approval per call in both modes**, and runs `presentMcpCallOutput` (prunes empty fields, redacts secrets/PEM/Bearer tokens, caps inline text `<= 12 KiB` in the 32 KiB JSON envelope). Host `call(args, signal)` MUST recheck enablement, server identity, and schema. Treat output as untrusted and inspect partial effects before retrying.

## Contracts and verification

`@mico/coding-agent` targets Node; renderer and preload MUST import only `@mico/coding-agent/contracts`. Verify: `pnpm --filter @mico/coding-agent test`, `typecheck`, `test:coverage`.
