# How Mico runs a coding session

[简体中文](session-runtime.zh-CN.md) · [Architecture hub](README.md) · [Layered harness](layered-harness.md) · [Interactive explorer](../diagrams/harness-explorer.html) · [Evaluation](evaluation-and-verification.md) · [Host integration](../../packages/coding-agent/README.md)

You ask Mico to diagnose a CI failure and leave the files alone. While it reads the logs, you learn that Linux is fixed. Choose **Steer** to narrow the current investigation to Windows. Choose **Queue** to ask for a regression test in a separate turn. If a write is already waiting for approval, **Deny** it separately.

Mico's coding agent harness prepares model requests, executes tools, and records what happened. **A preview on screen, a durable record, and the input to the next model step can differ.** A command can show live output before it finishes. The durable SQLite store can hold a complete tool result while the model receives a crushed summary and a handle to query or page the full observation.

Jump to [steering and queuing](#2-change-direction-during-a-reply) · [skills](#3-what-the-model-sees) · [tools and workers](#4-choose-a-tool-for-the-investigation) · [approval and MCP](#5-authorization-and-external-tools) · [input pressure](#6-what-happens-when-the-input-grows) · [checkpoints](#7-what-a-checkpoint-preserves) · [memory and progress](#8-memory-progress-and-the-journal) · [recovery](#9-streaming-retries-and-recovery) · [run details](#10-inspect-a-run)

## 1. From a message to a model step

A session contains user turns. Retrying a turn starts a new execution attempt. Each attempt can make several model requests, with tool work between them.

![Turn Lifecycle, Fail-Closed Security Gates & Tool Batching](../diagrams/harness/02-execution-workflow.svg)

*Follow the request through admission, [authorization](#5-authorization-and-external-tools), execution, and settlement. The [interactive explorer](../diagrams/harness-explorer.html) links each stage to its source.*

1. The [composer](../../src/renderer/components/chat/composer/draft/composer-drafts.ts) expands long pastes. The [transport](../../src/renderer/services/ai-transport/electron-chat-transport.ts) subscribes before sending the current message and selections through [preload](../../src/preload/desktop-api.ts) and filters replies by request ID. [Main IPC](../../src/main/ipc/register.ts) verifies the caller and [validates the request](../../src/main/ipc/define-channel.ts) before passing it to [SessionHost](../../src/main/ai/session/session-host.ts), which rebuilds history from durable storage. See [Desktop host architecture](desktop-host.md).
2. [CodingAgent](../../packages/coding-agent/src/runtime/coding-agent.ts) coordinates active requests and summaries. [TurnExecutor](../../packages/coding-agent/src/runtime/turn/executor.ts) manages the reply lifecycle and delegates setup to [turn admission](../../packages/coding-agent/src/runtime/turn/admission.ts), which resolves model capabilities and thinking effort, captures workspace context, and checks pending input budget. One session can have one active reply; other sessions continue independently.
3. The [SQLite session store](../../src/main/ai/session/sqlite-session-store.ts) opens an MVCC transaction in normalized `sessions.db` ([`0001_mvcc_session_store`](../../src/main/data/sessions/migrations.ts)). [SessionRuns](../../src/main/ai/session/runs.ts) acquires a fenced `run` lease in `session_leases` (`run` / `compaction` / `delete` epochs), pins the latest checkpoint to the turn, records the execution profile, stores message payloads in deduplicated [CAS blob storage](../../src/main/data/cas-blob-store.ts) (`blobs` with gzip >= 2 KiB), and consumes the matching queue head for a follow-up. A model change during setup takes precedence for future turns; a retry reuses the original profile and checkpoint. [Models](../../src/main/ai/models/models.ts) allows a corrected API key but rejects changes to the original model or endpoint. See [Storage and durability](storage-and-durability.md).
4. The [provider factory](../../packages/ai-providers/src/create-provider.ts) repairs history before the selected adapter serializes it. The [model loop](../../packages/agent-core/src/loop/model-loop.ts) collects the [assistant stream](../../packages/agent-core/src/loop/assistant-stream.ts), records the model step into `model_steps`, then [dispatches eligible calls](../../packages/agent-core/src/loop/tool-batch.ts). If the model asks to read A and B together and B finishes first, the desktop journals and displays B immediately while presenting A followed by B to the next model step. On recovery, [tool replay](../../packages/coding-agent/src/session/tool-replay.ts) restores the same order. A separate [title request](../../packages/coding-agent/src/runtime/title-generator.ts) names new conversations without affecting the reply.

## 2. Change direction during a reply

| Action | Delivery and persistence |
| --- | --- |
| Keep typing | The text stays in the draft. Switching conversations leaves the running session active. |
| **Steer** | Send a plain-text correction to this attempt. Up to 32 updates per attempt, each up to 8,192 UTF-16 units after trimming. Window, session, request, and client update ID identify the submission; reuse that ID to confirm the same text. |
| **Queue** · Ctrl+Enter or Cmd+Enter | Save a separate plain-text follow-up. Each conversation holds up to 10 items, each up to 65,536 UTF-16 units. Edit, reorder, remove, or pause them. Dispatch uses the selections in effect when sent. |
| **Stop** | Cancel pending approval and signal active work to stop. Wait for settlement before sending again. Check the workspace for effects that may already have occurred. |

A correction moves from `pending` to `applied` or `expired`. Mico waits for the current model step and its tool batch, including any approvals. It includes pending corrections in arrival order, checks the budget, and records application before dispatch. Even a text-only ending can lead to another step. **Applied confirms inclusion in the prepared request.** Delivery can still fail, and the model may ignore a correction. Unused corrections expire with the attempt.

Queued messages stay out of model history until accepted. The live session dispatches the head after a successful reply. Editing holds dispatch; cancellation, failure, or reopening pauses the queue until **Resume queue**. The admission transaction rechecks the head ID and text and removes it atomically with the new turn; an admission failure leaves it queued. Both queue state machines are formally verified by [`SteeringQueue.tla`](../../packages/coding-agent/models/SteeringQueue.tla) and [`FollowUpQueue.tla`](../../packages/coding-agent/models/FollowUpQueue.tla).

[Steering journal](../../src/main/ai/session/journal/steering.ts) · [Queue storage](../../src/main/ai/session/follow-ups.ts) · [Queue dispatch](../../src/renderer/hooks/chat/follow-up-queue.ts)

## 3. What the model sees

The [turn context builder](../../packages/coding-agent/src/runtime/turn/context.ts) prepares requests in cache-oriented rings so providers reuse a byte-stable prefix whenever inputs remain unchanged. Follow the [context and MCP approval map](../diagrams/mico-context-assembly.html) and [Context and memory](context-and-memory.md) for the complete prefix layout.

| Position | What goes there |
| --- | --- |
| **Ring-1 static prefix** (before history) | System policy from [`buildSystemPrompt`](../../packages/coding-agent/src/prompt/system-prompt.ts) (`PromptPreset`: `minimal`, `frontier`, or desktop default `standard`), then attributed root project guidance (`AGENTS.override.md`, `AGENTS.md`, or `CLAUDE.md` up to 64 KiB, with a 32 KiB Map-not-Manual bloat diagnostic), L0 `mcpServerMap` (<= 1.5 KiB), project references, and the optional L0 `SkillCatalog` domain map (<= 4 KiB full/project rows, or <= 1 KiB fair water-filling domain cluster fallback). Tool definitions accompany the request; the runtime enforces permissions on every call. |
| **Quarantined constraints** | Durable `<session-constraints>` persisted in MVCC storage, placed outside lossy checkpoints so authoritative user constraints survive compaction without trusting spoofed tags in user or tool text. |
| **Through the current request** | The pinned checkpoint (if any), uncovered history, the current user message, and any explicitly invoked skill instructions. The [replay assembler](../../src/main/ai/session/journal/replay.ts) marks this boundary with `turnContextEnd`. |
| **At the boundary** | Turn-local dynamic extras: transient MCP unavailability warning (kept out of Ring-1 so outages never bust the prompt cache), Hybrid BM25 skill suggestions, an eligible task handoff, and the scoped memory index. These precede the current attempt's tool exchanges and corrections. |
| **As work continues** | Successful `Read`, `Edit`, or `Write` calls lazily latch subdirectory `AGENTS.md` guidance (<= 16 KiB/file) and, for frontend extensions (`.tsx`/`.jsx`/`.css`/`.scss`/`.sass`/`.less`/`.vue`/`.svelte`), extracted `DESIGN.md` design tokens (<= 4 KiB) at safe slots without splitting tool-call/tool-result pairs. Transient runtime meters and budget reminders can append at the tail without entering stored history. |

The first step includes memory in its base estimate, then uses remaining space for the static skill directory, handoff, and request-specific suggestions in that order and keeps those choices for the attempt. Keep rules needed before any edit in [root project guidance](../../packages/coding-agent/src/workspace/project-guidance.ts): nested guidance discovered after an edit cannot govern that edit retroactively.

### Find and invoke a skill

Mico caps catalog descriptions at 1,024 UTF-16 units while preserving the full `SKILL.md` for inspection, and accepts `allowed-tools` as a string or string list for cross-client compatibility (tool access and approvals still follow Mico's settings and hooks). See [Tools, skills, and MCP](tools-skills-mcp.md) for the full skill contract.

1. **Stat-gated discovery, linting, and trust grading.** The [snapshot builder](../../packages/coding-agent/src/skills/snapshot.ts) caches parsed documents behind a `dev`/`ino`/`mtime`/`size` stat gate (up to 2,048 entries / 16 MiB) and mirrors indexed metadata into SQLite [`catalog.db`](../../src/main/data/catalog/catalog-store.ts) for FTS5 lookup. Project roots win over same-name user entries; disabling the winner does not activate a shadowed copy. Every skill runs through the 6-rule [linter](../../packages/coding-agent/src/skills/lint.ts) (`name-matches-folder`, `desc-max-length`, `desc-has-use-when`, `desc-has-negative-trigger`, `body-max-lines` <= 500, `excessive-verification`), positive-only TF-IDF cosine collision detection (threshold `0.45`, stripping negative-trigger clauses first), and static [trust grading](../../packages/coding-agent/src/skills/trust.ts) (`SAFE`, `CAUTION`, `UNSAFE`, `REJECT`). Any `REJECT` finding (download-and-exec, secret exfiltration, shell persistence, prompt injection, hidden bidi/zero-width controls) **automatically disables model invocation** and surfaces a diagnostic in **Settings → Skills**.
2. **L0 domain map and turn suggestions.** The [directory](../../packages/coding-agent/src/prompt/agent-instructions.ts) lists model-invocable skills in up to 4 KiB; if all entries exceed 4 KiB, it fits the project subset or falls back to a <= 1 KiB fair water-filling domain cluster map instead of dropping to empty. Without an explicit invocation, Hybrid BM25 can suggest up to three remaining matches in a separate 2 KiB budget using the first 8,192 UTF-16 units of the request. Suggestions carry no authorization.
3. **Faceted search and applicability-gated loading.** [`SearchSkills`](../../packages/coding-agent/src/tools/skill-tools.ts) ranks eligible skills with Hybrid BM25 and supports `scope` (`project` | `user`), `domain`, and `trustGrade` facets (up to 16 KiB/page). `LoadSkill` returns instructions (up to 256 KiB) prefixed with an applicability-gate reminder to check preconditions and skip unrelated checklists. `ReadSkillResource` reads relative UTF-8 resources inside the skill directory (up to 48 KiB). None of these tools execute scripts.
4. **Explicit `$` invocation.** Selecting a user-invocable skill with **$** attaches its instructions directly and authorizes manual-only access for that exact ID on this request. Retries reuse accepted instructions; start a new turn to pick up edits.

### Save a reusable workflow

To receive proposals after fixing a subtle issue (such as a Windows path-separator mismatch), enable **Settings → Skills → Suggest reusable skills** (off by default) and keep **Workspace · .agents** enabled.

In the full desktop workspace, a successful `Edit` or `Write` followed by a recognized passing `Bash` check (such as `pnpm test`, excluding masked exits like `pnpm test || true`) triggers one reminder; another successful edit before saving closes the window. Review the proposal before approving [`SaveSkill`](../../packages/coding-agent/src/tools/save-skill.ts) (approval is mandatory even under `acceptEdits`). Before prompting, `SaveSkill` runs a **4-gate validation pipeline**:

1. Knowledge-safety scan (`unsafeKnowledgeReason`) and canonical protected-path verification.
2. Static trust grading (`gradeSkillTrust`) — blocks `REJECT`.
3. Static skill lint (`lintSkillDocument`) — blocks `error`-severity violations.
4. Positive-only TF-IDF collision check (`0.45` threshold) against existing project skills.

Approved saves create `.agents/skills/learned-<name>/SKILL.md` exclusively (`wx`, `0o600`, `disable-model-invocation: true`) and never overwrite an existing file. Invoke `$learned-<name>` manually on a later turn.

## 4. Choose a tool for the investigation

| What you know | How the agent can proceed |
| --- | --- |
| You know the file or search pattern | [`Read`](../../packages/coding-agent/src/tools/filesystem/read-tool.ts) accepts a 1-based `offset`, up to 2,000 complete lines or 256 KiB per page. Unbounded reads of large files (> 24 KiB or > 500 lines) across **29** supported extensions ([`symbol-outline.ts`](../../packages/coding-agent/src/workspace/symbol-outline.ts): 11 core code + 7 extended code + 11 document/config/markup formats) return up to 40 verbatim header lines (<= 8 KiB) plus a JumpTable of up to 80 symbol line ranges. Eight high-noise generated lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `Cargo.lock`, `bun.lock`, `composer.lock`, `poetry.lock`, `Gemfile.lock`) require `limit` <= 200 or `Grep`. `Glob` locates paths; independent safe calls run concurrently. |
| You need to run checks or inspect command output | [`Bash`](../../packages/coding-agent/src/tools/bash-tool.ts) runs a foreground non-login shell with a filtered environment, streaming ANSI-stripped output. Inline capture keeps up to 256 KiB head+tail; when exceeded, a **512 KiB pre-spill CAS capture** stores the full ANSI-stripped output and embeds a durable `ReadToolResult` handle in the truncation notice. |
| The next path depends on an earlier result | [`RunToolProgram`](../../packages/coding-agent/src/tools/tool-program.ts) chains 1–8 read operations locally and returns the final selection within 16 KiB. |
| Questions can be answered independently | [`DelegateResearch`](../../packages/coding-agent/src/tools/delegate-research-tool.ts) runs read-only workers with Premise-Guard validation and optional KV-cache `fork` mode. |
| You need a previous observation after changes or truncation | [`ReadToolResult`](../../packages/coding-agent/src/tools/read-tool-result.ts) searches or slices durable CAS observations without re-running the tool. Use `Read` for current file contents. |
| The user authorized a fix | [`Edit`](../../packages/coding-agent/src/tools/filesystem/edit-tool.ts) tries exact text then conservative fuzzy match, preserving UTF-8 BOM and line endings; [`Write`](../../packages/coding-agent/src/tools/filesystem/write-tool.ts) creates or replaces files. Same-path mutations serialize via [`FileMutationQueue`](../../packages/coding-agent/src/tools/filesystem/file-mutation-queue.ts). Syntax checks cannot prove behavior; inspect the diff and run tests via `Bash`. |

### A dependent read

Suppose the first line of `ci/latest.txt` holds the failing log path:

```json
{
  "steps": [
    { "tool": "Read", "input": { "file_path": "ci/latest.txt" }, "select": { "take": 1 } },
    { "tool": "Read", "input": { "file_path": { "from_step": 1 } }, "select": { "contains": "AssertionError", "take": 5 } }
  ]
}
```

`from_step` is 1-based and passes at most 4,096 UTF-16 units. Forward and self references fail before reading files or prompting. Resolved arguments, paths, hooks, and permissions are checked at every step; selections apply literal `contains`, `skip`, `take`, and optional `count`.

### A delegated investigation

[`DelegateResearch`](../../packages/coding-agent/src/tools/delegate-research-tool.ts) runs isolated or forked read-only workers (enforcing only `Read`, `Glob`, and `Grep` at execution, even when `fork` inherits the parent's Token-0 tool declarations to preserve KV-cache prefix identity).

- **Premise-Guard.** Before spawning workers, unlabelled `Fact:` or `Memory:` lines in task prompts are rejected fail-closed unless tagged with `[checked: path:line]`, `[memory: scope/key]`, or `[hypothesis]` (or passed via structured `premises`). Whenever any `[memory: ...]` premise is supplied, workers must end with a `Premise Verdicts:` section marking each item `confirmed`, `contradicted (evidence)`, or `not checked`.
- **Isolated vs `fork` mode.** Default `isolated` mode sends only the assignment and project guidance (32,000-token budget). `fork` mode clones the settled parent prefix (stripping the active unsettled tool-call message) and reuses parent tool definitions and `sessionId` for KV-cache hits (default 128,000-token budget), falling back to `isolated` if the prefix is cold, unavailable, or disallowed.
- **Bounds and settlement.** Defaults: 3 questions/call, 6 workers/parent attempt, 5 model steps (4 read rounds, 8 read calls), 4,096-byte per-read history cap, 512 KiB stream cap, 8,192 UTF-16 units/report, and 120s timeout. Reports return in assignment order; cancellation propagates and waits for settlement (verified by [`DelegateResearch.tla`](../../packages/coding-agent/models/DelegateResearch.tla)).

[Workspace tools](../../packages/coding-agent/src/tools/workspace-tools.ts) · [Tools, skills, and MCP](tools-skills-mcp.md)

## 5. Authorization and external tools

The desktop host records tool intent before dispatch. The [batch scheduler](../../packages/coding-agent/src/tools/execution/batch.ts) snapshots inputs and rechecks parallel eligibility whenever a [beforeToolCall hook](../../packages/coding-agent/src/tools/execution/interceptors.ts) rewrites arguments; hook errors or timeouts fail closed. The [registry](../../packages/coding-agent/src/tools/registry.ts) prepares final inputs, checks permissions, and records execution start immediately before side effects. [ToolApprovals](../../src/main/ai/session/approvals.ts) accepts decisions only from the requesting window (verified by [`ApprovalSenderLifecycle.tla`](../../src/main/ai/session/models/ApprovalSenderLifecycle.tla)); the [renderer queue](../../src/renderer/hooks/chat/pending-approvals.ts) tracks pending cards separately from the transcript.

| Operation | What to check before proceeding |
| --- | --- |
| Local files | [Path policy](../../packages/coding-agent/src/tools/path-policy.ts) verifies requested and canonical targets and rechecks after approval. `acceptEdits` covers ordinary workspace writes, while project guidance, skill roots, hooks, build configs, and shell startup files stay protected. |
| Commands | `Bash` runs a filtered non-login shell and requires approval by default in both modes. Optional host policies can allow classified safe commands, block dangerous patterns, or enable OS isolation (`seatbelt`/`bwrap`). Check the workspace after failures. |
| Lasting changes | `RememberMemory`, `ForgetMemory`, and `SaveSkill` require approval in both modes. Passing tests, saved preferences, or steering text never grant write authorization. |
| Denial | [Permissions](../../packages/coding-agent/src/tools/permissions.ts) suppress repeat prompts for the same denied tool and input within an attempt, including nested reads. Changing the request re-evaluates [policy](../../packages/coding-agent/src/tools/permission-policy.ts). |
| **Lethal Trifecta guard** | When a session has **both** read private workspace/memory data (`Read`, `SearchMemory`, `Grep`, or closed-world MCP) **and** ingested untrusted open-world MCP output (`openWorldHint !== false`), any subsequent non-read-only open-world `CallMcpTool` triggers an explicit Lethal Trifecta confirmation warning before execution. |

### MCP

Mico exposes selected MCP tools in project conversations. You review each server during setup and **approve every external call separately** in both permission modes. Server settings live in `mcp-servers.json` (plain text, up to 16 MiB — keep secrets out of connection fields; OAuth and custom authorization headers are unsupported) and mirror enabled tools into [`catalog.db`](../../src/main/data/catalog/catalog-store.ts) for fast FTS5 search.

[Interactive context diagram](../diagrams/mico-context-assembly.html) · [Tools, skills, and MCP](tools-skills-mcp.md) · [Agent integration](../../packages/coding-agent/README.md#connect-mcp-tools)

#### Discovery, search, and Presenter firewall

- **Setup and import.** Open **Settings → MCP servers → Add server** for Streamable HTTP (HTTPS, or HTTP for `localhost`/`127.0.0.1`/`[::1]` without redirects or ambient credentials) or local stdio (native confirmation; runs unsandboxed in your home directory). **Import JSON → Preview** ([`import-servers.tsx`](../../src/renderer/components/settings/mcp/import-servers.tsx)) accepts 1–64 named entries in `mcpServers` without headers, env vars, or secrets. Changing a target or rediscovering clears draft selections; saved permissions stay active until you save, toggle off, or remove the server.
- **Two meta-tools.** Token-0 declares only `SearchMcpTools` and `CallMcpTool` so prompt-cache prefixes stay byte-stable regardless of catalog size. [`SearchMcpTools`](../../packages/coding-agent/src/tools/mcp-tools.ts) ranks enabled tools locally via Hybrid BM25 and supports `namespace`, `serverId`, `serverName`, `readOnly`, `excludeDestructive`, `openWorld`, `exactTool`, and `includeSchema` facets. Above 16 tools or 12 KiB of combined schemas, multi-match keyword searches defer schemas and return 5 summaries by default; fetch full schemas with `serverId`, `exactTool`, and `includeSchema: true`.
- **Outbound Presenter firewall & CAS spill.** `CallMcpTool` validates the saved revision and up to 16 KiB of arguments before prompting. Returned text passes through the Presenter firewall in strict order: **secret redaction** (PEM private keys and common bearer/API tokens) → optional **`extract`** JSON path projection (up to 32 dotted/array paths) → **empty JSON field pruning** → **12 KiB inline cap** (32 KiB envelope ceiling). When truncated, the full post-redaction output spills to durable CAS storage and returns a 24-hex `handle` for `ReadToolResult`. Treat all descriptions, schemas, and results as untrusted data.

#### Dual protocol, warm-TTL revalidation, and SERF errors

- **Dual protocol & pooled single-flight execution.** [`Connection`](../../src/main/ai/mcp/connection.ts) negotiates the modern stateless `2026-07-28` MCP protocol (scoping `Mcp-Name` and mirrored `Mcp-Param-*` headers strictly to `tools/call`) with fallback to legacy session-based initialization on the initial probe. Approved calls queue single-flight per server and configuration revision with configurable **5s–120s** timeouts (default **30s**); idle connections evict after 5 minutes (3s `DELETE` cleanup, 5s shutdown drain).
- **Warm-TTL fast-path vs mandatory live revalidation.** Before dispatching a call, [`McpServers`](../../src/main/ai/mcp/servers.ts) checks server identity, version, and tool schema. Non-destructive tools (`destructiveHint === false`) on an open, verified, non-dirty pooled connection skip redundant `tools/list` probes within the **60-second warm TTL** (`DEFAULT_CATALOG_TTL_MS`). Any **destructive** (`destructiveHint !== false`, fail-closed default), **cold**, **dirty** (`catalogDirty`), or **expired** call performs mandatory live revalidation before dispatch (verified by [`McpCallRevalidation.tla`](../../src/main/ai/mcp/models/McpCallRevalidation.tla)). One pre-dispatch reconnect is permitted on a stale reused connection; dispatched calls are never auto-replayed.
- **SERF error classes.** Failures normalize into bounded structured envelopes across 9 classes: `validation`, `auth`, `rate_limit`, `timeout`, `transport`, `tool_error`, `schema_drift`, `not_found`, and `unknown`.

| Scope | Current limit |
| --- | --- |
| [Saved configuration](../../src/shared/ipc/schemas/mcp.ts) | **64** servers, **2,048** selected tools across all servers, **16 MiB** `mcp-servers.json` (+ `catalog.db` FTS5 mirror). |
| Discovery per server | **512** reported tools (including exclusions), **64** pages, **2 MiB** catalog. |
| Timeout & pooling | **5s–120s** configurable per server (default **30s**); **60s** warm catalog TTL; **5 min** idle eviction. |
| [Input validation](../../src/main/ai/mcp/tool-input.ts) | Object schemas up to 16 KiB, 128 nodes, depth 8; 1–64 char ASCII property names; no regex/refs/composition. |
| [Model-facing tools](../../packages/coding-agent/src/tools/mcp-tools.ts) | 16 KiB call arguments; up to 32 `extract` paths; 32 KiB search/result envelopes; 12 KiB inline Presenter cap. |

## 6. What happens when the input grows

The [context estimator](../../packages/coding-agent/src/context/context-estimator.ts) counts messages and tools (1 token per 4 ASCII code points, 1 per non-ASCII code point) and refines projections per session using an **EMA token calibration multiplier** (`alpha = 0.3`, clamped to `[0.6, 1.8]`) updated from provider-reported input tokens.

**Size the request.** A known [model window](../../packages/coding-agent/src/contracts/context-budget.ts) replaces the desktop fallback of 48,000 estimated input tokens, reserving configured `maxTokens` (or a quarter of the window rounded up, capped at 16,384). Before a new turn, [automatic admission](../../packages/coding-agent/src/runtime/compaction/automatic.ts) subtracts reclaimed observation tokens from prior reported usage; if compaction is still warranted (and passes the cache-rebuild ROI gate and 3-failure breaker), it summarizes safe history once and remeasures before recording the new user turn.

**During a turn**, the [request projection](../../packages/coding-agent/src/context/provider-input.ts) works on a copy through a **4-stage pressure pipeline** (see [Context and memory](context-and-memory.md)):

1. **Stage 1 — Ingest, deterministic crushing, dedupe, and idle sweep.** Apply per-tool history limits (64 KiB default, 32 KiB on entry). Shortened structured JSON outputs use [`smart-crusher.ts`](../../packages/coding-agent/src/context/smart-crusher.ts) (preserving keys, identifiers, and array boundaries); bulky diffs, grep listings, and test/build logs use [`log-crusher.ts`](../../packages/coding-agent/src/context/log-crusher.ts) (preserving verbatim error lines, stack traces, and summaries). Repeated outputs > 512 bytes collapse to 128-byte previews sharing a CAS handle, budgets latch monotonically across warm steps, and idle TTL expiry sweeps cold older observations (`>= 2` steps old) to 512 bytes.
2. **Stage 2 — Sawtooth pressure eviction (75% / 85%).** When over budget, Phase 1 sweeps older non-newest observations down to **75%** of budget (respecting the 2-turn hot window: cold non-error → cold error → hot small → hot large → hot error) so one prefix rewrite buys headroom for multiple cache-stable steps. Phase 2 runs chronological binary-search shrinking targeting **85%** of budget (non-errors before newest-batch errors). Retroactive edits invalidate affected OpenAI Responses continuation IDs.
3. **Stage 3 — Zero-LLM snip & write archiving.** `snipSupersededExplorations` collapses older read-only `Read`/`Glob`/`Grep` observations whose target was later edited or re-read into compact 1-line CAS-handle receipts without spending an LLM call. If still over budget, `archiveWrites` replaces settled `Write`/`Edit` arguments with the path and a non-executable `archivedArguments` reference while keeping originals in the journal.
4. **Stage 4 — Model-initiated active folding (`FoldContext`).** The model can call [`FoldContext`](../../packages/coding-agent/src/tools/fold-context-tool.ts) with a `spanKey`, concise `gist` (<= 2,048 chars), and optional `coveredToolCallIds` to fold a completed exploration span in the active context view without mutating durable journal history; covered observations remain queryable via `ReadToolResult`. If required input still exceeds budget, dispatch stops so you can inspect completed actions, run `/compact`, and continue.

### Recover the exact observation

Shortened previews, pre-spilled `Bash` outputs (512 KiB capture), spilled `CallMcpTool` results, archived edit inputs, and folded spans carry a 24-hex CAS handle (`ReadToolResult handle=…`). On desktop, [`TurnObservations`](../../packages/coding-agent/src/context/observations.ts) is backed by the **durable SQLite CAS + FTS5 store** (`blobs`, `artifact_handles`, `artifact_chunks`, `artifact_chunks_fts` in `sessions.db`), so handles survive restarts and cover `Read`, `Glob`, `Grep`, `Bash`, `RunToolProgram`, archived edits, and spilled `CallMcpTool` outputs.

[`ReadToolResult`](../../packages/coding-agent/src/tools/read-tool-result.ts) never re-executes the original tool and supports **4 retrieval modes**:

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

Use `/compact` when the session is idle. The desktop [compactor](../../packages/coding-agent/src/runtime/compaction/compactor.ts) handles manual and automatic compaction and shares the [summarizer](../../packages/coding-agent/src/context/compaction/summarizer.ts) with the [workspace harness](../../packages/coding-agent/src/harness/compaction.ts). Both run their configured `onBeforeCompact` / `onAfterCompact` hooks.

![Append-Only SessionTree, JsonlSessionStore & Cut-Point Compaction](../diagrams/harness/04-session-tree-compaction.svg)

*The workspace harness uses a session tree; desktop records checkpoints against completed SQLite history. Both keep tool calls and results paired across the cut point.*

1. **Choose coverage, ROI gate, and breaker.** Starting from the latest checkpoint, select a safely completed prefix (optionally leaving the last complete turn uncompacted when earlier new history exists and that turn fits 8,000 estimated tokens). For soft automatic triggers, the **cache-rebuild ROI gate** (`cut-point.ts`) skips compaction when `<= 2` steps remain or when KV-cache rebuild cost exceeds projected savings; hard context-window protection always overrides ROI. Three consecutive automatic compaction failures open the **circuit breaker** (`MAX_CONSECUTIVE_AUTO_COMPACTION_FAILURES = 3`), pausing auto-compaction until manual `/compact` or reset.
2. **5-class TypeCompact triage & durable constraint merge.** The [cut-point extractor](../../packages/coding-agent/src/context/compaction/cut-point.ts) classifies user statements into 5 tiers (`constraint`, `procedural`, `preference`, `belief`, `episodic`), merges previously persisted MVCC `session_constraints` with verified checkpoint constraints (ignoring fenced code, tool output, and spoofed tags; up to 12 items / 240 chars each / 1,600 chars total), and extracts file operations, `<verified-dead-ends>`, and `<eviction-landmarks>` (up to 16 retained CAS handles). Newly discovered constraints commit into durable `session_constraints` so they remain quarantined in `<session-constraints>` across future compactions.
3. **Hot-cache vs JSONL fallback planning.** When eligible (same model, no custom extension override), hot-cache compaction reuses the live prompt prefix with `toolChoice: 'none'` (default 128,000 tokens / 1 MiB ceiling). Otherwise, ordered [JSONL batches](../../packages/coding-agent/src/context/compaction/summary-input.ts) omit reasoning at 32,000 tokens per batch (up to 8 MiB source), with at most 4 overflow halvings and 64 total requests. Within `maxSummaryChars` (default 20,000), reserved structural blocks (constraints, file activity, `<verified-dead-ends>`, `<eviction-landmarks>`) are allocated before model prose.
4. **Deterministic validation and false-pass scrubbing.** Before committing, [`validateCompactionSummary`](../../packages/coding-agent/src/context/compaction/summarizer.ts) verifies non-empty prose, preserved active constraints, modified files, absence of fabricated file paths, and absence of false-pass claims contradicting unresolved failed `Bash` verification checks — deterministically scrubbing false-pass clauses and appending an explicit unresolved-failure notice.
5. **Atomic commit.** Desktop rechecks source coverage, source digest, and execution profile before writing the checkpoint via [checkpoint journal](../../src/main/ai/session/journal/checkpoints.ts). Failure or cancellation leaves the prior checkpoint intact; replay strips continuation IDs that could resurrect covered history while keeping eligible signed reasoning.

## 8. Memory, progress and the journal

For the CI investigation, "the path assertion failed on Windows" belongs in the conversation handoff; "use this command for every Windows build" belongs in approved project memory; raw command output belongs in the session journal and CAS blob store. See [Context and memory](context-and-memory.md) and [Storage and durability](storage-and-durability.md).

| Record | Scope and update rule |
| --- | --- |
| Tool journal & CAS | [Execution facts](../../src/main/ai/session/journal/tool-journal.ts) belong to their attempt; shortened model views never mutate stored records or blobs. |
| **PlanFence v2** task handoff | [`RecordTaskProgress`](../../packages/coding-agent/src/tools/task-progress-tool.ts) replaces this session's `goal`, `completed`, `next`, and `blockers`, capturing `.git/HEAD`, file and **`#symbol`** snippet SHA-256 fingerprints (size/mtime for files > 1 MiB), and **`memoryDependencies`** (`scope`/`key`/`revision`). `ReadTaskProgress` and automatic post-checkpoint reminders flag stale files, changed symbols, or drifted memory revisions (via `checkRevisions()`). An applied steering correction retires the stale reminder until progress is refreshed. |
| Bi-temporal MVCC memory | Stored in SQLite [`memory.db`](../../src/main/data/memory/migrations.ts) (`0001_memory_mvcc_bitemporal`) outside the workspace: up to **10,000 active records** and 1,000 tombstones per scope (`user` or `project`), up to 4 KiB per body. Every write allocates a monotonic `commit_seq` and appends an immutable `memory_versions` row (`getVersionHistory`, `asOf`, non-destructive `rollback`), verified by [`MemoryStoreMvcc.tla`](../../src/main/ai/memory/models/MemoryStoreMvcc.tla). |
| Checkpoint | Lossy summary over a completed prefix of one session; never stores preferences or authorizes commands. |

### How saved knowledge enters a request

* **Preview & snapshot isolation.** **Settings → Memory** previews recall and configures automatic recall, project inclusion, and topic limit (0–3). `openContext()` pins `snapshotCommitSeq` for turn snapshot isolation with read-your-own-writes while `checkRevisions()` inspects live head revisions for PlanFence v2.
* **4-slot TypeRetrieve + `taskPhase` + Hybrid BM25.** [Recall](../../src/main/ai/memory/recall.ts) samples both ends of long requests (<= 4,096 UTF-16 units), classifies deterministic `taskPhase` (`planning_or_qa`, `focused_execution`, `verification`), prefilters large corpora via `memory_fts` (top 64), and ranks candidates with Hybrid BM25 (asymmetric stemming, EN/ZH stopwords, Chinese bigrams, 1-edit Damerau-Levenshtein typo tolerance, 40-char proximity boost, and drift penalties). Within the **8 KiB** index budget, records pack across 4 slots: **Slot 0** pinned `constraint`/`hard_guardrail` (2.5 KiB reserved) → **Slot 1** explicitly named keys → **Slot 2** conditional `preference`/`default_policy` → **Slot 3** BM25 topics (`procedural`, `belief`, and `episodic` in `planning_or_qa`). Project keys shadow shared keys before excluding rejected entries.
* **6-state evidence verification & pre-edit hints.** [Evidence checks](../../src/main/ai/memory/evidence.ts) classify bound files/symbols across 6 states: `fresh`, `moved` (normalized-token SHA match or >= 0.92 token Jaccard to a unique symbol), `changed`, `unresolved`, `missing`, and `unverified`. On successful **`Read`** (and `Edit`/`Write` fallback if edited without a prior read), [`forFilePath`](../../src/main/ai/memory/memories.ts) returns up to **3** path-bound candidates and injects up to **2** pre-edit hint lines once per path per session (labeling rejected entries as warnings).
* **Inspect, update, taint hardening, and sibling sweep.** `SearchMemory` searches full records across scopes (default 10, max 20 within 16 KiB) with evidence-first `abstained`, `unmatchedTerms`, and `corpusMissing` diagnostics. Writes require approval in both modes, enforce optimistic concurrency (`expectedRevision`), and pass [safety checks](../../src/main/ai/memory/safety.ts). **Taint hardening** stamps agent writes with `sourceKind: 'assistant'` and context `taintLevel`, blocking `hard_guardrail` writes under `untrusted_context` (UI saves stamp `sourceKind: 'user'`). `ForgetMemory` runs an FTS5 **sibling sweep** returning up to 5 overlapping `relatedActiveKeys` on the receipt so related stale rules are not left behind. There is no background memory extraction.

[Memory contract](../../packages/coding-agent/src/memory/schema.ts) · [Revision filtering](../../packages/coding-agent/src/memory/reference.ts) · [Memory store](../../src/main/ai/memory/memories.ts)

## 9. Streaming, retries and recovery

The [display assembler](../../packages/coding-agent/src/presentation/display.ts) splits text around tool calls and applied corrections even when providers reuse a stream ID. The renderer batches text for up to 16 ms or 4,096 UTF-16 units and subscribes to the [transcript](../../src/renderer/hooks/chat/conversation-transcript.ts) with a 50 ms throttle; [chat activity](../../src/renderer/hooks/chat/use-chat-activity.ts) tracks pending replies and compactions independently.

| What happened | What Mico does |
| --- | --- |
| Transient provider failure before the first stream part | [Retry the prepared step](../../packages/agent-core/src/loop/model-step-retry.ts) within a shared allowance (default 4 retries/attempt, keeping settled tools; verified by [`ModelStepRetry.tla`](../../packages/agent-core/models/ModelStepRetry.tla)). In-stream `overloaded_error` is retryable `rate_limit`; HTTP 429 quota/billing exhaustion is non-retryable `quota`; `maxRetryAfterMs` rejects unbounded waits. Failures after streaming starts do not auto-retry. |
| Provider reports output length limit | Allow one continuation if no tool calls were emitted; a second limit fails the attempt. Truncated tool calls settle as errors without execution so the model can retry concisely. |
| Attempt reaches `maxSteps` | Stop before preparing another step with `StepLimitError` (`step_limit` failure code in `CodingAgent`). |
| Repeated or oscillating tool failures | [Loop guard](../../packages/agent-core/src/loop/repeated-tool-failures.ts) (verified by [`RepeatedToolFailures.tla`](../../packages/agent-core/models/RepeatedToolFailures.tla)) tracks identical failing batches and a 20-failure sliding window: warns at 3, disables tools at 5 while preserving tool declarations for caching, and clears matching targets on success. |
| Three consecutive single-op edits to one path | Prompt the model to inspect the diff and verify behavior when tools and budget allow. |
| Setup stalls or user cancels | Releases read-only waits while letting started tools settle; unknown outcomes block unsafe retries until reconciled. |
| App restarts or crashes mid-tool | [Startup](../../src/main/main.ts) marks interrupted runs before registering IPC. Normalized [`tool_ledger`](../../src/main/data/sessions/migrations.ts) tracks **8 states**: `accepted`, `started`, `settled`, `recorded`, `unknown_pending_reconcile`, `reconciled_completed`, `reconciled_failed`, and `reconciled_not_executed`. Unstarted `accepted` calls synthesize errors on [replay](../../src/main/ai/session/journal/replay.ts); interrupted `started` calls transition to **`unknown_pending_reconcile`**, blocking retry and compaction ([`runs.ts`](../../src/main/ai/session/runs.ts), verified by [`DurableJournal.tla`](../../packages/coding-agent/models/DurableJournal.tla)) until explicit [`reconcileToolExecution`](../../src/main/ai/session/sqlite-session-store.ts) records whether the tool `completed`, `failed`, or was `not_executed`. Resume follow-up queues explicitly. |

## 10. Inspect a run

Open **Runs** for status, timing, model steps, tool outcomes, steering counts, checkpoints, and usage (missing usage stays `null`/unknown). The [diagnostic query](../../src/main/ai/session/diagnostics.ts) executes zero-scan SQLite CTE aggregations directly over normalized tables (`runs`, `model_steps`, `tool_ledger`, `turn_steering`, `context_checkpoints`, `compaction_notices`) without scanning raw JSON payloads or truncating oversized events, reporting exact counts (`sampled: false`) across recent attempts alongside `getSessionCacheDiagnostics` prompt-cache metrics (`cachedInputTokens`, `cacheWriteTokens`, `cachedSteps`, `cacheWriteSteps`).

Run `/context` to inspect the last admitted request inline, including during a reply; it creates no turn and sends no model request. The [context measurement](../../packages/coding-agent/src/contracts/context-measurement.ts) reports the calibrated input estimate, limits, `shortenedToolResults`, `archivedToolInputs`, `cacheHitRate`, root `guidanceDiagnostics` (`AGENTS.md` > 32 KiB bloat warning), and an **8-bucket** additive token waterfall:

1. `systemAndTools` (with per-tool declaration token counts)
2. `workspaceGuidance`
3. `skillsAndMcpCatalog`
4. `recalledMemory`
5. `compactionCheckpoint`
6. `conversationText`
7. `toolObservations`
8. `reasoning`

A completed run alone never proves a diagnosis is right: inspect the failing assertion, approval outcomes, steering placement, and handoff state. See [Evaluation and verification](evaluation-and-verification.md) and [Architecture contracts](../design.md#main-ai-modules).
