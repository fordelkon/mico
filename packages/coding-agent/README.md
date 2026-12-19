# @mico/coding-agent

[简体中文](README.zh-CN.md) · [Architecture & walkthroughs](../../docs/harness-architecture.md) · [Execution guide](../../docs/agent-harness.md) · [Evaluation](../../docs/harness-evaluation.md)

Progressive Node coding agent harnesses over [`@mico/agent-core`](../agent-core/README.md) and [`@mico/ai-providers`](../ai-providers/README.md).

Compare [headless and desktop execution](../../docs/diagrams/mico-coding-agent.html) ([SVG](../../docs/diagrams/mico-coding-agent.svg)). Follow [tool execution and recovery](../../docs/diagrams/mico-tool-execution.html) ([SVG](../../docs/diagrams/mico-tool-execution.svg)) to see why a denied operation and an interrupted operation have different retry rules.

## Entry points

| Export | Level | Role |
| --- | --- | --- |
| `createMinimalHarness` | L2 | 4-tool minimal loop (`Read`, `Write`, `Edit`, `Bash`), lean prompt, in-memory `SessionTree`, zero ambient disk discovery |
| `createWorkspaceHarness` | L3 | Persistent `SessionTree` / `JsonlSessionStore`, `defineExtension`, LCA `branch()`/`branchWithSummary()`, `label()`, shadow-git `WorkspaceRewind` (`checkpointWorkspace()`/`rewindWorkspace()`), `AGENTS.md`/skills discovery, cut-point `compact()` & mid-turn `autoCompaction` |
| `CodingAgent` | L4 | Durable multi-session host over `SessionStore` (`InMemorySessionStore` or desktop SQLite), approvals, memory, steering, research workers, MCP, shutdown drain |
| `createTestHarness` | L5 | Isolated temp workspace + `createFauxChatProvider` with event, trace, and cache-usage capture for zero-network unit tests |

## Harness, tool, and extension contracts

L2 and L3 share the [headless controller](src/harness/controller.ts) and [active tools](src/harness/active-tools.ts). L3 adds [workspace compaction](src/harness/compaction.ts). The [durable runtime](src/runtime/) and headless harnesses share [tool execution](src/tools/execution/). Session hosts use [replayToolResults](src/session/tool-replay.ts) to reconstruct accepted calls from recorded starts and settlements.

- **L2/L3 composition & trust**: L2/L3 compose L1 `createAgentController` via `AgentHistoryPort`, configuring `toolProfile` (`'minimal' | 'read-only' | 'standard' | 'full'`), cache-safe `setActiveTools()` (soft-gating without mutating Token-0 schemas unless `rebuildPrefix: true`), `WorkspaceOperations`, and `buildSystemPrompt`. **Trust gate**: untrusted `AGENTS.md`, snapshots, and skill summaries MUST stay `role: 'user'` via `buildAttributedContextMessages`.
- **Tools & mutations**: Canonical `withFileMutationQueue` (symlink/case-normalized) serializes same-path writes; `Edit`/`Write` support atomic `additional_edits`, mismatch snippets, and syntax checks (`.json`/`.js`/`.mjs`/`.cjs` + Node 22 `.ts`/`.mts`/`.cts`). `Bash` uses `scrubbedParentEnv`, tail-biased (25/75) truncation, ANSI stripping, process-group kill, post-exit pipe idle grace, cross-platform Seatbelt/`bwrap`/`auto` sandbox (runner-vs-denial separation), and hardened `classifyBashCommandIntent` + optional `autoAllowSafeCommands`/`blockDangerousCommands`/`protectSensitiveReads`; `Grep` uses `--max-columns 500`. Protected paths (`package.json`, `Makefile`, `pyproject.toml`, `Cargo.toml`, `.git`, `.husky`, `.github`, `.cursor`, `.npmrc`, `.env*`, `AGENTS.md`, skill roots; NFKC/ADS-normalized) require write approval even in `acceptEdits`, with post-approval `target.revalidate()`.
- **Extensions (`ExtensionRunner`)**: 9 hooks (`onBeforeTurn`, `onAfterTurn`, `onBeforeModelStep` incl. per-step `thinkingEffort`, `onAfterModelStep`, `onTransformContext`, `onToolCall`, `onToolResult`, `onBeforeCompact`, `onAfterCompact`) adapt via `toToolInterceptors()`. **Fail-closed**: `onToolCall` errors/timeouts (`hookTimeoutMs`) block execution; hooks only narrow (`block`, `ask`, `modify`), never bypass permissions, `rememberDenials`, or desktop approvals.
- **Frontier middleware & 19-scenario evals**: `createFrontierHarnessExtensions()` bundles `LocalContextSnapshot` (BFS + outlines), `EditFeedbackAndBreaker`, `VerificationGate` (Edit-Voids-Verdicts incl. direct `node *.test.*` verification + unified `hasMaskedExitCode` + stall/oscillation/read-drift + `verifyCitations` + `TimeBudget`), budget-safe `createReasoningSandwichExtension`, and diff-first L3 `SpecCritic`. `@mico/coding-agent/eval` (`pnpm eval`) runs 19 scenarios (`paired-ab`, `long-horizon-cache`, `compaction-cliff`, `multi-turn-cache`, `security-injection`) with trajectory assertions, Change Hygiene, `luckyPass`, blocked-pair isolation, Step-2+ PCHR, and `pass@k`/`pass^k`.
- **Compaction & handoffs**: L3 and L4 `SessionCompactor` share `generateCompactionSummary` with hot-cache prefix reuse (128K default or model window minus reserve; `toolChoice: 'none'` + bounded `thinkingEffort`, cold 32K JSONL fallback), verified-only `<pinned-constraints>` and `<read-files>`/`<modified-files>` preserved ahead of prose truncation, and `findSafeCutPoint`. Session-scoped `TurnObservations` latches previews monotonically by `${toolCallId}:${contentHash}`; `RecordTaskProgress` stamps SHA-256 `dependencies` and `ReadTaskProgress` runs async PlanFence currency checks.

