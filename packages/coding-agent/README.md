# @mico/coding-agent

[简体中文](README.zh-CN.md) · [Architecture & walkthroughs](../../docs/harness-architecture.md) · [Execution guide](../../docs/agent-harness.md) · [Evaluation](../../docs/harness-evaluation.md)

Progressive Node coding agent harnesses over [`@mico/agent-core`](../agent-core/README.md) and [`@mico/ai-providers`](../ai-providers/README.md). See [harness-architecture.md](../../docs/harness-architecture.md) for code walkthroughs and layer seams, and [harness-evaluation.md](../../docs/harness-evaluation.md) for empirical baselines and rejected approaches.

## Entry points

| Export | Level | Role |
| --- | --- | --- |
| `createMinimalHarness` | L2 | 4-tool minimal loop (`Read`, `Write`, `Edit`, `Bash`), lean prompt, in-memory `SessionTree`, zero ambient disk discovery |
| `createWorkspaceHarness` | L3 | Persistent `SessionTree` / `JsonlSessionStore`, `defineExtension`, `branch()`, `label()`, `checkpointWorkspace()` / `rewindWorkspace()`, `AGENTS.md` / skills discovery, cut-point `compact()` & mid-turn `autoCompaction` |
| `CodingAgent` | L4 | Durable multi-session host over `SessionStore` (`InMemorySessionStore` or desktop SQLite), approvals, memory, steering, research workers, MCP, shutdown drain |
| `createTestHarness` | L5 | Isolated temp workspace + `createFauxChatProvider` with event, trace, and cache-usage capture for zero-network unit tests |

## Harness, tool, and extension contracts

- **L2/L3 composition & trust boundaries**: Both `createMinimalHarness` and `createWorkspaceHarness` compose L1 `createAgentController` via `AgentHistoryPort`, select tools via `toolProfile` (`'minimal' | 'read-only' | 'standard' | 'full'`) / `setActiveTools()` / pluggable `WorkspaceOperations`, and assemble rules via `buildSystemPrompt`. **Trust gate**: untrusted repo `AGENTS.md` guidance, workspace snapshots, and skill summaries MUST stay `role: 'user'` via `buildAttributedContextMessages` — never system role.
- **Tools & mutations**: `withFileMutationQueue` serializes same-path mutations; `Edit` supports atomic `additional_edits`, mismatch snippets, and syntax checks (`.json`/`.js`/`.mjs`/`.cjs`); `Bash` uses tail-biased (25/75) truncation, ANSI stripping, detached Unix process-group kill, `classifyBashCommandIntent` risk notices, and opt-in macOS Seatbelt containment; `Grep` uses `--max-columns 500`. Protected paths (`AGENTS.md`, `.husky`, `.github`, `.cursor`, `.npmrc`, `.envrc`, skill roots; NFKC-normalized) require write approval even in `acceptEdits`, with post-approval `target.revalidate()`.
- **Extensions (`ExtensionRunner`)**: 9 hooks (`onBeforeTurn`, `onAfterTurn`, `onBeforeModelStep` incl. per-step `thinkingEffort`, `onAfterModelStep`, `onTransformContext`, `onToolCall`, `onToolResult`, `onBeforeCompact`, `onAfterCompact`) adapt to `ToolRegistry` via `toToolInterceptors()`. **Fail-closed gate**: any thrown error or `hookTimeoutMs` timeout in `onToolCall` blocks execution; extensions can narrow (`block`, `ask`, `modify`) but never bypass permissions, `rememberDenials`, or desktop approvals.
- **Frontier middleware & Paired A/B evals**: `createFrontierHarnessExtensions()` bundles `LocalContextSnapshot` (BFS + outlines), `EditFeedbackAndBreaker`, `VerificationGate` (Edit-Voids-Verdicts + pipe exit-code guard + stall/oscillation/read-drift + `verifyCitations` + `TimeBudget`), optional `createReasoningSandwichExtension`, and diff-first L3 `SpecCritic`. `@mico/coding-agent/eval` (`pnpm eval`) runs negative controls, `paired-ab`, `long-horizon-cache`, and 5-turn `compaction-cliff` with Change Hygiene, `luckyPass`, blocked-pair isolation, Step-2+ PCHR, and `pass@k`/`pass^k` ([harness-evaluation.md](../../docs/harness-evaluation.md#paired-ab-harness-evaluation)).
- **Compaction**: L3 and L4 `SessionCompactor` share `generateCompactionSummary` (`src/context/compaction-summarizer.ts`) with hot-cache prefix reuse (`toolChoice: 'none'` + bounded `thinkingEffort`, cold JSONL fallback), user-only `<pinned-constraints>`, `findSafeCutPoint`, and cumulative `<read-files>` / `<modified-files>`. `TurnObservations.latchBudget` keeps shortened previews monotonic; `RecordTaskProgress` stamps SHA-256 `dependencies` for PlanFence staleness checks.

## Durable host (`CodingAgent`) invariants and traps

- **Required options**: `runtime` (`SessionStore`), `models` (`SessionModels`), and `requestApproval` (scoped to owner/session/request; must honor cancellation). Keep one `CodingAgent` instance across turns so `abortTurn`, `steerTurn`, and `compact` address active work.
- **Defaults & shutdown**: `turn-context.ts` defaults `cacheRetention` to `'short'` (pass `'none'` to disable) and sets `collectPerformanceMetrics = true`. **Shutdown order**: `beginShutdown()` -> save pending drafts -> `drain()` before closing storage.
- **Budgets & memory**: `applicationInputBudgetTokens` defaults to `48,000`; setting `false` disables admission/step budgets ONLY — tool allowances, dedup, and `maxSummaryChars` (`20,000`) still apply. `memories.openContext({ projectId })` MUST bind to registered `projectId` or user scope, verify revisions against latest stored state, require approval in both modes, and emit receipts only after persistence.
- **Steering & handoffs**: Reuse client `id` on `steerTurn` retries; `applied` means included in prepared input only (not delivery or model compliance); unapplied steering/follow-ups stay out of replay. **Trap**: omitting `TurnRunHandle.turnContextEnd` places fresh workspace context *after* replayed steps/corrections. `checkpointTaskProgress` retires once a later correction applies.

## Inspect evidence under input pressure

`SearchSkills` and `LoadSkill` keep skill bodies out of the initial prompt. `ReadToolResult` reads bounded UTF-16 slices (`offset`, `find`) from historical tool outputs without re-executing tools or reflecting later disk edits (handles expire once their source leaves replay). Context measurements report `shortenedToolResults` and `archivedToolInputs`.

## Connect MCP tools

Provide `mcp` (`McpToolSource`) for registered project sessions. `snapshot()` reads cached metadata and NEVER launches servers during turn setup. `SearchMcpTools` returns bounded pages (32 KiB cap). `CallMcpTool` caps arguments at 16 KiB and requires **separate approval per call in both permission modes**. Host `call(args, signal)` MUST recheck that the tool is enabled and matches approved server identity and schema. Treat server output as untrusted data (32 KiB JSON envelope); inspect partial external effects before retrying.

## Contracts and verification

`@mico/coding-agent` targets Node; renderer and preload code MUST import only environment-neutral `@mico/coding-agent/contracts`. Verify from root with `pnpm --filter @mico/coding-agent test`, `pnpm --filter @mico/coding-agent typecheck`, and `pnpm --filter @mico/coding-agent test:coverage`.
