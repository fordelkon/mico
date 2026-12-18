# How Mico runs a coding session

[简体中文](agent-harness.zh-CN.md) · [Architecture](harness-architecture.md) · [Interactive explorer](diagrams/harness-explorer.html) · [Evaluation and sources](harness-evaluation.md) · [Host integration](../packages/coding-agent/README.md)

You ask Mico to diagnose a CI failure and leave the files alone. While it reads the logs, you learn that Linux is fixed. Choose **Steer** to narrow the current investigation to Windows. Choose **Queue** to ask for a regression test in a separate turn. If a write is already waiting for approval, **Deny** it separately.

Mico's coding agent harness prepares model requests, executes tools and records what happened. **A preview on screen, a durable record and the input to the next model step can differ.** A command can show live output before it finishes. The journal can hold a complete tool result while the model receives a short preview and a way to read more.

Jump to [steering and queuing](#2-change-direction-during-a-reply) · [tools and workers](#4-choose-a-tool-for-the-investigation) · [input pressure](#6-what-happens-when-the-input-grows) · [checkpoints](#7-what-a-checkpoint-preserves) · [memory and progress](#8-memory-progress-and-the-journal) · [recovery](#9-streaming-retries-and-recovery)

## 1. From a message to a model step

A session contains user turns. Retrying a turn starts a new execution attempt. Each attempt can make several model requests, with tool work between them.

![Turn Lifecycle, Fail-Closed Security Gates & Tool Batching](diagrams/harness/02-execution-workflow.svg)

*End-to-end turn execution across admission (Stage 1), fail-closed extension & authorization gates (Stage 2, detailed in [Section 5](#5-authorization-and-external-tools)), sandboxed execution & journaling (Stage 3), and steering/follow-up closure (Stage 4). Open the [Interactive explorer](diagrams/harness-explorer.html) to inspect node sources and invariants.*

1. The [composer](../src/renderer/components/chat/composer/draft/composer-drafts.ts) expands long pastes. The [transport](../src/renderer/services/ai-transport/electron-chat-transport.ts) subscribes before sending the current message and selections through [preload](../src/preload/desktop-api.ts). It filters replies by request ID. [Main IPC](../src/main/ipc/register.ts) verifies the caller and [validates the request](../src/main/ipc/define-channel.ts) before passing it to the [session host](../src/main/ai/session/session-host.ts). The host rebuilds history from storage.
2. [CodingAgent](../packages/coding-agent/src/runtime/coding-agent.ts) coordinates active requests and summaries. [TurnExecutor](../packages/coding-agent/src/runtime/turn/executor.ts) manages the reply lifecycle and delegates setup to [turn admission](../packages/coding-agent/src/runtime/turn/admission.ts), which resolves model capabilities and thinking effort, captures workspace context and checks the pending request. One session can have one active reply. Other sessions can continue independently.
3. The [SQLite store](../src/main/ai/session/sqlite-session-store.ts) opens a transaction. [SessionRuns](../src/main/ai/session/runs.ts) pins the latest checkpoint to the turn, records the execution profile and consumes the matching queue head for a follow-up. A model change during setup takes precedence for future turns. A retry uses the original profile and checkpoint. [Models](../src/main/ai/models/models.ts) allows a corrected API key but rejects changes to the original model or endpoint.
4. The [provider factory](../packages/ai-providers/src/create-provider.ts) repairs history before the selected adapter serializes it. The [model loop](../packages/agent-core/src/loop/model-loop.ts) collects the [assistant stream](../packages/agent-core/src/loop/assistant-stream.ts), records the model step, then [dispatches eligible calls](../packages/agent-core/src/loop/tool-batch.ts). If the model asks to read A and B together and B finishes first, the desktop journals and displays B immediately. The next step sees A followed by B. On recovery, [tool replay](../packages/coding-agent/src/session/tool-replay.ts) restores the same order. A separate [title request](../packages/coding-agent/src/runtime/title-generator.ts) can name a new conversation without affecting the reply.

## 2. Change direction during a reply

| Action | Delivery and persistence |
| --- | --- |
| Keep typing | The text stays in the draft. Switching conversations leaves the running session active. |
| **Steer** | Send a plain-text correction to this attempt. Up to 32 updates per attempt, each up to 8,192 UTF-16 units after trimming. The window, session, request and client update ID identify the submission. Reuse that ID to confirm the same text. |
| **Queue** · Ctrl+Enter or Cmd+Enter | Save a separate plain-text follow-up. Each conversation holds up to 10 items, each up to 65,536 UTF-16 units. Edit, reorder, remove or pause them. Dispatch uses the selections in effect when the message is sent. |
| **Stop** | Cancel pending approval and signal active work to stop. Wait for settlement before sending again. Check the workspace for effects that may already have occurred. |

A correction moves from `pending` to `applied` or `expired`. Mico waits for the current model step and its tool batch, including any approvals. It includes pending corrections in arrival order, checks the budget and records application before dispatch. Even a text-only ending can lead to another step. **Applied confirms inclusion in the prepared request.** Delivery can still fail, and the model may ignore a correction. Unused corrections expire with the attempt.

Queued messages stay out of model history until accepted. The live session dispatches the head after a successful reply. Editing holds dispatch. Cancellation, failure or reopening pauses the queue until **Resume queue**. The admission transaction rechecks the head ID and text and removes it with the new turn. An admission failure leaves it queued.

[Steering journal](../src/main/ai/session/journal/steering.ts) · [Queue storage](../src/main/ai/session/follow-ups.ts) · [Queue dispatch](../src/renderer/hooks/chat/follow-up-queue.ts)

## 3. What the model sees

The [turn context builder](../packages/coding-agent/src/runtime/turn/context.ts) places workspace guidance, the admitted skill catalog and any MCP unavailability notice between the system message and the first user message. This lets later turns reuse an unchanged prefix. The [replay assembler](../src/main/ai/session/journal/replay.ts) marks the end of the original request and accepted context with `turnContextEnd`. Handoff reminders and memory references go there, ahead of replayed tool exchanges and corrections. A retry therefore keeps “Windows only” after the results it corrected.

| Source | How it enters the request |
| --- | --- |
| System policy and tools | Mico supplies the working rules and available tool definitions. Tool permissions are enforced at execution. |
| History | The pinned summary, uncovered history, current user message and accepted skill instructions form the durable part. The model can see more detail than the transcript displays. |
| Project guidance | At the workspace root, look for `AGENTS.override.md`, `AGENTS.md` and `CLAUDE.md` in that order. Use one file, up to 64 KiB, as attributed project context. Invalid or escaping files produce diagnostics. |
| Skills | The snapshot gives project entries precedence over same-name user entries. Descriptions and diagnostics are untrusted reference data. When space is scarce, the inline catalog can disappear. An explicit `$` invocation loads the exact user-invocable ID once and preserves its accepted instructions for retry. |
| Memory and handoff | The host can supply a scoped memory index. A qualifying handoff reminder gets spare space before the optional skill catalog. Neither source grants permission. |

`SearchSkills` returns automatically invocable metadata in pages of up to 16 KiB. `LoadSkill` loads instructions and `ReadSkillResource` reads a relative text resource within the skill directory. The formatted document and resource limits are 256 KiB and 48 KiB respectively. A skill with model invocation disabled needs explicit authorization for its exact ID in the current request. Skill tools cannot run bundled scripts.

[Project guidance](../packages/coding-agent/src/workspace/project-guidance.ts) · [Skill roots](../packages/coding-agent/src/skills/roots.ts) · [Skill snapshot](../packages/coding-agent/src/skills/snapshot.ts) · [Skill tools](../packages/coding-agent/src/tools/skill-tools.ts)

## 4. Choose a tool for the investigation

| What you know | How the agent can proceed |
| --- | --- |
| You know the file or the search pattern | `Read` pages up to 2,000 complete lines or 256 KiB of UTF-8 content from a line offset starting at 1. A single line over the byte limit requires skipping that line. `Glob` finds paths and `Grep` searches content. Independent safe calls can run together. |
| The next path depends on an earlier result | `RunToolProgram` chains 1–8 read operations. It keeps intermediate selections local and returns the final selection within 16 KiB. |
| The questions can be answered independently | `DelegateResearch` runs read-only workers. For example, ask one worker to locate CI configuration and another to trace the path assertion. Give each the relevant constraints. |
| You need the previous observation after the file changed | `ReadToolResult` retrieves a page from the current attempt's index. Use `Read` for the file as it exists now. |
| The user authorized a fix | `Edit` matches exact text first with a conservative fuzzy fallback, preserves UTF-8 BOM and line endings, and emits a windowed unified diff in structured `details`; same-path mutations serialize via canonical `withFileMutationQueue`. Both `Edit` and `Write` run a zero-dependency Node 22 syntax check on `.js`/`.mjs`/`.cjs` and `.ts`/`.mts`/`.cts` files (`stripTypeScriptTypes` + `node --check`). `Write` creates or replaces a whole file. `Bash` runs a non-login `-c` shell with `scrubbedParentEnv` under the host's approval and optional OS sandbox policy. Check the actual change and test result. |

### A dependent read

Suppose the first line of `ci/latest.txt` contains the relative path of the failing log. This is a sample `RunToolProgram` input, with illustrative paths.

```json
{
  "steps": [
    { "tool": "Read", "input": { "file_path": "ci/latest.txt" }, "select": { "take": 1 } },
    { "tool": "Read", "input": { "file_path": { "from_step": 1 } }, "select": { "contains": "AssertionError", "take": 5 } }
  ]
}
```

`from_step` starts at 1 and passes a string of at most 4,096 UTF-16 units. The program rejects forward and self references before reading files or asking for approval. Resolved arguments, paths, hooks and authorization are checked at each step. A selection filters by literal `contains`, then applies `skip` and `take`, then optionally `count`. A filtered page only establishes what appeared in that window.

### A delegated investigation

Each worker gets the assignment and project guidance with the selected provider. It inherits the parent's `cacheRetention` (defaulting to `'short'`), shares a batch cache-key prefix (`research-<toolCallId>`) across workers in the same call, maintains its own `TurnObservations` index, appends budget reminders persistently into worker history so KV prefixes stay intact, and exposes only `Read`, `Glob` and `Grep` (keeping tool declarations intact with negotiated `toolChoice: 'none'` on its final synthesis step to preserve prompt cache). The parent receives reports in assignment order, including individual failures. If every worker fails, the tool fails. Cancellation propagates to workers and waits for settlement.

| Budget | Limit |
| --- | --- |
| Dispatch | Up to 3 questions per call, 6 workers per parent attempt |
| Model and reads | 5 model steps, up to 4 read rounds and 8 calls per worker. The last step is for reporting. |
| Input | 32,000 estimated tokens per worker request. Each read has a 4,096-byte history allowance. Workers receive a reminder near the read limit. |
| Output and time | 512 KiB of serialized stream parts in total per worker, 8,192 UTF-16 units per report. At 120 seconds the runtime signals cancellation. |

[Workspace tools](../packages/coding-agent/src/tools/workspace-tools.ts) · [Read program](../packages/coding-agent/src/tools/tool-program.ts) · [Worker loop](../packages/coding-agent/src/tools/delegate-research-tool.ts)

## 5. Authorization and external tools

The desktop host records tool intent before dispatch. The [scheduler](../packages/coding-agent/src/tools/execution/batch.ts) snapshots the input and rechecks parallel eligibility when a [beforeToolCall hook](../packages/coding-agent/src/tools/execution/interceptors.ts) rewrites it. A hook error or timeout blocks the call. The [registry](../packages/coding-agent/src/tools/registry.ts) prepares the resulting input, checks permissions and records the start immediately before execution. When approval is required, [ToolApprovals](../src/main/ai/session/approvals.ts) accepts a decision only from the requesting window. The [renderer queue](../src/renderer/hooks/chat/pending-approvals.ts) tracks pending prompts separately from the transcript.

* **Local files.** The [path policy](../packages/coding-agent/src/tools/path-policy.ts) checks requested and resolved paths (normalizing NFKC, trailing dots, and Windows NTFS ADS suffixes) and rechecks targets after approval. `acceptEdits` can approve ordinary workspace file changes automatically. Project instruction files (`AGENTS.md`, `CLAUDE.md`), indirect-execution hook/config directories (`.git`, `.husky`, `.github`, `.mico`, `.claude`, `.vscode`, `.cursor`, `.codex`, `.pi`, `.agents`, `.gemini`, `.devcontainer`, `.idea`, `.direnv`), build, package, and shell startup configs (`package.json`, `Makefile`, `pyproject.toml`, `Cargo.toml`, `.cargo/config.toml`, `pnpm-workspace.yaml`, `.npmrc`, `.yarnrc*`, `.gitmodules`, `.env`, `.envrc`, `.pre-commit-config.yaml`, shell profiles), and registered project skill directories still require review. Optional `protectSensitiveReads` also gates reads of sensitive credential files (`.env*`, `.npmrc`, `.yarnrc*`, `.netrc`, `.pypirc`). A hook can deny an operation or require approval.
* **Commands.** `Bash` runs non-login `-c` shells with `scrubbedParentEnv` (stripping tokens, secrets, cloud/CI variables, and `ELECTRON_RUN_AS_NODE`), requires approval by default in both modes, and uses hardened `classifyBashCommandIntent` to surface deterministic `riskNotice` warnings for pipe-to-shell execution, base64/eval obfuscation, environment-variable binary hijacking (`GIT_SSH_COMMAND=`, `GIT_EXTERNAL_DIFF=`, `LD_PRELOAD=`, `NODE_OPTIONS=`), and destructive git/filesystem operations—with optional `autoAllowSafeCommands` (strictly validated `read_only` / `workspace_verify` commands) and `blockDangerousCommands` (hard-blocking `dangerous` commands even with auto-approving callbacks). `createLocalBashOperations` supports cross-platform OS write containment (`sandbox: 'seatbelt' | 'bwrap' | 'auto'` with `failClosed`, `deniedReadPaths`, and distinct runner-failure vs sandbox-denial classification). On Unix, commands run in detached process groups so cancellation or timeout terminates the entire process group, and `waitForChildProcess` applies a 100 ms dynamic post-exit pipe idle grace (`postExitPipeIdleMs`) so lingering background descendants holding pipes open do not hang completed commands. Scheduling a simple command alongside another read gives it no extra authority. The tool keeps the head and tail of oversized output within a 256 KiB capture budget. A command can have partial effects even on failure.
* **MCP.** A project turn uses a local snapshot of enabled tools. `SearchMcpTools` prioritizes exact names and returns complete schemas within 32 KiB per page. `CallMcpTool` requires the server ID, exact tool name, an arguments object up to 16 KiB and a separate approval. The host reuses a revision-pinned, mutex-serialized warm connection pool (`5 min` idle TTL, cancellable per-server queue, 1× pre-call reconnect on stale transport errors, per-call transient header cleanup, `notifications/tools/list_changed` live-catalog invalidation, bounded 3 s `terminateSession()`, and async 5 s quit drain) while rechecking the server and live catalog definition before every call with cached Ajv validators and `isMcpInputSchemaDeclarable()` property-name guards. The result envelope is bounded to 32 KiB. Treat server text as untrusted. See [MCP setup](mcp.md).
* **Denials.** During an attempt the [permission layer](../packages/coding-agent/src/tools/permissions.ts) suppresses another prompt for the same denied tool and input, including nested reads. Steering, saved memory and summaries cannot approve an operation.

## 6. What happens when the input grows

The [estimator](../packages/coding-agent/src/context/context-estimator.ts) counts the prepared messages and enabled tool definitions. `unicode-heuristic-v1` estimates each text field as 1 token per 4 ASCII code points plus 1 per non-ASCII code point, rounded up. The default application budget is **48,000 estimated tokens**. Provider framing, hidden state and actual billing can differ.

**Before a new turn**, [admission](../packages/coding-agent/src/runtime/compaction/automatic.ts) measures the required projection. If it exceeds budget and new safe history exists, Mico tries one automatic checkpoint and measures again. An oversized request can be refused before the user turn is recorded.

**During a turn**, the [request projection](../packages/coding-agent/src/context/provider-input.ts) works on a copy.

1. Apply tool-specific history allowances (64 KiB default), capping eligible observation tools at 32 KiB on first ingest so cached prefixes stay immutable across steps—while preserving OpenAI Responses `previous_response_id` on deterministic ingest caps (invalidating only on retroactive eviction or mutation). Identical local results over 512 bytes share a handle: the first occurrence remains intact in the prefix while later duplicates collapse to bounded previews up to 128 bytes. Session-scoped `TurnObservations` and `lastStepAtMs` persist across turns to trigger cross-turn idle-TTL cache sweeps; whenever an idle sweep or sawtooth eviction shortens an observation, `TurnObservations.latchBudget` latches that monotonic ceiling by deterministic `${toolCallId}:${contentHash}` identity (surviving `structuredClone` and replay) so later warm steps never re-inflate older previews and invalidate the newly cached prefix.
2. When estimated tokens exceed the application budget, perform sawtooth high-water batch eviction on older non-newest observations down to ~75% of budget in one pass (recovering multi-step cache stability), then shorten remaining observations chronologically if still over budget. Preserve complete search entries, indicate omissions and drop invalid pagination offsets. Narrow a truncated search. Research assignments and worker errors stay with their reports. Errors, action receipts and loaded skill instructions keep their normal allowances.
3. If necessary, replace the arguments of a successfully paired `Write` or `Edit` with a path and a non-executable `archivedArguments` reference. Recalculate the request so recent evidence can use the recovered space. The journal keeps original arguments and results.
4. If required input still exceeds budget, stop before dispatch. A settled partial reply can be saved as stopped and become eligible for compaction. Review completed actions, use `/compact` and continue. A provider context overflow does not automatically repeat a normal request.

### Recover the exact observation

When a preview contains `ReadToolResult handle=…`, the model can use the following input. Replace the sample handle with the 24 hexadecimal characters from that preview.

```json
{ "handle": "0123456789abcdef01234567", "find": "AssertionError", "limit": 512 }
```

`find` locates a literal match at or after `offset`. Offsets start at 0 and count UTF-16 units. `limit` accepts 2–4,096 and defaults to 4,096. Continue with the returned `nextOffset` and omit `find` to read contiguous pages. A null `nextOffset` marks the end. A page shortened for context resumes after its last intact character.

The [in-memory index](../packages/coding-agent/src/context/observations.ts) covers eligible successful `Read`, `Glob`, `Grep`, `Bash` and `RunToolProgram` results plus archived edit inputs. It cannot recover bytes the tool discarded, worker-internal reads, memory searches or MCP responses. A handle can expire when the source leaves replay. [Reading a page](../packages/coding-agent/src/tools/read-tool-result.ts) never runs the original action again.

## 7. What a checkpoint preserves

Use `/compact` when the session is idle. The desktop [compactor](../packages/coding-agent/src/runtime/compaction/compactor.ts) handles both manual and automatic compaction. It shares the [summarizer](../packages/coding-agent/src/context/compaction/summarizer.ts) with the [workspace harness](../packages/coding-agent/src/harness/compaction.ts). Each caller runs its own `onBeforeCompact` and `onAfterCompact` hooks when configured. A desktop checkpoint changes the starting point for future requests while preserving the conversation and journal.

![Append-Only SessionTree, JsonlSessionStore & Cut-Point Compaction](diagrams/harness/04-session-tree-compaction.svg)

*Append-only tree branching and tool-pair-safe cut-point compaction (`findSafeCutPoint` + cumulative `<read-files>` / `<modified-files>` carry-forward) used in L3 `createWorkspaceHarness` and mirrored in L4 desktop `SessionCompactor` checkpoints. Open the [Interactive explorer](diagrams/harness-explorer.html) for source links and invariants.*

1. **Choose coverage.** Start from the latest checkpoint and a safely completed prefix beyond it. With no new safe coverage, send no summary request. Keep the latest complete turn verbatim if an earlier uncovered prefix exists and the tail fits 8,000 estimated tokens. Automatic admission also reserves room for the largest projected summary, captured context, tools and the incoming request.
2. **Plan batches.** When a single-batch compaction shares the live session prefix (system, attributed context including `LocalContextSnapshot` / Ring-1 guidance, tools with negotiated `toolChoice: 'none'`, bounded compaction `thinkingEffort`, and active cache retention) and fits within its unlocked 128,000-token (or model window) budget, the summarizer reuses that hot prompt cache with a trailing instruction (stripping any `<analysis>` scratchpad and emitting `compaction` telemetry spans) and falls back cleanly to cold JSONL batching on tool-call rejection or overflow. Cold [summary planning](../packages/coding-agent/src/context/compaction/summary-input.ts) keeps evidence in order, omits reasoning and tries to keep a tool exchange together. For an oversized exchange it can include the start of the result with the call. Fragment metadata records the message, part and UTF-16 range. The [summary instructions](../packages/coding-agent/src/prompt/summary-instructions.ts) enforce Constraint Pinning while `extractPinnedConstraints` deterministically carries genuine user-authored hard prohibitions and invariants forward in an immutable `<pinned-constraints>` block—accepting `<pinned-constraints>` XML only from verified checkpoint replay messages and stripping fenced code blocks or raw tags in normal user text to block Compaction-Eviction injection—alongside cumulative `<read-files>` and `<modified-files>` sections across repeated compactions. Bounded summary assembly reserves character budget for `<pinned-constraints>` and file-operation sections before truncating prose. Verify consequential claims against original evidence.
3. **Bound retries.** The cold path accepts up to 8 MiB of source material and starts with 32,000 estimated input tokens per batch. On a recognized context overflow, keep the fixed cost and halve the remaining evidence budget, with up to four smaller retries. Both paths share the 64-request limit and a default output ceiling of 20,000 characters.
4. **Commit once.** Interim summaries stay in memory. The compactor rechecks the execution profile. The [checkpoint journal](../src/main/ai/session/journal/checkpoints.ts) verifies the completed boundary and recomputes the source digest, excluding earlier checkpoint and notice events. Failure or cancellation preserves the prior checkpoint. Replay drops OpenAI Responses continuation IDs that could bring back covered history and can retain signed reasoning.

## 8. Memory, progress and the journal

For the CI investigation, “the path assertion failed on Windows” belongs in the conversation handoff. “Use this command for every Windows build in this project” may be worth saving as approved project memory. The original command result belongs in the journal.

| Record | Scope and update rule |
| --- | --- |
| Tool journal | [Execution facts](../src/main/ai/session/journal/tool-journal.ts) belong to their attempt. A shortened model input leaves these facts untouched. |
| Task handoff | `RecordTaskProgress` replaces the session snapshot of `goal`, `completed`, `next` and `blockers` and stamps SHA-256 `dependencies` for referenced workspace files (plus size/mtime tracking for files over 1 MiB). Async `ReadTaskProgress` reads the most recent successful settlement, including after compaction, and both `ReadTaskProgress` and `prepareHandoff` verify PlanFence currency against disk (rejecting symlink escapes) and append a `[Derivation currency warning]` when referenced files changed. Another conversation in the same project has its own handoff. |
| Saved memory | User scope spans projects. Project scope requires a registered project ID and survives a rename. The desktop stores each scope outside the workspace under application data. |
| Checkpoint | A generated summary covers a specific prefix of one session. It may omit details. It cannot save a preference or authorize a command. |

The [automatic reminder](../src/main/ai/session/sqlite-session-store.ts) requires outstanding work, a handoff covered by the pinned checkpoint and spare input space. A later applied correction retires that reminder until progress is refreshed. Pending and expired corrections do not retire the saved handoff. An explicit successful read or update in replay suppresses the reminder. **Handoff** and a manual read can still show the historical record.

### How saved knowledge enters a request

* **Recall.** The [index](../src/main/ai/memory/recall.ts) uses user-authored text. For long requests it samples both ends within 4,096 UTF-16 units. It normalizes full-width forms, splits acronyms and camelCase identifiers (such as `HTTPServer` → `http server`), extracts CJK bigrams, and ranks candidates with unified BM25 scoring. A named key or at least two matching terms can qualify a topic. Project entries shadow matching user keys in this index, verify `evidencePaths` SHA-256 fingerprints within the workspace (annotating `[Stale memory: ...]` when referenced files changed), and escape `<` as `\u003c` during serialization so recalled entries cannot inject control tags. Named topics, preferences and other relevant topics share 8 KiB, with at most 3 topic summaries in total.
* **Lookup.** `SearchMemory` searches full records in the selected scope or both available scopes. All whitespace-separated terms must match. Exact keys rank first. The default is 10 entries, up to 20, within a 16 KiB serialized result. The model can narrow the query if entries were omitted.
* **Change.** `RememberMemory` and `ForgetMemory` require approval in both permission modes. Before persisting any write, deterministic anti-poisoning checks (`assertSafeMemoryWrite`) block credentials/secrets, prompt-injection or control-tag override payloads, and hidden zero-width or bidirectional Unicode characters. Use `expectedRevision` 0 for a new key and the current revision for updates or deletion. On conflict, inspect the current record before deciding again. Deletion leaves a tombstone to block stale writes. Forgetting a missing key creates no tombstone.
* **Refresh.** A successful receipt removes an older summary for the same scope and key from subsequent steps. Earlier conversation history remains. Read the new body explicitly when needed. The [memory owner](../src/main/ai/memory/memories.ts) limits each scope to 200 keys including tombstones and 2 MiB, writes JSON atomically with POSIX `0o600` permissions, and bounds a single record body to 4 KiB. Recall is lexical and the agent does not automatically extract memories in the background.

[Memory contract](../packages/coding-agent/src/memory/schema.ts) · [Revision filtering](../packages/coding-agent/src/memory/reference.ts) · [Progress tools](../packages/coding-agent/src/tools/task-progress-tool.ts)

## 9. Streaming, retries and recovery

The [display assembler](../packages/coding-agent/src/presentation/display.ts) separates text around tool calls and applied corrections even if the provider reuses a stream ID. The renderer batches adjacent text for up to 16 ms or 4,096 UTF-16 units and flushes before a different block or normal completion. The [message list](../src/renderer/components/chat/conversation/chat-message-list.tsx) subscribes to the [transcript](../src/renderer/hooks/chat/conversation-transcript.ts) with a 50 ms throttle. [Chat activity](../src/renderer/hooks/chat/use-chat-activity.ts) tracks pending responses and compactions independently. Stopping locally can discard unsent display fragments. The host owns the stored snapshot.

| What happened | What Mico does |
| --- | --- |
| A transient provider failure before the first stream part | [Retry the same prepared step](../packages/agent-core/src/loop/model-step-retry.ts) within a shared allowance, by default up to 4 retries across the attempt, keeping earlier tool settlements. In-stream `overloaded_error` is classified as retryable `rate_limit`, while HTTP 429 billing/quota exhaustion is non-retryable, and a `Retry-After` ceiling guard (`maxRetryAfterMs`) rejects excessive or unbounded waits. A failure after streaming starts ends automatic retry for that step. |
| The provider reports an output length limit without tool calls | Allow one continuation. A second length limit ends the attempt with an error. Tool calls emitted inside a `length`-truncated response are never dispatched; they settle immediately as truncation errors so the model can retry concisely. |
| The attempt reaches a configured `maxSteps` budget | Stop before dispatching another model step with `StepLimitError` (mapped to the `step_limit` failure code in `CodingAgent`). |
| The same batch fails repeatedly or oscillates across tools | [Warn after 3 consecutive identical failures or 3 repeated failures in a 20-entry sliding window; escalate to tool disable after 5](../packages/agent-core/src/loop/repeated-tool-failures.ts) (preserving `tools` with negotiated `toolChoice: 'none'` whenever `cacheRetention !== 'none'` so the prefix stays warm) and ask for a summary. Target-scoped clearing removes prior failures for a file path or command once it succeeds without clearing unrelated failing targets. Further calls after withdrawal receive errors without execution. |
| Three consecutive single-operation rounds successfully change the same file path | When tools and space remain, prompt the model to inspect the diff and verify behavior. The reminder cannot establish that verification passed. |
| Setup stalls or the user cancels | Cancellation releases the wait for read-only setup. The underlying lookup may finish later. Started tools still need to settle. If a start has no known result, inspect the workspace before continuing. Recovery blocks an unsafe retry. |
| The app restarts | [Startup](../src/main/main.ts) marks interrupted runs before registering IPC handlers. [Replay](../src/main/ai/session/journal/replay.ts) restores recorded text, tool exchanges and applied corrections. An unstarted call gets an error result. A started call without a recorded outcome blocks retry. Resume the queue explicitly. |

## 10. Inspect a run

Open **Runs** for attempt status, timing, model steps, tool outcomes, corrections, checkpoint events and available usage (including `cachedInputTokens` and `cacheWriteTokens` when reported, also summarized per session via `getSessionCacheDiagnostics` without widening `SessionDiagnosticsSchema`). The [diagnostic snapshot](../src/main/ai/session/diagnostics.ts) keeps prompts, arguments and result bodies out of the report. Detail sampling covers the latest 10 attempts and at most 128 recent model or tool events per attempt, skipping payloads over 8 KiB. Missing usage means unknown. Denials are counted from structured `trace.errorKind = 'denied'` (with a legacy message fallback for older rows), including suppressed repeats. Repeated failures here count failures of the same tool name, while the loop guard compares entire batches.

The input estimate describes the last admitted request. The [measurement event](../packages/coding-agent/src/contracts/context-measurement.ts) can also report `shortenedToolResults` and `archivedToolInputs`. A rejected next step may leave the last admitted estimate on screen. Check the error and completed actions before retrying.

For the Windows example, check the actual failing assertion, the approval outcome, the correction's position and the saved handoff. A completed run alone cannot prove that the diagnosis was right. See the [reproducible checks and open questions](harness-evaluation.md) and [architecture contracts](design.md#main-ai-modules).