## Durable host (`CodingAgent`) invariants and traps

- **Required options**: `runtime` (`SessionStore`), `models` (`SessionModels`), and `requestApproval` (scoped to owner/session/request; must honor cancellation). Keep one `CodingAgent` instance across turns so `abortTurn`, `steerTurn`, and `compact` address active work.
- **Defaults, Ring-1 prefix & shutdown**: `context.ts` defaults `cacheRetention = 'short'` (`'none'` to disable) and `collectPerformanceMetrics = true`, pinning Ring-1 static prefix (`AGENTS.md`, `SkillCatalog`, MCP notice) after `System` before `User1` across turns with session-scoped `TurnObservations`. **Shutdown**: `beginShutdown()` -> save drafts -> `drain()` -> close storage.
- **Budgets & memory**: `applicationInputBudgetTokens` defaults to `48,000` (`false` disables admission/step budgets ONLY — tool allowances, dedup, and `maxSummaryChars` `20,000` still apply). `memories.openContext({ projectId })` binds registered `projectId`/user scope, blocks poisoned writes, checks revisions and optional `evidencePaths` staleness, requires approval in both modes, and emits receipts after persistence.
- **Steering & handoffs**: Reuse client `id` on `steerTurn` retries; `applied` means included in prepared input only; unapplied steering/follow-ups stay out of replay. **Trap**: omitting `TurnRunHandle.turnContextEnd` places per-turn dynamic references (`MemoryRef`/handoff) *after* replayed steps/corrections. A later applied correction retires `checkpointTaskProgress`.

## Inspect evidence under input pressure

`SearchSkills` and `LoadSkill` keep skill bodies out of the initial prompt. `ReadToolResult` reads bounded UTF-16 slices (`offset`, `find`) from historical tool outputs without re-executing tools or reflecting later disk edits (handles expire once their source leaves replay). Context measurements report `shortenedToolResults` and `archivedToolInputs`.

## Connect MCP tools

Provide `mcp` (`McpToolSource`) for registered project sessions. `snapshot()` reads cached metadata and NEVER launches servers during turn setup. `SearchMcpTools` caps pages at 32 KiB; `CallMcpTool` caps arguments at 16 KiB and requires **separate approval per call in both modes**. Host `call(args, signal)` MUST recheck enablement, server identity, and schema. Treat output as untrusted (32 KiB JSON envelope) and inspect partial effects before retrying.

## Contracts and verification

`@mico/coding-agent` targets Node; renderer and preload MUST import only `@mico/coding-agent/contracts`. Verify: `pnpm --filter @mico/coding-agent test`, `typecheck`, `test:coverage`.
