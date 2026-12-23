# How Mico runs a coding session

[简体中文](agent-harness.zh-CN.md) · [Architecture](harness-architecture.md) · [Interactive explorer](diagrams/harness-explorer.html) · [Evaluation and sources](harness-evaluation.md) · [Host integration](../packages/coding-agent/README.md)

You ask Mico to diagnose a CI failure and leave the files alone. While it reads the logs, you learn that Linux is fixed. Choose **Steer** to narrow the current investigation to Windows. Choose **Queue** to ask for a regression test in a separate turn. If a write is already waiting for approval, **Deny** it separately.

Mico's coding agent harness prepares model requests, executes tools and records what happened. **A preview on screen, a durable record and the input to the next model step can differ.** A command can show live output before it finishes. The journal can hold a complete tool result while the model receives a short preview and a way to read more.

Jump to [steering and queuing](#2-change-direction-during-a-reply) · [skills](#3-what-the-model-sees) · [tools and workers](#4-choose-a-tool-for-the-investigation) · [approval and MCP](#5-authorization-and-external-tools) · [input pressure](#6-what-happens-when-the-input-grows) · [checkpoints](#7-what-a-checkpoint-preserves) · [memory and progress](#8-memory-progress-and-the-journal) · [recovery](#9-streaming-retries-and-recovery) · [run details](#10-inspect-a-run)

## 1. From a message to a model step

A session contains user turns. Retrying a turn starts a new execution attempt. Each attempt can make several model requests, with tool work between them.

![Turn Lifecycle, Fail-Closed Security Gates & Tool Batching](diagrams/harness/02-execution-workflow.svg)

*Follow the request through admission, [authorization](#5-authorization-and-external-tools), execution and settlement. The [interactive explorer](diagrams/harness-explorer.html) links each stage to its source.*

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

The [turn context builder](../packages/coding-agent/src/runtime/turn/context.ts) prepares a request in layers. The order lets providers reuse a stable beginning when the inputs stay the same. Follow the [context and MCP approval map](diagrams/mico-context-assembly.html) to see which data stays local and which reaches the model or server.

| Position | What goes there |
| --- | --- |
| Before history | System policy, then attributed project guidance, project references, an MCP availability warning if needed and an optional skill directory. Tool definitions accompany the request. The runtime checks permissions on every call. |
| Through the current request | The pinned checkpoint if any, uncovered history, the user message and any explicitly invoked skill instructions. The [replay assembler](../src/main/ai/session/journal/replay.ts) marks this boundary with `turnContextEnd`. |
| At the boundary | Relevant skill suggestions, an eligible handoff and the scoped memory index. These precede the current attempt’s tool exchanges and corrections. On retry, “Windows only” still follows the results it corrected. |
| As work continues | Successful `Read`, `Edit` or `Write` calls can add scoped instructions near the next step’s tail. Budget reminders can appear in the request without entering the stored conversation. |

The first step includes memory in its base estimate. With the remaining space it considers the static skill directory, handoff and request-specific suggestions in that order. It keeps those choices for the attempt. [Root guidance](../packages/coding-agent/src/workspace/project-guidance.ts) uses one file up to 64 KiB, in priority order `AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`. Keep rules needed before any edit at the root. A nested file discovered after an edit cannot govern that edit retroactively.

### Find and invoke a skill

Mico limits catalog descriptions to 1,024 UTF-16 units and preserves the complete `SKILL.md` for inspection. It accepts `allowed-tools` as a string or a list of strings for compatibility. Tool access and approvals still follow Mico's settings and hooks.

1. The [snapshot](../packages/coding-agent/src/skills/snapshot.ts) captures skill documents locally. [Project roots](../packages/coding-agent/src/skills/roots.ts) win over same-name user entries. Disabling the winner does not activate a shadowed copy. Check **Settings → Skills** for diagnostics.
2. The [directory](../packages/coding-agent/src/prompt/agent-instructions.ts) considers only model-invocable skills. Up to 4 KiB of ID and description rows can stay in the prefix. If all rows do not fit, it tries the entire project subset, otherwise just an availability count. Without an explicit invocation, Mico can suggest up to three remaining matches in a separate 2 KiB row budget. It uses the first 8,192 UTF-16 units of the current text, favoring exact names, then name and description overlap, including Chinese character pairs. Suggestions carry no authorization.
3. [`SearchSkills`](../packages/coding-agent/src/tools/skill-tools.ts) pages through eligible metadata in up to 16 KiB. `LoadSkill` returns instructions by ID or exact name. `ReadSkillResource` reads a relative text resource on demand inside the skill directory. Formatted limits are 256 KiB and 48 KiB respectively. These tools cannot execute scripts.
4. Select a user-invocable skill with **$** to include its instructions directly. Only that exact ID is authorized for manual-only access in this request. A retry reuses the accepted instructions. Start a new turn to pick up changes.

### Save a reusable workflow

After the Windows fix, suppose the important lesson was how to reproduce a path mismatch, decide which separator to normalize and verify the result. To receive proposals, enable **Settings → Skills → Suggest reusable skills** and keep **Workspace · .agents** enabled. This option starts off.

In the full desktop workspace, a successful `Edit` or `Write` followed by a successful recognized `Bash` check such as `pnpm test` can trigger one reminder. A masked exit such as `pnpm test || true` does not qualify. Another successful edit before saving closes that opportunity. The reminder asks the model to skip routine work, existing skills and private details. It is a heuristic and cannot prove that the check covered the change.

Review the name, trigger and steps before approving [`SaveSkill`](../packages/coding-agent/src/tools/save-skill.ts). Even `acceptEdits` requires approval. The tool checks the text and destination, then creates `.agents/skills/learned-<name>/SKILL.md` exclusively. Denial leaves the proposal unsaved. An existing file cannot be overwritten by this tool. Updating one requires a separately reviewed file edit. After creation, select `$learned-<name>` on a later turn. The saved skill has `disable-model-invocation: true`.

## 4. Choose a tool for the investigation

| What you know | How the agent can proceed |
| --- | --- |
| You know the file or the search pattern | [`Read`](../packages/coding-agent/src/tools/filesystem/read-tool.ts) accepts a 1-based offset, up to 2,000 complete lines or 256 KiB per page. An unbounded large source read can return imports and a symbol outline. Request the exact range next. Generated lockfiles under the guard require `limit` ≤ 200 or `Grep`. `Glob` locates paths. Independent safe calls can run together. |
| The next path depends on an earlier result | `RunToolProgram` chains 1–8 read operations. It keeps intermediate selections local and returns the final selection within 16 KiB. |
| The questions can be answered independently | `DelegateResearch` runs read-only workers. For example, ask one worker to locate CI configuration and another to trace the path assertion. Give each the relevant constraints. |
| You need the previous observation after the file changed | `ReadToolResult` follows a retained handle in the session index. Use `Read` for the file as it exists now. |
| The user authorized a fix | `Edit` tries exact text, then a conservative fuzzy match. It preserves the UTF-8 BOM and line endings. `Write` creates or replaces the file. Same-path changes run in order. Syntax checks for supported JavaScript and TypeScript files cannot establish behavior. Inspect the diff and run relevant tests through `Bash`. |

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

Use the default `isolated` mode for an independent check. The worker gets its assignment and project guidance. `fork` can reuse a settled parent prefix, including the parent’s tool definitions. If that prefix is unavailable, expired or disallowed, the worker runs in isolation. Both modes enforce only `Read`, `Glob` and `Grep` at execution. Pass verified locations and label hypotheses so the worker knows what to recheck.

Each worker has a separate observation index. Reports return in assignment order alongside individual failures. If every worker fails, the call fails. Cancellation propagates and waits for settlement.

| Default limits | Scope |
| --- | --- |
| 3 questions per call, 6 workers per parent attempt | A host can lower the limits or disable delegation. |
| 5 model steps, 4 read rounds, 8 read calls | The last step is for reporting. |
| 32,000 estimated input tokens for an isolated request | A fork accounts for the inherited prefix and can use a larger budget. Each worker read has a 4,096-byte history allowance. |
| 512 KiB of serialized stream parts, 8,192 UTF-16 units per report | The runtime signals cancellation at 120 seconds by default. |

[Workspace tools](../packages/coding-agent/src/tools/workspace-tools.ts) · [Read program](../packages/coding-agent/src/tools/tool-program.ts) · [Worker loop](../packages/coding-agent/src/tools/delegate-research-tool.ts)

## 5. Authorization and external tools

The desktop host records tool intent before dispatch. The [scheduler](../packages/coding-agent/src/tools/execution/batch.ts) snapshots the input and rechecks parallel eligibility when a [beforeToolCall hook](../packages/coding-agent/src/tools/execution/interceptors.ts) rewrites it. A hook error or timeout blocks the call. The [registry](../packages/coding-agent/src/tools/registry.ts) prepares the resulting input, checks permissions and records the start immediately before execution. When approval is required, [ToolApprovals](../src/main/ai/session/approvals.ts) accepts a decision only from the requesting window. The [renderer queue](../src/renderer/hooks/chat/pending-approvals.ts) tracks pending prompts separately from the transcript.

| Operation | What to check before proceeding |
| --- | --- |
| Local files | The [path policy](../packages/coding-agent/src/tools/path-policy.ts) checks requested and resolved paths and rechecks a file target after consent. `acceptEdits` can allow ordinary workspace writes. Project guidance, skill directories, hooks, build configuration and shell startup files stay protected. Hosts can require approval for sensitive reads. |
| Commands | `Bash` runs a non-login shell with a filtered environment. By default both modes require approval. Review the actual command and risk notice. Optional host policies can allow classified safe commands, block dangerous commands or add OS isolation. Check the workspace after failure. The 256 KiB output capture preserves the head and tail. |
| Lasting changes | `RememberMemory`, `ForgetMemory` and `SaveSkill` need approval in both modes. A successful test, a remembered preference or a steering message cannot authorize a write. |
| Denial | The [permission layer](../packages/coding-agent/src/tools/permissions.ts) suppresses another prompt for the same denied tool and input during the attempt, including nested reads. Changing the request requires a new decision under the [policy](../packages/coding-agent/src/tools/permission-policy.ts). |

### MCP

Mico lets the model find selected tools in project conversations. You review the server once during setup and **approve each external call separately**. Server settings apply across projects in this installation.

[Interactive context diagram](diagrams/mico-context-assembly.html) · [Agent integration](../packages/coding-agent/README.md#connect-mcp-tools)

<details>
<summary>Add and review a server</summary>

Open **Settings → MCP servers → Add server**. Enter a recognizable name and choose a transport.

| Transport | What to enter | What **Discover tools** does |
| --- | --- | --- |
| **Streamable HTTP** | An HTTPS endpoint. HTTP is accepted for `localhost`, `127.0.0.1` and `[::1]`. Omit credentials, query parameters and fragments. | Contacts the specified endpoint without following redirects or sending ambient browser credentials. |
| **Local stdio** | An executable name or absolute path in **Executable**. Put each argument on a separate line in **Arguments**. | Shows a native confirmation with the program and arguments. **Run program** starts it in your home directory, outside a sandbox, with your account's permissions. It can perform actions immediately. |

**Keep secrets out of connection fields.** Mico stores destinations, arguments, selections and cached tool definitions in plain text in `mcp-servers.json` under the application data directory. OAuth and custom authorization headers are unsupported. Only connect to a service or program you trust.

If you already have a configuration, choose **Import JSON → Preview**. The [importer](../src/renderer/components/settings/mcp/import-servers.tsx) accepts an `mcpServers` object with 1–16 named entries, each containing `url` or `command` with optional `args`. Omit headers, environment variables and secrets. Preview is local. Choose **Review** for one entry to open a disabled draft.

1. Choose **Discover tools**. Check the reported server name and version, then read the tool descriptions.
2. Under **Allowed tools**, select only the tools you need. Turn on **Enable server** and choose **Save server**. You can also save a disabled server.
3. Start a new turn in a registered project. Try asking “Which tools are available from my build service?” Mico searches the saved catalog locally without launching or contacting the server.

Changing the destination or refreshing discovery clears the draft selection and disables the draft. **Saved permissions remain active until you save changes.** To revoke access immediately, switch the server off in the list or remove it. Removal preserves existing conversation history.

</details>

#### Inspect an MCP tool before calling it

For an enabled catalog the agent declares only `SearchMcpTools` and `CallMcpTool` for MCP. Search matches tool names, server names, top-level parameter names and tool descriptions, with exact tool names first. Above 16 tools or 12 KiB of combined schemas, multi-match keyword searches default to five summaries. Browsing without keywords retains byte-based paging. Use `nextOffset` as the next `offset` or specify `limit`. Request summaries with `includeSchema: false` or fetch a full schema with `serverId`, `exactTool` and `includeSchema: true`.

`CallMcpTool` takes a `serverId`, an exact `tool` name and an `arguments` object. Mico checks the saved configuration revision and arguments against the reviewed schema before prompting. Review the **destination, tool name and exact arguments** on the approval card. Automatic file-edit approval never covers MCP.

- **Allow once** authorizes this request. Mico repeats the local checks, opens or reuses a connection and checks the server identity, version and selected tool definition before sending the arguments. A local program can start again at this point.
- **Deny** prevents this call from reaching the server. Mico suppresses repeat prompts for the same tool and input during this attempt.
- **Stop or timeout after approval** can leave the outcome unknown. Check the external system before repeating the action. Saving a change or removing the server invalidates pending approvals for the old revision but cannot undo a dispatched action.

Treat descriptions, schemas and results as untrusted data. Arguments and returned text can be saved in the transcript and sent to your configured model. Redaction covers some common credential formats and cannot guarantee that all secrets are removed.

The client prefers text and otherwise serializes structured content. It can prune empty JSON fields and shorten large results. Check `isTruncated` and any shortening notice before relying on completeness. See [search and approval tests](../packages/coding-agent/src/tools/mcp-tools.test.ts).

<details>
<summary>Diagnose a connection</summary>

Use **Refresh server status** to read the [local connection state](../src/main/ai/mcp/servers.ts) for enabled servers. This does not probe the network or reload tool definitions.

| Status or symptom | What to check |
| --- | --- |
| **Idle** | No pooled connection is open. This is normal before the first approved call or after idle eviction. |
| **Connecting** / **Session open** | Mico is opening a connection or has an open session. Each call still requires approval. |
| **Catalog changed** or a definition mismatch | The server signaled a tool-list change or a live check found a mismatch. Open **Manage tools** or edit the server, choose **Discover tools**, review and reselect tools, enable and save, then start a new turn. |
| Discovery fails or a tool is missing | Verify the URL or executable, server availability and tool support. Unsupported schemas can exclude individual tools. Check selection, enablement and project registration. |
| Cannot save or enable | Select at least one tool to enable a server. Disabled servers still consume the shared selection quota. Deselect unused tools or remove a server. |
| Settings cannot load | Back up `mcp-servers.json` before repairing it, then reopen Mico. Invalid or oversized settings disable MCP while ordinary conversations remain available. |

</details>

<details>
<summary>Compatibility, limits and connection lifecycle</summary>

Mico supports the tools portion of [MCP discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover) over [Streamable HTTP and stdio](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports). Only the initial discovery probe can fall back to session-based initialization. The client does not expose resources, prompts, embedded MCP Apps, interactive follow-up requests or media output.

| Scope | Limit |
| --- | --- |
| [Saved configuration](../src/shared/ipc/schemas/mcp.ts) | 16 servers, 32 selected tools across all servers, 4 MiB total. |
| Discovery per server | 64 reported tools including exclusions, 16 pages and a 256 KiB catalog. |
| [Input validation](../src/main/ai/mcp/tool-input.ts) | Object schemas up to 16 KiB, 128 nodes and depth 8. Property names use 1–64 ASCII letters, digits, underscores, periods or hyphens. Regular expressions, references and schema composition are unsupported. |
| [Model-facing tools](../packages/coding-agent/src/tools/mcp-tools.ts) | 16 KiB of call arguments. Search pages and result envelopes each cap at 32 KiB. Inline text caps at 12 KiB. |

- Manual discovery uses a temporary connection. Approved calls queue one at a time per server and configuration revision. A waiting call can be cancelled independently. Discovery has a 30-second deadline. Each pooled attempt starts a separate 30-second deadline after the queue wait.
- The [connection](../src/main/ai/mcp/connection.ts) checks the current tool list before dispatch. For modern HTTP, `Mcp-Name` and any mirrored `Mcp-Param-*` headers are scoped to `tools/call`. An eligible transport failure on a reused connection can trigger one reconnect before dispatch. Mico never automatically replays a dispatched call.
- Mico retires connections after five idle minutes, on settings changes, transport failure or definition drift. For a stateful HTTP session it attempts to close the session with `DELETE` under a separate three-second deadline. Shutdown waits up to five seconds for connections to close. See [server lifecycle tests](../src/main/ai/mcp/servers.test.ts).

</details>

## 6. What happens when the input grows

The [estimator](../packages/coding-agent/src/context/context-estimator.ts) counts messages and tools. It estimates a token per four ASCII code points and one per non-ASCII code point, rounding each field up. Actual provider limits and billed usage may differ.

**Size the request.** A known [model window](../packages/coding-agent/src/contracts/context-budget.ts) replaces the desktop fallback of 48,000 estimated input tokens. Reserve the configured maximum output or, if blank, a quarter of the window rounded up, capped at 16,384. For example, 8,192 tokens with no output setting leave **6,144** for input. An explicit host ceiling can lower this allowance.

**Before a new turn**, [admission](../packages/coding-agent/src/runtime/compaction/automatic.ts) checks the required input. Prior reported usage adjusted for reclaimed space can trigger early compaction. If the estimate itself exceeds budget, Mico can summarize new safe history once and remeasure. If the request still cannot fit, admission fails before recording the new user turn. Three consecutive automatic failures suspend further automatic attempts. Manual compaction remains available.

**During a turn**, the [request projection](../packages/coding-agent/src/context/provider-input.ts) works on a copy.

1. Apply tool-specific history limits (64 KiB by default) and cap eligible observations at 32 KiB on entry. Repeated local output above 512 bytes can share a handle. Later copies shrink to previews of up to 128 bytes. Shortened results keep their lower limits across warm steps. An idle cache sweep can trim older results.
2. Above budget, shorten older observations in a group, aiming for about 75% of the allowance. If needed, reduce other observations in chronological order. Search pages retain complete entries and discard invalid offsets. Narrow an incomplete search. Worker errors stay paired with assignments. A change to previously referenced history can invalidate an OpenAI Responses continuation ID.
3. If necessary, replace the arguments of a successfully paired `Write` or `Edit` with a path and a non-executable `archivedArguments` reference. Recalculate the request so recent evidence can use the recovered space. The journal keeps original arguments and results.
4. If required input still exceeds budget, stop before dispatch. A settled partial reply can be saved as stopped and become eligible for compaction. Review completed actions, use `/compact` and continue. A provider context overflow does not automatically repeat a normal request.

### Recover the exact observation

When a preview contains `ReadToolResult handle=…`, the model can use the following input. Replace the sample handle with the 24 hexadecimal characters from that preview.

```json
{ "handle": "0123456789abcdef01234567", "find": "AssertionError", "limit": 512 }
```

`find` locates a literal match at or after `offset`. Offsets start at 0 and count UTF-16 units. `limit` accepts 2–4,096 and defaults to 4,096. Continue with the returned `nextOffset` and omit `find` to read contiguous pages. A null `nextOffset` marks the end. A page shortened for context resumes after its last intact character.

The [in-memory index](../packages/coding-agent/src/context/observations.ts) covers eligible successful `Read`, `Glob`, `Grep`, `Bash` and `RunToolProgram` results plus archived edit inputs. It cannot recover bytes the tool discarded, worker-internal reads, memory searches or MCP responses. After compaction the session can retain up to 16 referenced handles. A handle can expire when the source leaves replay or the in-memory state is lost. [Reading a page](../packages/coding-agent/src/tools/read-tool-result.ts) never runs the original action again.

## 7. What a checkpoint preserves

Use `/compact` when the session is idle. The desktop [compactor](../packages/coding-agent/src/runtime/compaction/compactor.ts) handles both manual and automatic compaction. It shares the [summarizer](../packages/coding-agent/src/context/compaction/summarizer.ts) with the [workspace harness](../packages/coding-agent/src/harness/compaction.ts). Each caller runs its own `onBeforeCompact` and `onAfterCompact` hooks when configured. A desktop checkpoint changes the starting point for future requests while preserving the conversation and journal.

![Append-Only SessionTree, JsonlSessionStore & Cut-Point Compaction](diagrams/harness/04-session-tree-compaction.svg)

*The workspace harness uses a session tree. The desktop records checkpoints against completed SQLite history. Both preserve paired calls and results across the replay boundary.*

1. **Choose coverage.** Start at the latest checkpoint and find a new, safely completed prefix. With no new coverage, skip generation. The desktop can leave the last complete turn outside the summary if earlier new history exists and the turn fits 8,000 estimated tokens. Automatic admission also reserves room for the maximum projected summary, context, tools and incoming request.
2. **Protect constraints.** The [extractor](../packages/coding-agent/src/context/compaction/cut-point.ts) recognizes selected hard requirements and explicit corrections such as `Correction: Investigate Windows only.` It ignores fenced code, tool results and attributed guidance. Prior constraint blocks come from checkpoint replay. Extraction favors newer entries under limits of 12 items, 240 characters per item and a combined 1,600-character budget. If the resulting block cannot fit the summary limit, compaction stops before calling the model. Restate critical requirements if the wording is ambiguous.
3. **Plan requests.** A reusable prefix can include the system prompt, project context and tools with `toolChoice: 'none'`. The default ceilings are 128,000 estimated input tokens and 1 MiB. If that route is unavailable, rejected, overflows or requires custom extension instructions, [ordered JSONL batches](../packages/coding-agent/src/context/compaction/summary-input.ts) omit reasoning and start at 32,000 estimated tokens each, with up to 8 MiB of source. Both routes also respect the model input allowance. Large records can span batches using UTF-16 offsets.
4. **Bound retries and output.** A recognized batch overflow halves the space for evidence and retries the same position, at most four times across the operation. Both routes share a 64-request ceiling. The default summary limit is 20,000 characters. The runtime reserves room for constraints, file activity, verified dead ends and observation handles in that order before fitting model prose. Some details can be lost.
5. **Commit once.** Intermediate summaries stay in memory. The desktop rechecks the source and execution profile. The [checkpoint journal](../src/main/ai/session/journal/checkpoints.ts) verifies coverage and the source digest. Failure or cancellation leaves the prior checkpoint in place. Replay clears continuation IDs that might restore covered history while preserving eligible signed reasoning. A later retry of an older turn still uses its original checkpoint.

## 8. Memory, progress and the journal

For the CI investigation, “the path assertion failed on Windows” belongs in the conversation handoff. “Use this command for every Windows build in this project” may be worth saving as approved project memory. The original command result belongs in the journal.

| Record | Scope and update rule |
| --- | --- |
| Tool journal | [Execution facts](../src/main/ai/session/journal/tool-journal.ts) belong to their attempt. A shortened model input leaves these facts untouched. |
| Task handoff | `RecordTaskProgress` replaces this session’s `goal`, `completed`, `next` and `blockers`. It fingerprints referenced workspace files, using size and modification time for files above 1 MiB. `ReadTaskProgress` retrieves the latest successful snapshot even after compaction. A read or reminder can warn when file evidence changed. Another conversation has its own handoff. |
| Saved memory | User scope spans projects. Project scope requires a registered project ID and survives a rename. The desktop stores each scope outside the workspace under application data. |
| Checkpoint | A generated summary covers a specific prefix of one session. It may omit details. It cannot save a preference or authorize a command. |

The [automatic reminder](../src/main/ai/session/sqlite-session-store.ts) requires outstanding work, a handoff covered by the pinned checkpoint and spare input space. A later applied correction retires that reminder until progress is refreshed. Pending and expired corrections do not retire the saved handoff. An explicit successful read or update in replay suppresses the reminder. **Handoff** and a manual read can still show the historical record.

### How saved knowledge enters a request

* **Preview.** Use **Settings → Memory** to preview a request or change automatic recall, project inclusion and the topic limit (0–3). Turning off automatic recall still permits explicit searches.
* **Select.** The [index](../src/main/ai/memory/recall.ts) samples both ends of long requests within 4,096 UTF-16 units. It ranks topic keys and summaries using lexical BM25, identifier splitting, English word variants and Chinese character pairs. A distinctive single term can qualify. Project keys shadow shared keys before rejected entries are excluded, so rejecting an override cannot silently restore a shared rule. Exact copies can share a slot while explicitly requested keys remain eligible.
* **Fit.** Named topics, preferences and related topics share 8 KiB in that order. JSON lines retain scope, key, revision, summary, category and available project, source-kind and verification information. Full content, timestamps, evidence hashes and source session IDs stay out of that index. [Evidence checks](../src/main/ai/memory/evidence.ts) can flag changed files or symbols as stale. A successful `Edit` can also return up to two path-specific hints, once per path per live session. Rejected examples there are labeled as warnings.
* **Inspect.** `SearchMemory` searches full records in one or both available scopes, including rejected records. Exact keys rank first. A weak query can return `abstained` and `unmatchedTerms`. The default is 10 records, at most 20 within 16 KiB. Check current files before relying on a remembered claim.
* **Update or forget.** Search first. Keep the scope and key for a correction. Use `expectedRevision` 0 for a new key and the current revision for an update or deletion. Conflicts require a fresh lookup and review. Approval applies to the submitted operation only. [Write checks](../src/main/ai/memory/safety.ts) reject recognized secrets, hidden controls and some instruction overrides. There is no background memory extraction.
* **Apply the receipt.** The first prepared step freezes the memory reference for this attempt. An update or deletion can leave the old summary visible. The newer receipt takes precedence. Search again for the updated body. Subsequent turns recall the new state. Forgetting leaves earlier conversation history intact.

The [memory owner](../src/main/ai/memory/memories.ts) allows 200 active records and 1,000 deletion markers per scope within 2 MiB, with up to 4 KiB per body. A retained marker blocks stale writes. Restoring a deleted key needs an explicit request, the marker revision and fresh approval. An unchanged forgotten conclusion must also be marked verified. Forgetting a missing key creates no marker.

[Memory contract](../packages/coding-agent/src/memory/schema.ts) · [Revision filtering](../packages/coding-agent/src/memory/reference.ts) · [Progress tools](../packages/coding-agent/src/tools/task-progress-tool.ts)

## 9. Streaming, retries and recovery

The [display assembler](../packages/coding-agent/src/presentation/display.ts) separates text around tool calls and applied corrections even if the provider reuses a stream ID. The renderer batches adjacent text for up to 16 ms or 4,096 UTF-16 units and flushes before a different block or normal completion. The [message list](../src/renderer/components/chat/conversation/chat-message-list.tsx) subscribes to the [transcript](../src/renderer/hooks/chat/conversation-transcript.ts) with a 50 ms throttle. [Chat activity](../src/renderer/hooks/chat/use-chat-activity.ts) tracks pending responses and compactions independently. Stopping locally can discard unsent display fragments. The host owns the stored snapshot.

| What happened | What Mico does |
| --- | --- |
| A transient provider failure before the first stream part | [Retry the same prepared step](../packages/agent-core/src/loop/model-step-retry.ts) within a shared allowance, by default up to 4 retries across the attempt, keeping earlier tool settlements. In-stream `overloaded_error` is classified as retryable `rate_limit`, while HTTP 429 billing/quota exhaustion is non-retryable, and a `Retry-After` ceiling guard (`maxRetryAfterMs`) rejects excessive or unbounded waits. A failure after streaming starts ends automatic retry for that step. |
| The provider reports an output length limit | Without tool calls, allow one continuation. A second length limit ends the attempt with an error. Truncated tool calls receive errors without execution so the model can retry concisely. |
| The attempt reaches a configured `maxSteps` budget | Stop before dispatching another model step with `StepLimitError` (mapped to the `step_limit` failure code in `CodingAgent`). |
| The same batch fails repeatedly or calls alternate between failures | The [loop guard](../packages/agent-core/src/loop/repeated-tool-failures.ts) tracks identical failing batches and repeated calls in a 20-failure window. It warns at 3 and disables tools at 5, asking for a summary. Success can clear prior failures on that target. Tool definitions can remain visible for caching even when execution is blocked. |
| Three consecutive single-operation rounds successfully change the same file path | When tools and space remain, prompt the model to inspect the diff and verify behavior. The reminder cannot establish that verification passed. |
| Setup stalls or the user cancels | Cancellation releases the wait for read-only setup. The underlying lookup may finish later. Started tools still need to settle. If a start has no known result, inspect the workspace before continuing. Recovery blocks an unsafe retry. |
| The app restarts | [Startup](../src/main/main.ts) marks interrupted runs before registering IPC handlers. [Replay](../src/main/ai/session/journal/replay.ts) restores recorded text, tool exchanges and applied corrections. An unstarted call gets an error result. A start without a recorded outcome [blocks retry and compaction](../src/main/ai/session/runs.ts) of the affected work. Check local and external effects before starting a new request. Resume the queue explicitly. |

## 10. Inspect a run

Open **Runs** for status, timing, model steps, tool outcomes, corrections, checkpoints and available usage. Missing usage means unknown. The [diagnostic snapshot](../src/main/ai/session/diagnostics.ts) excludes prompt, argument and result bodies. It samples the latest 10 attempts and up to 128 recent model or tool events per attempt, skipping payloads over 8 KiB. Denials include suppressed repeats. Repeated failures here count failures by tool name. The loop guard tracks batches and individual requests.

Run `/context` to inspect the last admitted request inline, including during a reply. This local command creates no turn and sends no model request. The [measurement event](../packages/coding-agent/src/contracts/context-measurement.ts) reports the input estimate, available limits and any shortened results or archived tool inputs. The [breakdown](../packages/coding-agent/src/context/context-estimator.ts) separates system and tools, workspace guidance, skill and MCP metadata, recalled memory, conversation text, tool observations and reasoning. Percentages use the configured window when available and the input budget otherwise. A rejected step or a later summary can leave the previous estimate visible. After a restart, send a message to obtain a fresh estimate.

For the Windows example, check the actual failing assertion, the approval outcome, the correction's position and the saved handoff. A completed run alone cannot prove that the diagnosis was right. See the [reproducible checks and open questions](harness-evaluation.md) and [architecture contracts](design.md#main-ai-modules).
