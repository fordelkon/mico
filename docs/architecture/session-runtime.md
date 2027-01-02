# How Mico runs a coding session

[简体中文](session-runtime.zh-CN.md) · [Architecture hub](README.md) · [Layered harness](layered-harness.md) · [Interactive map](../diagrams/mico-runtime-workflow.html) · [Evaluation](evaluation-and-verification.md) · [Host integration](../../packages/coding-agent/README.md)

You ask Mico to diagnose a CI failure and leave the files alone. While it reads the logs, you learn that Linux is fixed. Choose **Steer** to narrow the current investigation to Windows. Choose **Queue** to ask for a regression test in a separate turn. If a write is already waiting for approval, **Deny** it separately.

Mico's coding agent harness prepares model requests, executes tools, and records what happened. **A preview on screen, a durable record, and the input to the next model step can differ.** A command can show live output before it finishes. The durable SQLite store can hold a complete tool result while the model receives a crushed summary and a handle to query or page the full observation.

Jump to [steering and queuing](#2-change-direction-during-a-reply) · [skills](#3-what-the-model-sees) · [tools and workers](#4-choose-a-tool-for-the-investigation) · [approval and MCP](#5-authorization-and-external-tools) · [input pressure](#6-what-happens-when-the-input-grows) · [checkpoints](#7-what-a-checkpoint-preserves) · [memory and progress](#8-memory-progress-and-the-journal) · [recovery](#9-streaming-retries-and-recovery) · [run details](#10-inspect-a-run)

## 1. From a message to a model step

A session contains user turns. Retrying a turn starts a new execution attempt. Each attempt can make several model requests, with tool work between them. This walkthrough follows the desktop. [Headless `createAgentSession` calls](../../packages/coding-agent/README.md) use the same turn executor with an in-memory store and optional JSONL history. Desktop leases, recovery screens and window-scoped approvals belong to the Electron host.

[![When is the answer visible, committed or cancelled?](../diagrams/mico-runtime-workflow.svg)](../diagrams/mico-runtime-workflow.html)

*Follow the request through admission, [authorization](#5-authorization-and-external-tools), execution, and settlement. The [Interactive map](../diagrams/mico-runtime-workflow.html) links each stage to its source.*

1. The [composer](../../src/renderer/components/chat/composer/draft/composer-drafts.ts) expands long pastes. The [transport](../../src/renderer/services/ai-transport/electron-chat-transport.ts) subscribes before sending the current message and selections through the [desktop client](../../src/renderer/api/desktop-client.ts) and [preload](../../src/preload/desktop-api.ts) and filters replies by request ID. [Main IPC](../../src/main/ipc/register.ts) verifies the caller and [validates the request](../../src/main/ipc/transport/define-channel.ts) before passing it to [SessionHost](../../src/main/ai/session/host/session-host.ts), which rebuilds history from durable storage. See [Desktop host architecture](desktop-host.md).
2. [CodingAgent](../../packages/coding-agent/src/runtime/coding-agent.ts) coordinates active requests and summaries. [TurnExecutor](../../packages/coding-agent/src/runtime/turn/executor.ts) manages the reply lifecycle and delegates setup to [turn admission](../../packages/coding-agent/src/runtime/turn/admission.ts), which resolves model capabilities and thinking effort, captures workspace context, and checks pending input budget. One session can have one active reply; other sessions continue independently.
3. The [SQLite session store](../../src/main/ai/session/store/sqlite-session-store.ts) opens an MVCC transaction in normalized `sessions.db` ([`0001_mvcc_session_store`](../../src/main/data/sessions/migrations.ts)). [SessionRuns](../../src/main/ai/session/lifecycle/runs.ts) acquires a fenced `run` lease in `session_leases` (`run` / `compaction` / `delete` epochs), pins the latest checkpoint to the turn, records the execution profile, stores message payloads in deduplicated [CAS blob storage](../../src/main/data/sessions/cas-blobs.ts) (`blobs` with gzip >= 2 KiB), and consumes the matching queue head for a follow-up. A model change during setup takes precedence for future turns; a retry reuses the original profile and checkpoint. [Models](../../src/main/ai/models/models.ts) allows a corrected API key but rejects changes to the original model or endpoint. See [Storage and durability](storage-and-durability.md).
4. The [provider factory](../../packages/ai-providers/src/create-provider.ts) repairs history before the selected adapter serializes it. The [model loop](../../packages/agent-core/src/loop/model-loop.ts) collects the [assistant stream](../../packages/agent-core/src/loop/assistant-stream.ts), records the model step into `model_steps`, then [dispatches eligible calls](../../packages/agent-core/src/loop/tool-batch.ts). If the model asks to read A and B together and B finishes first, the desktop journals and displays B immediately while presenting A followed by B to the next model step. On recovery, [tool replay](../../packages/coding-agent/src/session/tool-replay.ts) restores the same order. A separate [title request](../../packages/coding-agent/src/runtime/session/title-generator.ts) names new conversations without affecting the reply.

## 2. Change direction during a reply

| Action | Delivery and persistence |
| --- | --- |
| Keep typing | The text stays in the draft. Switching conversations leaves the running session active. |
| **Steer** | Send a plain-text correction to this attempt. Up to 32 updates per attempt, each up to 8,192 UTF-16 units after trimming. Window, session, request, and client update ID identify the submission; reuse that ID to confirm the same text. |
| **Queue** · Ctrl+Enter or Cmd+Enter | Save a separate plain-text follow-up. Each conversation holds up to 10 items, each up to 65,536 UTF-16 units. Edit, reorder, remove, or pause them. Dispatch uses the selections in effect when sent. |
| **Stop** | Cancel pending approval and signal active work to stop. Wait for settlement before sending again. Check the workspace for effects that may already have occurred. |

A correction moves from `pending` to `applied` or `expired`. Mico waits for the current model step and its tool batch, including any approvals. It includes pending corrections in arrival order, checks the budget, and records application before dispatch. Even a text-only ending can lead to another step. **Applied confirms inclusion in the prepared request.** Delivery can still fail, and the model may ignore a correction. Unused corrections expire with the attempt.

Queued messages stay out of model history until accepted. The live session dispatches the head after a successful reply. Editing holds dispatch; cancellation, failure, or reopening pauses the queue until **Resume queue**. The admission transaction rechecks the head ID and text and removes it atomically with the new turn; an admission failure leaves it queued. Both queue state machines are formally verified by [`SteeringQueue.tla`](../../packages/coding-agent/models/SteeringQueue.tla) and [`FollowUpQueue.tla`](../../packages/coding-agent/models/FollowUpQueue.tla).

[Steering journal](../../src/main/ai/session/journal/steering.ts) · [Queue storage](../../src/main/ai/session/journal/follow-ups.ts) · [Queue dispatch](../../src/renderer/hooks/chat/follow-up-queue.ts)

## 3. What the model sees

The [turn context builder](../../packages/coding-agent/src/runtime/turn/capture.ts) prepares requests in cache-oriented rings so providers reuse a byte-stable prefix whenever inputs remain unchanged. Follow the [context budget map](../diagrams/mico-context-assembly.html) and [Context and memory](context-and-memory.md) for the complete prefix layout.

| Position | What goes there |
| --- | --- |
| **Ring-1 static prefix** (before history) | System policy from [`buildSystemPrompt`](../../packages/coding-agent/src/context/prompt/system-prompt.ts) (`PromptPreset`: `minimal`, `frontier`, or desktop default `standard`), then attributed root project guidance (`AGENTS.override.md`, `AGENTS.md`, or `CLAUDE.md` up to 64 KiB, with a 32 KiB Map-not-Manual bloat diagnostic), L0 `mcpServerMap` (<= 1.5 KiB), project references, and the optional L0 `SkillCatalog` domain map (<= 4 KiB full/project rows, or <= 1 KiB fair water-filling domain cluster fallback). Tool definitions accompany the request; the runtime enforces permissions on every call. |
| **Quarantined constraints** | Durable `<session-constraints>` persisted in MVCC storage, placed outside lossy checkpoints so authoritative user constraints survive compaction without trusting spoofed tags in user or tool text. |
| **Through the current request** | The pinned checkpoint (if any), uncovered history, the current user message, and any explicitly invoked skill instructions. The [replay assembler](../../src/main/ai/session/journal/replay.ts) marks this boundary with `turnContextEnd`. |
| **At the boundary** | Turn-local dynamic extras: transient MCP unavailability warning (kept out of Ring-1 so outages never bust the prompt cache), Hybrid BM25 skill suggestions, an eligible task handoff, and the scoped memory index. These precede the current attempt's tool exchanges and corrections. |
| **As work continues** | Successful `Read`, `Edit`, or `Write` calls lazily latch subdirectory `AGENTS.md` guidance (<= 16 KiB/file) and, for frontend extensions (`.tsx`/`.jsx`/`.css`/`.scss`/`.sass`/`.less`/`.vue`/`.svelte`), extracted `DESIGN.md` design tokens (<= 4 KiB) at safe slots without splitting tool-call/tool-result pairs. Transient runtime meters and budget reminders can append at the tail without entering stored history. |

The first step includes memory in its base estimate, then uses remaining space for the static skill directory, handoff, and request-specific suggestions in that order and keeps those choices for the attempt. Keep rules needed before any edit in [root project guidance](../../packages/coding-agent/src/workspace/project-guidance.ts): nested guidance discovered after an edit cannot govern that edit retroactively.

### Find and invoke a skill

Mico caps catalog descriptions at 1,024 UTF-16 units while preserving the full `SKILL.md` for inspection, and accepts `allowed-tools` as a string or string list for cross-client compatibility (tool access and approvals still follow Mico's settings and hooks). See [Tools, skills, and MCP](tools-skills-mcp.md) for the full skill contract.

1. The [snapshot](../../packages/coding-agent/src/knowledge/skills/snapshot.ts) resolves duplicate names and grades the winning skill. Project skills take precedence over user copies. A rejected skill cannot be invoked automatically.
2. A compact [catalog](../../packages/coding-agent/src/knowledge/skills/catalog-builder.ts) helps the model find available skills. A request without explicit invocation can receive relevant suggestions within the input budget. Suggestions grant no permissions.
3. [`SearchSkills`](../../packages/coding-agent/src/tools/knowledge/skill-tools.ts) ranks matches, `LoadSkill` reads instructions and `ReadSkillResource` reads resources relative to that skill. These tools read content without running scripts.
4. **Explicit `$` invocation.** Selecting a user-invocable skill with **$** attaches its instructions directly and authorizes manual-only access for that exact ID on this request. Retries reuse accepted instructions; start a new turn to pick up edits.

### Save a reusable workflow

To receive proposals after fixing a subtle issue (such as a Windows path-separator mismatch), enable **Settings → Skills → Suggest reusable skills** (off by default) and keep **Workspace · .agents** enabled.

In the full desktop workspace, a successful `Edit` or `Write` followed by a recognized passing `Bash` check (such as `pnpm test`, excluding masked exits like `pnpm test || true`) triggers one reminder; another successful edit before saving closes the window. Review the proposal before approving [`SaveSkill`](../../packages/coding-agent/src/tools/knowledge/save-skill.ts) (approval is mandatory even under `accept-edits`). Before prompting, `SaveSkill` runs a **4-gate validation pipeline**:

1. Knowledge-safety scan (`unsafeKnowledgeReason`) and canonical protected-path verification.
2. Static trust grading (`gradeSkillTrust`) — blocks `REJECT`.
3. Static skill lint (`lintSkillDocument`) — blocks `error`-severity violations.
4. Positive-only TF-IDF collision check (`0.45` threshold) against existing project skills.

Approved saves create `.agents/skills/learned-<name>/SKILL.md` exclusively (`wx`, `0o600`, `disable-model-invocation: true`) and never overwrite an existing file. Invoke `$learned-<name>` manually on a later turn.

## 4. Choose a tool for the investigation

| What you know | How the agent can proceed |
| --- | --- |
| You know the file or search pattern | [`Read`](../../packages/coding-agent/src/tools/filesystem/read-tool.ts) takes a 1-based `offset`. An unbounded read of a large [supported file](../../packages/coding-agent/src/workspace/outline/types.ts) can return a header and symbol ranges. Use a specific `offset` and `limit` to read the relevant lines. For generated lockfiles, use a limit of 200 or less, or search with `Grep`. |
| You need to run checks or inspect command output | [`Bash`](../../packages/coding-agent/src/tools/shell/bash-tool.ts) streams foreground output. A truncated result can carry a `ReadToolResult` handle to a larger capture, itself bounded at 512 KiB. A handle cannot recover bytes beyond that capture. |
| The next path depends on an earlier result | [`RunCode`](../../packages/coding-agent/src/tools/code-mode/run-code-tool.ts) runs a short program in an isolated QuickJS-WASM worker. Each nested tool still passes through the registry. |
| Questions can be answered independently | [`SpawnAgent`](../../packages/coding-agent/src/agents/orchestration/tools.ts) assigns work to one or several workers. Track them in the [Agents tab](../../src/renderer/components/chat/workspace-dock/agents-tab.tsx). |
| You need a previous observation after changes or truncation | [`ReadToolResult`](../../packages/coding-agent/src/tools/context/read-tool-result.ts) searches or slices durable CAS observations without re-running the tool. Use `Read` for current file contents. |
| The user authorized a fix | [`Edit`](../../packages/coding-agent/src/tools/filesystem/edit-tool.ts) tries exact text then conservative fuzzy match, preserving UTF-8 BOM and line endings; [`Write`](../../packages/coding-agent/src/tools/filesystem/write-tool.ts) creates or replaces files. Same-path mutations serialize via [`FileMutationQueue`](../../packages/coding-agent/src/tools/operations/file-mutation-queue.ts). Syntax checks cannot prove behavior; inspect the diff and run tests via `Bash`. |

### A dependent read

Suppose `ci/latest.txt` contains a single relative path to a log. This is the `code` field of a `RunCode` request. It reads a bounded window and returns at most five matching lines.

```js
const index = await tools.read({ file_path: 'ci/latest.txt', offset: 1, limit: 1 })
const log = await tools.read({ file_path: index.content.trim(), offset: 1, limit: 200 })
return log.content.split('\n').filter(line => line.includes('AssertionError')).slice(0, 5)
```

In a full workspace, the [tool loadout](../../packages/coding-agent/src/runtime/tools/workspace-tools.ts) controls visibility. `hybrid` exposes direct tools and `RunCode`. `code-only` exposes `RunCode` with available `ReadToolResult` and `FoldContext`. `off` omits `RunCode`. The [nested runner](../../packages/coding-agent/src/tools/code-mode/nested-runner.ts) checks each resolved call. When approval is needed, [replay](../../packages/code-mode/src/replay/runner.ts) reuses recorded results for matching prior calls. Inspect the [trace](../../src/renderer/components/chat/conversation/tools/code-mode-trace.tsx) for inner calls, output and pauses.

### A delegated investigation

For the CI investigation, an explorer can locate the failing assertion while a verifier checks the available evidence. [Role profiles](../../packages/protocol/src/subagents/profiles.ts) define tools and budgets. The [coordinator](../../packages/coding-agent/src/agents/orchestration/coordinator.ts) enforces delegation depth and shared concurrency. Desktop policy defaults to two levels and eight active workers. Children can narrow inherited access. A fork can reuse a settled parent prefix, with isolation when the route differs or the prefix is unavailable or cold.

- **Share a lead.** The parent can let the verifier receive the explorer’s findings while both work. A verifier running an independent check can stay isolated. The [coordination rules](tools-skills-mcp.md#subagent-orchestration) control who receives the evidence and when it reaches the model.
- **Change direction.** If Linux is fixed, ask the parent to redirect the affected workers to Windows. A correction to a worker leaves its open questions unanswered. Approve or deny pending operations separately.
- **Resolve a blocker.** A worker can ask a question and continue independent checks. When it needs a decision to proceed, it saves the tool exchange and enters `waiting_parent`. The parent or user can answer the specific question. If the worker wraps up with the decision outstanding, review its `needs_decision` report and resume it with the answer.
- **Collect results.** The parent waits for attached workers within the remaining turn budget. `detached: true` permits an explicit early return. A report never reopens a settled parent turn. Cancelling the turn also stops workers waiting for an answer.
- **Stop work.** `StopAgent` defaults to `abort`. Request `wrap_up` for a final tool-free synthesis. The [budget guard](../../packages/coding-agent/src/agents/orchestration/policies/budget-guard.ts) normally warns once at 80% and can trigger a wrap-up at a limit. A `partial_budget` report can leave checks unfinished.

Open **Agents** and select a worker to [trace a handoff](../../src/renderer/components/chat/workspace-dock/agents-conversation.tsx). **Queued** means the message is waiting for inclusion. **Included in model input** means the runtime prepared a request containing it. Check the response or tests to see what the worker did. **Inclusion unconfirmed** means the view has no matching receipt for that assignment.

The [desktop policy](../../src/main/ai/session/host/agent-policy.ts) can offer a coder that edits the shared workspace directly. An isolated patch in `waiting_merge` still needs review. Check the [worktree diff](../../src/renderer/components/chat/workspace-dock/agents-worktree-diff.tsx) before applying or discarding it. Tests run in the shared workspace cover only the changes present there.

[Workspace tools](../../packages/coding-agent/src/runtime/tools/workspace-tools.ts) · [Tools, skills, and MCP](tools-skills-mcp.md)

## 5. Authorization and external tools

The desktop host records tool intent before dispatch. The [batch scheduler](../../packages/coding-agent/src/tools/registry/batch.ts) snapshots inputs and rechecks parallel eligibility whenever a [beforeToolCall hook](../../packages/coding-agent/src/tools/registry/interceptors.ts) rewrites arguments; hook errors or timeouts fail closed. The [registry](../../packages/coding-agent/src/tools/registry/registry.ts) delegates [input validation and authorization](../../packages/coding-agent/src/tools/registry/preparation.ts) to `ToolCallPreparer`. The [execution callbacks](../../packages/coding-agent/src/tools/registry/settlement.ts) record the start immediately before side effects and the outcome once known. [ToolApprovals](../../src/main/ai/session/governance/approvals.ts) accepts decisions only from the requesting window (verified by [`ApprovalSenderLifecycle.tla`](../../src/main/ai/session/models/ApprovalSenderLifecycle.tla)); the [renderer queue](../../src/renderer/hooks/chat/pending-approvals.ts) tracks pending cards separately from the transcript.

The [composer](../../src/renderer/components/chat/composer/composer-permission-selector.tsx) separates **Access** (Workspace, Read-only, Full) from **Approval** (Request, Auto, Turbo, Plan). [Defaults](../../packages/protocol/src/config/agent-defaults.ts) are `workspace-write` and `ask`. Inspect the actual sandbox backend and network policy when checking containment. Scheduled read-only turns use the additional protocol mode `dont-ask`, which denies calls that would require a prompt.

| Operation | What to check before proceeding |
| --- | --- |
| Local files | [Path policy](../../packages/coding-agent/src/governance/path-policy.ts) checks requested and canonical paths. `auto` and `turbo` can authorize ordinary writes outside read-only mode. [Protected paths](../../packages/coding-agent/src/governance/authorization/permission-policy.ts) follow stricter rules. Hard-locked and sensitive credential targets cannot receive classifier approval. |
| Commands | Safe reads and verification commands may run automatically. Direct approval of standard shell commands requires Turbo, workspace write access and [kernel containment](../../packages/coding-agent/src/governance/sandbox-posture.ts). Plan permits automatic read-only commands. A dangerous command can be blocked outright. |
| Lasting changes | `RememberMemory`, `ForgetMemory` and `SaveSkill` require authorization. Passing tests, saved preferences and steering text never grant write access. |
| Denial | [Permissions](../../packages/coding-agent/src/governance/authorization/evaluator.ts) suppress repeat prompts for the same denied tool and input within an attempt, including nested reads. Changing the request re-evaluates [policy](../../packages/coding-agent/src/governance/authorization/permission-policy.ts). |
| [Lethal Trifecta guard](../../packages/coding-agent/src/governance/information-flow/taint-policy.ts) | When active private and untrusted inputs coincide, open-world MCP calls, including read-only ones, require confirmation. The outbound Bash guard accounts for network containment. Untrusted input also blocks saving `hard_guardrail` or `pinned` memories. |

The [authorization evaluator](../../packages/coding-agent/src/governance/authorization/evaluator.ts) checks policy, [session rules](../../packages/coding-agent/src/governance/authorization/grants/session-rules.ts) and eligible [approval grants](../../src/main/ai/session/governance/approval-grants/store.ts) before invoking the [optional classifier](../../packages/coding-agent/src/governance/authorization/classifier/gate.ts). A mandatory approval hook bypasses these automatic grants. Check the resolved arguments, origin and scope before approving. Modified inputs are checked again.

### MCP

Mico exposes selected MCP tools in project conversations. Review the server before enabling it. The default policy asks for approval before an external call. A session rule can authorize a specific server and tool. Discovery and local search alone grant no permission.

[MCP dispatch](../diagrams/mico-mcp.html) · [Tools, skills, and MCP](tools-skills-mcp.md) · [Agent integration](../../packages/coding-agent/README.md#connect-mcp-tools)

#### Setup and discovery

1. Open **Settings → MCP servers → Add server**. Use HTTPS or loopback HTTP, or choose a trusted local executable for stdio. A local server runs outside the workspace tool sandbox.
2. For **Import JSON → Preview servers**, the [importer](../../src/renderer/components/settings/mcp/mcp-import-parser.ts) accepts `mcpServers`, `servers` or a single server. Drafts start disabled with no selected tools. Review dropped fields and quarantined credential names. Bind credentials through **Secrets** for HTTP headers or process environment variables. Keep tokens out of URLs, arguments and plain settings.
3. Discover the catalog, inspect the tools, select the ones you need and save. [`SearchMcpTools`](../../packages/coding-agent/src/tools/mcp/catalog.ts) can return summaries, full schemas or `format: 'ts_stub'`. Page through results with `nextOffset` and request a complete schema with `serverId`, `exactTool` and `includeSchema: true`.

#### Before and after dispatch

[`CallMcpTool`](../../packages/coding-agent/src/tools/mcp/mcp-tools.ts) checks the saved revision and arguments before approval. The [host](../../src/main/ai/mcp/revalidation.ts) repeats these checks before dispatch. An unchanged, warm and verified connection can skip catalog refresh only for a tool explicitly marked non-destructive. Destructive, cold, dirty or expired connections require live verification. [The pool](../../src/main/ai/mcp/pool.ts) may reconnect once before dispatch and never automatically retries a dispatched call.

Returned text is untrusted. Mico redacts recognized secrets before field extraction and truncation. If the result spills to storage, the agent can use `ReadToolResult` on the returned handle. See [catalog and revalidation](tools-skills-mcp.md#mcp-catalog-and-revalidation) and the [revalidation model](../../src/main/ai/mcp/models/McpCallRevalidation.tla).

| Scope | Current limit |
| --- | --- |
| [Saved configuration](../../src/shared/ipc/schemas/mcp.ts) | **64** servers, **2,048** selected tools across all servers, **16 MiB** `mcp-servers.json` (+ `catalog.db` FTS5 mirror). |
| Discovery per server | **512** reported tools (including exclusions), **64** pages, **2 MiB** catalog. |
| [Timeout and caching](../../src/shared/ipc/schemas/agent-settings.ts) | 5–120 s timeout (default 30 s). Catalog reuse window 0–300 s (default 60 s). |
| [Input validation](../../src/main/ai/mcp/tool-input.ts) | Up to 16 KiB, 256 expanded nodes and depth 10. Bounded local references and nullable unions are supported. Cycles, remote references and regex patterns are rejected. |
| [Model-facing tools](../../packages/coding-agent/src/tools/mcp/mcp-tools.ts) | 16 KiB call arguments; up to 32 `extract` paths; 32 KiB search/result envelopes; 12 KiB inline Presenter cap. |

## 6. What happens when the input grows

The [context estimator](../../packages/coding-agent/src/context/budget/estimator.ts) estimates messages and tool declarations. When the provider reports input usage, Mico can adjust the session estimate. Check `/context` for the latest measurement.

**Before a turn**, Mico reserves output space in the [model window](../../packages/protocol/src/context/budget.ts). Without a known window the default desktop allowance is 48,000 estimated input tokens. [Admission](../../packages/coding-agent/src/runtime/compaction/automatic.ts) can summarize a completed prefix and remeasure before recording the new user turn.

**During a turn**, [request projection](../../packages/coding-agent/src/context/pipeline/prepare-turn-input.ts) shortens a copy of the history. The [context pipeline](../../packages/coding-agent/src/context/pipeline/) bounds individual observations, reduces repeated or superseded reads and can replace settled write arguments with a reference. [`FoldContext`](../../packages/coding-agent/src/tools/context/fold-context-tool.ts) can summarize a completed exploration span. The journal retains the original execution facts.

**Between steps**, the [mid-turn compaction controller](../../packages/coding-agent/src/runtime/compaction/mid-turn.ts) can try mid-turn compaction once if enabled, tool history is present, no outcomes are unresolved and the estimated request exceeds its budget. It preserves trailing steering text. If required input still cannot fit, dispatch stops. Inspect completed actions, then compact or narrow the next request. See [context and memory](context-and-memory.md#observations-crushing-and-folding).

### Recover the exact observation

Shortened previews, pre-spilled `Bash` outputs (512 KiB capture), spilled `CallMcpTool` results, archived edit inputs, and folded spans carry a 24-hex CAS handle (`ReadToolResult handle=…`). On desktop, [`TurnObservations`](../../packages/coding-agent/src/context/observations/projection-state.ts) is backed by the **durable SQLite CAS + FTS5 store** (`blobs`, `artifact_handles`, `artifact_chunks`, `artifact_chunks_fts` in `sessions.db`), so handles survive restarts and cover `Read`, `Glob`, `Grep`, `Bash`, `RunCode`, archived edits, and spilled `CallMcpTool` outputs.

[`ReadToolResult`](../../packages/coding-agent/src/tools/context/read-tool-result.ts) never re-executes the original tool and supports **4 retrieval modes**:

| Mode | Parameters | Behavior and limits |
| --- | --- | --- |
| **FTS5 search** | `query` (optional `handle`, `limit`) | Full-text BM25 search across session observations (or scoped to one handle), up to 20 hits with 1-based line ranges. |
| **Regex filter** | `handle`, `regex` (optional `limit`) | Line-level regex scan over one observation: up to 50 matches (512 chars/line, 16 KiB total output). |
| **Line slice** | `handle`, `lineStart`, `lineEnd` (optional `limit`) | 1-based line slice (up to 400 lines per call, bounded by `limit` UTF-16 chars). |
| **UTF-16 paging** | `handle`, `offset`, `limit`, optional literal `find` | Literal substring seek (`find`) and contiguous UTF-16 paging (`limit` 2–4,096, default 4,096) via `nextOffset`. |

```json
{ "handle": "0123456789abcdef01234567", "query": "AssertionError", "limit": 5 }
```

After compaction, up to 16 referenced handles are pinned in `artifact_handles` (`pinned_checkpoint_id`) and listed in `<eviction-landmarks>`.

## 7. What a checkpoint preserves

Use `/compact` when the session is idle. Desktop and [headless sessions](../../packages/coding-agent/src/runtime/agent-session.ts) share the [compactor](../../packages/coding-agent/src/runtime/compaction/compactor.ts) and [summarizer](../../packages/coding-agent/src/context/compaction/summarizer.ts).

[![Does switching branches restore files?](../diagrams/mico-history.svg)](../diagrams/mico-history.html)

*Headless sessions use a session tree. Desktop stores checkpoints against SQLite history. Both preserve tool-call and result pairs across the cut point.*

1. The [cut point](../../packages/coding-agent/src/context/compaction/cut-point.ts) selects a safe prefix. For soft automatic triggers, the [cost check](../../packages/coding-agent/src/context/compaction/economics.ts) can defer a summary when the remaining steps would save too little to offset rebuilding the cache. A hard window limit takes priority.
2. The summarizer reserves space for constraints, file activity and key observation handles. It can reuse a compatible warm prompt or send [ordered batches](../../packages/coding-agent/src/context/compaction/summary-input-plan.ts) without reasoning.
3. Validation checks for missing constraints and misleading success claims. A failed Windows test must remain visible after a summary. Review the [compaction rules](context-and-memory.md#compaction-and-knowledge-triage) for acceptance and failure behavior.
4. **Atomic commit.** Desktop rechecks source coverage, source digest, and execution profile before writing the checkpoint via [checkpoint journal](../../src/main/ai/session/journal/checkpoints.ts). Failure or cancellation leaves the prior checkpoint intact; replay strips continuation IDs that could resurrect covered history while keeping eligible signed reasoning.

## 8. Memory, progress and the journal

For the CI investigation, "the path assertion failed on Windows" belongs in the conversation handoff; "use this command for every Windows build" belongs in approved project memory; raw command output belongs in the session journal and CAS blob store. See [Context and memory](context-and-memory.md) and [Storage and durability](storage-and-durability.md).

| Record | Scope and update rule |
| --- | --- |
| Tool journal & CAS | [Execution facts](../../src/main/ai/session/journal/tool-journal.ts) belong to their attempt; shortened model views never mutate stored records or blobs. |
| **PlanFence v3** task handoff | [`RecordTaskProgress`](../../packages/coding-agent/src/tools/tasks/task-progress-tool.ts) records the goal, progress, next steps and blockers with file or symbol fingerprints, Git HEAD and memory revisions where available. `ReadTaskProgress` reads the handoff. |
| Bi-temporal MVCC memory | Stored in SQLite [`memory.db`](../../src/main/data/memory/migrations.ts) (`0001_memory_mvcc_bitemporal`) outside the workspace: up to **10,000 active records** and 1,000 tombstones per scope (`user` or `project`), up to 4 KiB per body. Every write allocates a monotonic `commit_seq` and appends an immutable `memory_versions` row (`getVersionHistory`, `asOf`, non-destructive `rollback`), verified by [`MemoryStoreMvcc.tla`](../../src/main/ai/memory/models/MemoryStoreMvcc.tla). |
| Checkpoint | Lossy summary over a completed prefix of one session; never stores preferences or authorizes commands. |

With an active plan, the [pre-action check](../../packages/coding-agent/src/runtime/guards/plan-fence-gate.ts) compares relevant dependencies before Edit or Write. A protected scope match, ApplyEditPlan, a non-read-only Bash command outside recognized verification, or an MCP call without a read-only hint checks the full dependency set. Matching self-edit hashes are ignored. On drift, the first mutation is blocked. Reread inputs and refresh the plan with `RecordTaskProgress`. Further drift after that refresh requires confirmation.

### How saved knowledge enters a request

* **Preview & snapshot isolation.** **Settings → Memory** previews recall and configures automatic recall, project inclusion, and topic limit (0–3). `openContext()` pins `snapshotCommitSeq` for turn snapshot isolation with read-your-own-writes while `checkRevisions()` inspects live head revisions for PlanFence v3.
* [Recall](../../packages/coding-agent/src/knowledge/memory/recall/index.ts) ranks records for the task and fits them into a bounded index. The [evidence check](../../packages/coding-agent/src/knowledge/memory/evidence/verify.ts) can flag renamed symbols and changed or missing evidence. Verify stale guidance against the workspace.
* Memory writes require authorization and [governance and safety checks](../../packages/coding-agent/src/knowledge/memory/governance.ts). Use **Settings → Memory** to review sources or forget a record. See [memory and source review](context-and-memory.md#memory-sources-and-review).

[Memory contract](../../packages/protocol/src/knowledge/memory.ts) · [Schemas](../../packages/protocol/src/knowledge/memory.schema.ts) · [Attempt memory reference](../../packages/coding-agent/src/runtime/step/memory-reference.ts) · [Memory store](../../src/main/ai/memory/memories.ts)

## 9. Streaming, retries and recovery

The [display assembler](../../packages/coding-agent/src/session/presentation/display.ts) splits text around tool calls and applied corrections even when providers reuse a stream ID. The renderer batches text for up to 16 ms or 4,096 UTF-16 units and subscribes to the [transcript](../../src/renderer/hooks/chat/conversation-transcript.ts) with a 50 ms throttle; [chat activity](../../src/renderer/hooks/chat/use-chat-activity.ts) tracks pending replies and compactions independently.

| What happened | What Mico does |
| --- | --- |
| Transient provider failure before the first stream part | [Retry the prepared step](../../packages/agent-core/src/retry/model-step-retry.ts) within a shared allowance (default 4 retries/attempt, keeping settled tools; verified by [`ModelStepRetry.tla`](../../packages/agent-core/models/ModelStepRetry.tla)). In-stream `overloaded_error` is retryable `rate_limit`; HTTP 429 quota/billing exhaustion is non-retryable `quota`; `maxRetryAfterMs` rejects unbounded waits. Failures after streaming starts do not auto-retry. |
| Provider reports output length limit | Allow one continuation if no tool calls were emitted; a second limit fails the attempt. Truncated tool calls settle as errors without execution so the model can retry concisely. |
| Attempt reaches `maxSteps` or `maxDurationMs` | The [model loop](../../packages/agent-core/src/loop/model-loop.ts) enforces both `maxSteps` and active-time `maxDurationMs`, raising `StepLimitError` (`limit: 'steps'` or `'time'`, mapped to `step_limit`). The [worker loop](../../packages/coding-agent/src/agents/orchestration/execution/runner.ts) opts into one tool-free synthesis grace step by returning `{ action: 'wrap_up', continuationPrompt, allowStepOverrun: true }` from `onAfterStep` (for step/budget ceilings, repair turns, or `StopAgent` `wrap_up`); the loop closes that step with `stopReason: 'wrapped_up'`, and an unsolicited tool call raises `ToolLoopError`. |
| Repeated or oscillating tool failures | [Loop guard](../../packages/agent-core/src/guards/repeated-tool-failures.ts) (verified by [`RepeatedToolFailures.tla`](../../packages/agent-core/models/RepeatedToolFailures.tla)) tracks identical failing batches and a 20-failure sliding window: warns at 3, disables tools at 5 while preserving tool declarations for caching and entering the single-step tool-free wrap-up within `maxSteps` (`stopReason: 'wrapped_up'`), clears matching targets on success, and raises `ToolLoopError` on further tool calls. |
| Three consecutive single-op edits to one path | Prompt the model to inspect the diff and verify behavior when tools and budget allow. |
| Setup stalls or user cancels | Releases read-only waits while letting started tools settle; unknown outcomes block unsafe retries until reconciled. |
| App restarts or crashes mid-tool | [Startup](../../src/main/main.ts) marks interrupted runs before registering IPC. Normalized [`tool_ledger`](../../src/main/data/sessions/migrations.ts) tracks **7 states**: `accepted`, `started`, `settled`, `unknown_pending_reconcile`, `reconciled_completed`, `reconciled_failed`, and `reconciled_not_executed`. Unstarted `accepted` calls synthesize errors on [replay](../../src/main/ai/session/journal/replay.ts); interrupted `started` calls transition to **`unknown_pending_reconcile`**, blocking retry and compaction ([`runs.ts`](../../src/main/ai/session/lifecycle/runs.ts), verified by [`DurableJournal.tla`](../../packages/coding-agent/models/DurableJournal.tla)) until explicit [`reconcileToolExecution`](../../src/main/ai/session/store/sqlite-session-store.ts) records whether the tool `completed`, `failed`, or was `not_executed`. Resume follow-up queues explicitly. |

## 10. Inspect a run

Open **Runs** to inspect status, model steps, tool outcomes, steering and usage. [Diagnostics](../../src/main/ai/session/observability/diagnostics.ts) aggregate normalized records and report auxiliary model consumption separately. Missing usage is unknown. For an interrupted tool, [review its arguments](../../src/main/ai/session/journal/tool-recovery.ts) and check the actual workspace before confirming its outcome. Confirmation records the decision without executing the tool again.

To understand why context was included or omitted, open the [context projection inspector](../../src/renderer/components/chat/conversation/context-projection-inspector.tsx). The [projection recorder](../../packages/coding-agent/src/runtime/step/projection-snapshot.ts) captures per-step decisions about guidance, skills, MCP, handoff and memory. An item skipped for budget needs a different investigation from an empty catalog.

Run `/context` to inspect the last admitted request inline, including during a reply; it creates no turn and sends no model request. The [context measurement](../../packages/protocol/src/context/measurement.ts) reports the calibrated input estimate, limits, `shortenedToolResults`, `archivedToolInputs`, `cacheHitRate`, root `guidanceDiagnostics` (`AGENTS.md` > 32 KiB bloat warning), and an **8-bucket** additive token waterfall:

1. `systemAndTools` (with per-tool declaration token counts)
2. `workspaceGuidance`
3. `skillsAndMcpCatalog`
4. `recalledMemory`
5. `compactionCheckpoint`
6. `conversationText`
7. `toolObservations`
8. `reasoning`

A completed run alone never proves a diagnosis is right: inspect the failing assertion, approval outcomes, steering placement, and handoff state. See [Evaluation and verification](evaluation-and-verification.md) and [Architecture contracts](../design.md#main-ai-modules).
